import { spawn } from 'node:child_process';

const STDERR_RING_MAX_LINES = 32;
const STDERR_LINE_MAX_CHARS = 256;

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

export function waitFor(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

// AbortSignal.timeout() uses an unref'd timer, so a pending request would not
// keep the event loop alive by itself. Use a referenced timer and clear it in finally.
export function createTimeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

// Minimal environment for Python workers; `extra` adds worker-specific variables.
export function pythonEnvironment(extra = {}) {
  const allowed = /^(?:path|systemroot|windir|systemdrive|pathext|temp|tmp|lang|lc_all|ld_library_path|cuda_visible_devices)$/iu;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ...extra,
  };
}

export function forceStop(child) {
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

// Bounded ring of recent worker stderr lines for diagnostics.
export class StderrRing {
  #lines = [];

  push(line) {
    const clean = String(line ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return;
    const clipped = clean.length > STDERR_LINE_MAX_CHARS
      ? `${clean.slice(0, STDERR_LINE_MAX_CHARS)}…`
      : clean;
    this.#lines.push(clipped);
    if (this.#lines.length > STDERR_RING_MAX_LINES) this.#lines.shift();
  }

  get last() {
    return this.#lines.at(-1);
  }

  snapshot() {
    return [...this.#lines];
  }
}
