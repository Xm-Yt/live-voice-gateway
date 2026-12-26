import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ProviderError } from '../provider-error.mjs';

const STDERR_RING_MAX_LINES = 32;
const STDERR_LINE_MAX_CHARS = 256;
const MAX_PENDING_PER_SESSION = 3;
const WARN_INTERVAL_MS = 10_000;
const RESPAWN_BACKOFF_MS = 2_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function waitFor(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

// AbortSignal.timeout() uses an unref'd timer, so a pending request would not
// keep the event loop alive by itself. Use a referenced timer and clear it in finally.
function createTimeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function pythonEnvironment() {
  const allowed = /^(?:path|systemroot|windir|systemdrive|pathext|temp|tmp|lang|lc_all|ld_library_path|cuda_visible_devices)$/iu;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

function forceStop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32') {
    child.kill('SIGKILL');
    return;
  }
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const fallback = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  killer.once('error', fallback);
  killer.once('exit', (code) => { if (code !== 0) fallback(); });
}

/**
 * Persistent stdio JSON-lines client for scripts/silero-vad-worker.py.
 * One worker process is shared by all sessions; the worker keeps Silero's
 * recurrent state and 512-sample window buffer separately per session key.
 * Every scoring call is bounded by timeoutMs and resolves to null on any
 * failure so the caller can fall back to the energy VAD for that frame.
 */
export class SileroVadStdioProvider {
  #worker = null;
  #closing = new AbortController();
  #queues = new Map();
  #pending = new Map();
  #id = 0;
  #closed;
  #stderrRing = [];
  #warnings = 0;
  #lastWarnAt = -Infinity;
  #retryAt = 0;

  constructor(config, { launch = spawn, warn = (message) => console.warn(message) } = {}) {
    this.config = config;
    this.launch = launch;
    this.warn = warn;
  }

  #pushStderr(line) {
    const clean = String(line ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return;
    const clipped = clean.length > STDERR_LINE_MAX_CHARS
      ? `${clean.slice(0, STDERR_LINE_MAX_CHARS)}…`
      : clean;
    this.#stderrRing.push(clipped);
    if (this.#stderrRing.length > STDERR_RING_MAX_LINES) this.#stderrRing.shift();
  }

  getRecentStderr() {
    return [...this.#stderrRing];
  }

  get warningCount() {
    return this.#warnings;
  }

  #warnFallback(reason) {
    this.#warnings += 1;
    const now = performance.now();
    if (now - this.#lastWarnAt < WARN_INTERVAL_MS) return;
    this.#lastWarnAt = now;
    const tail = this.#stderrRing.at(-1);
    this.warn(`[silero-vad] ${reason}; falling back to energy VAD (${this.#warnings} frame(s) so far)${tail ? `; worker: ${tail}` : ''}`);
  }

  #spawn() {
    let child;
    try {
      child = this.launch(this.config.python, ['-B', this.config.script, '--serve', '--model', this.config.model], {
        windowsHide: true,
        env: pythonEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      throw new ProviderError('vad_worker');
    }
    const worker = { child, ready: deferred(), closed: deferred(), pending: new Map(), seenReady: false };
    void worker.ready.promise.catch(() => {});
    const startup = setTimeout(() => {
      worker.ready.reject(new ProviderError('timeout'));
      this.#stop(worker, false);
    }, this.config.readyTimeoutMs || 15_000);
    startup.unref?.();

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.event === 'ready' && !worker.seenReady && !worker.stopping) {
        clearTimeout(startup);
        worker.seenReady = true;
        worker.ready.resolve();
        return;
      }
      const pending = worker.pending.get(message?.id);
      if (!pending) return;
      worker.pending.delete(message.id);
      if (typeof message.speechProb === 'number' && Number.isFinite(message.speechProb)) {
        pending.resolve(Math.min(1, Math.max(0, message.speechProb)));
      } else if (message.ok === true) {
        pending.resolve(null);
      } else {
        pending.reject(new ProviderError(Object.hasOwn(message, 'error') ? 'vad_worker' : 'protocol'));
      }
    });

    let errLines = null;
    if (child.stderr) {
      errLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errLines.on('line', (line) => this.#pushStderr(line));
    }

    const failed = () => {
      const error = new ProviderError('vad_worker');
      worker.ready.reject(error);
      for (const pending of worker.pending.values()) pending.reject(error);
      worker.pending.clear();
    };
    child.stdin.on('error', () => {});
    child.once('error', failed);
    child.once('close', () => {
      lines.close();
      errLines?.close();
      clearTimeout(startup);
      if (this.#worker === worker) this.#worker = null;
      if (!worker.stopping && !this.#closing.signal.aborted) this.#retryAt = performance.now() + RESPAWN_BACKOFF_MS;
      failed();
      worker.closed.resolve();
    });
    return worker;
  }

  #stop(worker, graceful) {
    if (worker.stopping) return worker.stopping;
    worker.stopping = worker.closed.promise;
    if (this.#worker === worker) this.#worker = null;
    if (graceful) {
      const timer = setTimeout(() => forceStop(worker.child), 750);
      timer.unref?.();
      void worker.stopping.then(() => clearTimeout(timer));
      if (worker.child.stdin.writable) worker.child.stdin.end('{"exit":true}\n');
    } else {
      forceStop(worker.child);
    }
    return worker.stopping;
  }

  // Returns a ready worker, or null while the worker is still loading / backing off,
  // so live audio frames never wait for a cold start.
  async #getWorker(signal, waitUntilReady) {
    if (this.#worker?.stopping) {
      if (!waitUntilReady) return null;
      await waitFor(this.#worker.stopping, signal);
    }
    signal.throwIfAborted();
    if (!this.#worker) {
      if (!waitUntilReady && performance.now() < this.#retryAt) return null;
      this.#worker = this.#spawn();
    }
    const worker = this.#worker;
    if (!worker.seenReady && !waitUntilReady) {
      void worker.ready.promise.catch(() => {});
      return null;
    }
    await waitFor(worker.ready.promise, signal);
    return worker;
  }

  async warmup() {
    const timeout = createTimeoutSignal(this.config.readyTimeoutMs || 15_000);
    try {
      await this.#getWorker(AbortSignal.any([this.#closing.signal, timeout.signal]), true);
      return true;
    } catch {
      this.#warnFallback('worker failed to start');
      return false;
    } finally {
      timeout.clear();
    }
  }

  isWarm() {
    return Boolean(this.#worker?.seenReady && !this.#worker?.stopping);
  }

  #enqueue(session, task) {
    const previous = this.#queues.get(session) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(() => {}, () => {});
    this.#queues.set(session, settled);
    void settled.then(() => {
      if (this.#queues.get(session) === settled) this.#queues.delete(session);
    });
    return run;
  }

  async #exchange(worker, payload, signal) {
    const id = ++this.#id;
    const request = deferred();
    worker.pending.set(id, request);
    try {
      worker.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
      return await waitFor(request.promise, signal);
    } finally {
      worker.pending.delete(id);
    }
  }

  /**
   * Score one 20 ms PCM16LE 16 kHz frame for a session.
   * Resolves to a probability in [0, 1], or null when the energy VAD should decide.
   */
  score(session, pcm) {
    if (this.#closing.signal.aborted) return Promise.resolve(null);
    const queued = this.#pending.get(session) ?? 0;
    if (queued >= MAX_PENDING_PER_SESSION) {
      this.#warnFallback('worker is lagging behind live audio');
      return Promise.resolve(null);
    }
    this.#pending.set(session, queued + 1);
    const frame = Buffer.from(pcm.buffer ?? pcm, pcm.byteOffset ?? 0, pcm.byteLength).toString('base64');
    return this.#enqueue(session, () => this.#score(session, frame)).finally(() => {
      const left = (this.#pending.get(session) ?? 1) - 1;
      if (left > 0) this.#pending.set(session, left);
      else this.#pending.delete(session);
    });
  }

  async #score(session, frame) {
    if (this.#closing.signal.aborted) return null;
    const timeout = createTimeoutSignal(this.config.timeoutMs);
    const limited = AbortSignal.any([this.#closing.signal, timeout.signal]);
    let worker = null;
    try {
      worker = await this.#getWorker(limited, false);
      if (!worker) return null;
      const probability = await this.#exchange(worker, { session, pcm: frame }, limited);
      return probability;
    } catch (error) {
      if (this.#closing.signal.aborted) return null;
      const timedOut = timeout.signal.aborted;
      this.#warnFallback(timedOut ? `frame scoring timed out after ${this.config.timeoutMs} ms` : `frame scoring failed (${error?.kind || error?.name || 'error'})`);
      if (worker && !worker.stopping && (timedOut || worker.child.exitCode !== null)) {
        // A stalled or broken worker is killed; the next frame lazily spawns a fresh one.
        this.#retryAt = performance.now() + (timedOut ? 0 : RESPAWN_BACKOFF_MS);
        void this.#stop(worker, false).catch(() => {});
      }
      return null;
    } finally {
      timeout.clear();
    }
  }

  /** Reset Silero state for one session (or all sessions when omitted). */
  reset(session) {
    if (this.#closing.signal.aborted || !this.isWarm()) return Promise.resolve(false);
    return this.#enqueue(session ?? '*', async () => {
      const worker = this.#worker;
      if (!worker?.seenReady || worker.stopping) return false;
      const timeout = createTimeoutSignal(this.config.timeoutMs);
      try {
        await this.#exchange(worker, { cmd: 'reset', ...(session ? { session } : {}) }, AbortSignal.any([this.#closing.signal, timeout.signal]));
        return true;
      } catch {
        return false;
      } finally {
        timeout.clear();
      }
    });
  }

  /** Forget a closed session's buffered state. */
  release(session) {
    if (this.#closing.signal.aborted || !this.isWarm()) return Promise.resolve(false);
    return this.#enqueue(session, async () => {
      const worker = this.#worker;
      if (!worker?.seenReady || worker.stopping) return false;
      const timeout = createTimeoutSignal(this.config.timeoutMs);
      try {
        await this.#exchange(worker, { cmd: 'drop', session }, AbortSignal.any([this.#closing.signal, timeout.signal]));
        return true;
      } catch {
        return false;
      } finally {
        timeout.clear();
      }
    });
  }

  close() {
    if (!this.#closed) {
      this.#closing.abort(new ProviderError('vad_worker'));
      this.#closed = this.#worker ? this.#stop(this.#worker, true) : Promise.resolve();
    }
    return this.#closed;
  }
}
