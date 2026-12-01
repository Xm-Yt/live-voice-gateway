/**
 * Optional on-demand process lifecycle manager for the voice gateway.
 * - Spawns `gateway/server.mjs` when a call starts and cancels any pending idle timer.
 * - Tracks active client leases and shuts down the child process tree after idle timeout.
 * - Issues short-lived HMAC-SHA256 WebSocket tickets when managing the child process.
 */
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_VOICE_GATEWAY_PORT = 18765;
export const DEFAULT_VOICE_GATEWAY_IDLE_MS = 3 * 60 * 1000;
export const DEFAULT_VOICE_GATEWAY_LEASE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_VOICE_WS_TICKET_TTL_MS = 60 * 1000;
const READY_TIMEOUT_MS = 8000;
const READY_POLL_MS = 150;

export function signVoiceWsTicket(secret, {
  conversation = '',
  leaseId = '',
  ttlMs = DEFAULT_VOICE_WS_TICKET_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const key = String(secret ?? '').trim();
  if (!key) return '';
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
    ? Math.round(Number(ttlMs))
    : DEFAULT_VOICE_WS_TICKET_TTL_MS;
  const payload = {
    conversation: String(conversation ?? '').trim(),
    leaseId: String(leaseId ?? '').trim(),
    exp: Math.round(Number(nowMs)) + ttl,
    nonce: randomBytes(12).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function resolveVoiceGatewayIdleMs(env = process.env) {
  const raw = Number(env?.VOICE_GATEWAY_IDLE_MS);
  if (Number.isFinite(raw) && raw >= 5000) return Math.round(raw);
  return DEFAULT_VOICE_GATEWAY_IDLE_MS;
}

export function resolveVoiceGatewayLeaseTtlMs(env = process.env) {
  const raw = Number(env?.VOICE_GATEWAY_LEASE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 5000) return Math.round(raw);
  return DEFAULT_VOICE_GATEWAY_LEASE_TTL_MS;
}

export function createVoiceGatewayManager({
  rootDir = resolve(fileURLToPath(new URL('../', import.meta.url))),
  port = DEFAULT_VOICE_GATEWAY_PORT,
  idleMs = resolveVoiceGatewayIdleMs(),
  leaseTtlMs = resolveVoiceGatewayLeaseTtlMs(),
  readyTimeoutMs = READY_TIMEOUT_MS,
  readyPollMs = READY_POLL_MS,
  managedStatePath = '',
  isPidAliveImpl = null,
  now = () => Date.now(),
  nodePath = process.execPath,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
} = {}) {
  let child = null;
  let starting = null;
  let idleTimer = null;
  let leaseSweepTimer = null;
  let manualPinned = false;
  let wsSecret = '';
  const stateFilePath = String(managedStatePath || '').trim() || join(rootDir, '.voice-gateway-managed.json');
  const activeLeases = new Map();

  function isPidAlive(pid) {
    if (typeof isPidAliveImpl === 'function') return Boolean(isPidAliveImpl(pid));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  function readManagedState() {
    try {
      if (!existsSync(stateFilePath)) return null;
      const parsed = JSON.parse(readFileSync(stateFilePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeManagedState(pid, instanceId) {
    if (!Number.isInteger(pid) || pid <= 0 || !instanceId) return;
    try {
      writeFileSync(stateFilePath, JSON.stringify({ pid, port, instanceId, startedAt: now() }), 'utf8');
    } catch { /* ignore */ }
  }

  function clearManagedState(expectedPid = null) {
    try {
      if (expectedPid != null) {
        const cur = readManagedState();
        if (cur && cur.pid !== expectedPid) return;
      }
      rmSync(stateFilePath, { force: true });
    } catch { /* ignore */ }
  }

  function issueWsTicket({ conversation = '', leaseId = '', ttlMs = DEFAULT_VOICE_WS_TICKET_TTL_MS } = {}) {
    if (!wsSecret) return '';
    return signVoiceWsTicket(wsSecret, { conversation, leaseId, ttlMs, nowMs: now() });
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearLeaseSweepTimer() {
    if (leaseSweepTimer) {
      clearTimeout(leaseSweepTimer);
      leaseSweepTimer = null;
    }
  }

  function pruneExpiredLeases(nowMs = now()) {
    let pruned = 0;
    for (const [id, meta] of activeLeases.entries()) {
      if (!meta || meta.expiresAt <= nowMs) {
        activeLeases.delete(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (!child || child.exitCode !== null) return false;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      pruneExpiredLeases();
      if (activeLeases.size > 0) {
        scheduleLeaseSweep();
        return;
      }
      stopNow();
    }, idleMs);
    idleTimer.unref?.();
    return true;
  }

  function scheduleLeaseSweep() {
    clearLeaseSweepTimer();
    const ttl = Number(leaseTtlMs);
    if (activeLeases.size === 0 || !Number.isFinite(ttl) || ttl <= 0) return;
    let earliest = Infinity;
    for (const meta of activeLeases.values()) {
      if (meta && meta.expiresAt < earliest) earliest = meta.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(10, earliest - now());
    leaseSweepTimer = setTimeout(() => {
      leaseSweepTimer = null;
      pruneExpiredLeases();
      if (activeLeases.size > 0) {
        scheduleLeaseSweep();
        return;
      }
      if (child && child.exitCode === null && !idleTimer) {
        armIdleTimer();
      }
    }, delayMs);
    leaseSweepTimer.unref?.();
  }

  function registerLease(cleanLease) {
    if (!cleanLease) return;
    const ts = now();
    const ttl = Number.isFinite(Number(leaseTtlMs)) && Number(leaseTtlMs) > 0
      ? Number(leaseTtlMs)
      : DEFAULT_VOICE_GATEWAY_LEASE_TTL_MS;
    const prev = activeLeases.get(cleanLease);
    activeLeases.set(cleanLease, {
      createdAt: prev ? prev.createdAt : ts,
      lastSeenAt: ts,
      expiresAt: ts + ttl,
    });
    scheduleLeaseSweep();
  }

  function rollbackLease(cleanLease) {
    if (!cleanLease) return;
    activeLeases.delete(cleanLease);
    if (activeLeases.size === 0) {
      clearLeaseSweepTimer();
    } else {
      scheduleLeaseSweep();
    }
  }

  async function isPortAlive() {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(800),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function probeHealth() {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(800),
      });
      if (!res?.ok || typeof res.json !== 'function') return null;
      const data = await res.json().catch(() => null);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  function killProcessTree(proc) {
    if (!proc || proc.exitCode !== null) return;
    if (platform === 'win32' && proc.pid) {
      try {
        const killer = spawnImpl('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer?.on?.('error', () => {
          try { proc.kill(); } catch { /* ignore */ }
        });
        return;
      } catch { /* fallback below */ }
    }
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  }

  async function ensureStarted({ leaseId = '', conversation = '', manual = false } = {}) {
    pruneExpiredLeases();
    clearIdleTimer();
    if (manual) manualPinned = true;
    const cleanLease = String(leaseId ?? '').trim();
    const cleanConv = String(conversation ?? '').trim();
    if (cleanLease) registerLease(cleanLease);

    if (child && child.exitCode === null && await isPortAlive()) {
      const wsTicket = issueWsTicket({ conversation: cleanConv, leaseId: cleanLease });
      return {
        ok: true,
        status: 'running',
        managed: true,
        port,
        activeLeases: activeLeases.size,
        ...(wsTicket ? { wsTicket } : {}),
      };
    }

    if (!child && await isPortAlive()) {
      const leftover = readManagedState();
      const leftoverPid = Number(leftover?.pid);
      const leftoverInstanceId = String(leftover?.instanceId ?? '').trim();
      const health = (leftover && Number(leftover.port) === Number(port) && Number.isInteger(leftoverPid) && leftoverPid > 0 && leftoverInstanceId && isPidAlive(leftoverPid))
        ? await probeHealth()
        : null;
      const verifiedLeftover = Boolean(
        health
        && health.ok === true
        && Number(health.pid) === leftoverPid
        && String(health.instanceId ?? '').trim() === leftoverInstanceId,
      );
      if (verifiedLeftover) {
        killProcessTree({ pid: leftoverPid, exitCode: null });
        clearManagedState(leftoverPid);
        const reclaimDeadline = now() + 1500;
        while (now() < reclaimDeadline && await isPortAlive()) {
          await new Promise((r) => setTimeout(r, Math.min(80, Math.max(10, Number(readyPollMs) || READY_POLL_MS))));
        }
      } else {
        return { ok: true, status: 'external', managed: false, port, activeLeases: activeLeases.size };
      }
    }

    if (!starting) {
      starting = (async () => {
        const entry = join(rootDir, 'gateway', 'server.mjs');
        if (!existsSync(entry)) {
          return { ok: false, error: `Gateway entry not found: ${entry}` };
        }

        const nextSecret = randomBytes(32).toString('hex');
        const nextInstanceId = randomBytes(12).toString('hex');
        wsSecret = nextSecret;
        let proc;
        try {
          proc = spawnImpl(nodePath, ['gateway/server.mjs'], {
            cwd: rootDir,
            windowsHide: true,
            stdio: 'ignore',
            env: {
              ...process.env,
              PORT: String(port),
              VOICE_WS_SECRET: nextSecret,
              VOICE_INSTANCE_ID: nextInstanceId,
            },
          });
        } catch (error) {
          wsSecret = '';
          return { ok: false, error: `Failed to spawn voice gateway: ${String(error?.message ?? error)}` };
        }
        child = proc;
        writeManagedState(proc.pid, nextInstanceId);
        let exited = false;
        const onChildGone = () => {
          exited = true;
          if (child === proc) {
            child = null;
            wsSecret = '';
            clearManagedState(proc.pid);
            activeLeases.clear();
            clearLeaseSweepTimer();
            clearIdleTimer();
          }
        };
        proc.once?.('exit', onChildGone);
        proc.once?.('error', onChildGone);

        const timeoutMs = Number.isFinite(Number(readyTimeoutMs)) && Number(readyTimeoutMs) > 0
          ? Number(readyTimeoutMs)
          : READY_TIMEOUT_MS;
        const pollMs = Number.isFinite(Number(readyPollMs)) && Number(readyPollMs) > 0
          ? Number(readyPollMs)
          : READY_POLL_MS;
        const deadline = now() + timeoutMs;
        while (now() < deadline) {
          if (exited) {
            return { ok: false, error: 'Voice gateway exited unexpectedly during startup' };
          }
          if (await isPortAlive()) {
            return { ok: true, status: 'started', managed: true, port };
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }

        killProcessTree(proc);
        if (child === proc) {
          child = null;
          wsSecret = '';
        }
        return { ok: false, error: `Voice gateway startup timed out on port ${port}` };
      })();
    }

    const pending = starting;
    try {
      const result = await pending;
      if (!result?.ok) {
        rollbackLease(cleanLease);
        return { ...result, activeLeases: activeLeases.size };
      }
      if (cleanLease) registerLease(cleanLease);
      const wsTicket = result.managed ? issueWsTicket({ conversation: cleanConv, leaseId: cleanLease }) : '';
      return {
        ...result,
        activeLeases: activeLeases.size,
        ...(wsTicket ? { wsTicket } : {}),
      };
    } catch (error) {
      rollbackLease(cleanLease);
      return { ok: false, error: String(error?.message ?? error), activeLeases: activeLeases.size };
    } finally {
      if (starting === pending) starting = null;
    }
  }

  function touchLease(leaseId = '') {
    pruneExpiredLeases();
    const cleanLease = String(leaseId ?? '').trim();
    if (!cleanLease || !activeLeases.has(cleanLease)) {
      return { ok: false, activeLeases: activeLeases.size };
    }
    registerLease(cleanLease);
    return { ok: true, activeLeases: activeLeases.size };
  }

  function stopNow() {
    clearIdleTimer();
    clearLeaseSweepTimer();
    activeLeases.clear();
    manualPinned = false;
    wsSecret = '';
    if (!child || child.exitCode !== null) {
      child = null;
      clearManagedState();
      return { ok: true, stopped: false, status: 'not_managed' };
    }
    const target = child;
    child = null;
    clearManagedState(target.pid);
    killProcessTree(target);
    return { ok: true, stopped: true, status: 'stopped' };
  }

  function scheduleIdleStop({ immediate = false, leaseId = '' } = {}) {
    pruneExpiredLeases();
    const cleanLease = String(leaseId ?? '').trim();
    const released = cleanLease ? activeLeases.delete(cleanLease) : false;
    if (activeLeases.size > 0) {
      clearIdleTimer();
      scheduleLeaseSweep();
      return { ok: true, status: 'in_use', released, activeLeases: activeLeases.size, idleMs: 0 };
    }
    clearLeaseSweepTimer();
    if (!child || child.exitCode !== null) {
      clearIdleTimer();
      return { ok: true, status: 'not_managed', released, activeLeases: 0, idleMs: 0 };
    }
    if (immediate) return stopNow();
    if (manualPinned) {
      clearIdleTimer();
      return { ok: true, status: 'pinned', released, activeLeases: 0, manualPinned: true, idleMs: 0 };
    }
    if (cleanLease && !released && idleTimer) {
      return { ok: true, status: 'scheduled', released: false, activeLeases: 0, idleMs };
    }
    armIdleTimer();
    return { ok: true, status: 'scheduled', released, activeLeases: 0, idleMs };
  }

  function status() {
    pruneExpiredLeases();
    if (activeLeases.size === 0) {
      clearLeaseSweepTimer();
    } else {
      scheduleLeaseSweep();
    }
    return {
      managed: Boolean(child && child.exitCode === null),
      idleScheduled: Boolean(idleTimer),
      manualPinned,
      activeLeases: activeLeases.size,
      idleMs,
      leaseTtlMs,
      port,
    };
  }

  async function getStatus() {
    const base = status();
    const online = await isPortAlive();
    const external = Boolean(online && !base.managed);
    return {
      ok: true,
      ...base,
      online,
      external,
    };
  }

  return {
    ensureStarted,
    issueWsTicket,
    touchLease,
    scheduleIdleStop,
    stopNow,
    status,
    getStatus,
  };
}
