import { spawn } from 'node:child_process';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from '../provider-error.mjs';

const STDERR_RING_MAX_LINES = 32;
const STDERR_LINE_MAX_CHARS = 256;
const DEFAULT_MAX_QUEUE = 4;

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

// AbortSignal.timeout() uses an unref'd timer, so a pending transcription would not
// keep the event loop alive by itself. Use a referenced timer and clear it in finally.
function createTimeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function pythonEnvironment(modelDir) {
  const allowed = /^(?:path|systemroot|windir|systemdrive|pathext|temp|tmp|lang|lc_all|ld_library_path|cuda_visible_devices)$/iu;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ...(modelDir ? { ASR_MODEL_DIR: modelDir } : {}),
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

async function discardRecording(directory, path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(directory).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      return;
    } catch (error) {
      if (attempt === 6 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) {
        throw new ProviderError('stt_temp');
      }
      await delay(30 * (attempt + 1));
    }
  }
}

export class SenseVoiceStt {
  #worker = null;
  #closing = new AbortController();
  #queue = Promise.resolve();
  #queued = 0;
  #id = 0;
  #closed;
  #stderrRing = [];

  constructor(config, wavFromPcm, { launch = spawn, tempRoot = tmpdir() } = {}) {
    this.config = config;
    this.wavFromPcm = wavFromPcm;
    this.launch = launch;
    this.tempRoot = tempRoot;
  }

  #pushStderr(line) {
    const clean = String(line ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) return;
    const clipped = clean.length > STDERR_LINE_MAX_CHARS
      ? `${clean.slice(0, STDERR_LINE_MAX_CHARS)}…`
      : clean;
    this.#stderrRing.push(clipped);
    if (this.#stderrRing.length > STDERR_RING_MAX_LINES) {
      this.#stderrRing.shift();
    }
  }

  getRecentStderr() {
    return [...this.#stderrRing];
  }

  #spawn() {
    let child;
    try {
      child = this.launch(this.config.python, ['-B', this.config.script, '--serve'], {
        windowsHide: true,
        env: pythonEnvironment(this.config.modelDir),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      throw new ProviderError('stt_worker');
    }
    const worker = { child, ready: deferred(), closed: deferred(), pending: null, seenReady: false };
    void worker.ready.promise.catch(() => {});
    const startup = setTimeout(() => {
      worker.ready.reject(new ProviderError('timeout'));
      this.#stop(worker, false);
    }, this.config.readyTimeoutMs);
    startup.unref?.();

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.event === 'ready' && !worker.seenReady && !worker.stopping) {
        clearTimeout(startup);
        worker.seenReady = true;
        worker.ready.resolve();
      }
      const pending = worker.pending;
      if (!pending || message?.id !== pending.id) return;
      if (typeof message.text === 'string') pending.resolve(message.text.trim().slice(0, 4000));
      else pending.reject(new ProviderError(Object.hasOwn(message, 'error') ? 'stt_recognizer' : 'protocol'));
    });

    let errLines = null;
    if (child.stderr) {
      errLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errLines.on('line', (line) => this.#pushStderr(line));
    }

    const failed = () => {
      const error = new ProviderError('stt_worker');
      worker.ready.reject(error);
      worker.pending?.reject(error);
    };
    child.stdin.on('error', () => {});
    child.once('error', failed);
    child.once('close', () => {
      lines.close();
      errLines?.close();
      clearTimeout(startup);
      if (this.#worker === worker) this.#worker = null;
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

  async #getWorker(signal) {
    if (this.#worker?.stopping) await waitFor(this.#worker.stopping, signal);
    signal.throwIfAborted();
    const worker = this.#worker ??= this.#spawn();
    await waitFor(worker.ready.promise, signal);
    return worker;
  }

  async warmup(signal = this.#closing.signal) {
    await this.#getWorker(AbortSignal.any([signal, this.#closing.signal]));
  }

  isWarm() {
    return Boolean(this.#worker?.seenReady && !this.#worker?.stopping);
  }

  async transcribe(pcm, signal, onResult) {
    const maxQueue = Number.isInteger(this.config.maxQueue) && this.config.maxQueue > 0
      ? this.config.maxQueue
      : DEFAULT_MAX_QUEUE;
    if (this.#queued >= maxQueue) {
      throw new ProviderError('busy');
    }
    this.#queued += 1;

    const timeout = createTimeoutSignal(this.config.timeoutMs);
    const timeoutSignal = timeout.signal;
    const limited = signal
      ? AbortSignal.any([signal, this.#closing.signal, timeoutSignal])
      : AbortSignal.any([this.#closing.signal, timeoutSignal]);
    const queuedAt = performance.now();
    const coldStart = !this.isWarm();
    const previous = this.#queue;
    const ticket = deferred();
    this.#queue = Promise.all([previous, ticket.promise]).then(() => {});
    try {
      await waitFor(previous, limited);
      const worker = await this.#getWorker(limited);
      limited.throwIfAborted();
      const queueWaitMs = Math.round(performance.now() - queuedAt);
      const reqStartAt = performance.now();
      return await this.#request(worker, pcm, limited, timeoutSignal, () => {
        onResult?.({
          coldStart,
          queueWaitMs,
          transcribeMs: Math.round(performance.now() - reqStartAt),
        });
      });
    } catch (error) {
      if (timeoutSignal.aborted || limited.reason?.name === 'TimeoutError') {
        throw new ProviderError('timeout');
      }
      throw error;
    } finally {
      timeout.clear();
      this.#queued -= 1;
      ticket.resolve();
    }
  }

  async #request(worker, pcm, signal, timeoutSignal, onResult) {
    if (!pcm.length || pcm.length % 2) throw new ProviderError('protocol');
    let directory;
    let path;
    let request;
    let completed = false;
    let waitForWorkerExit = null;
    let shouldRespawn = false;
    try {
      try {
        directory = await mkdtemp(join(this.tempRoot, 'voice-gateway-sv-'));
        path = join(directory, 'input.wav');
        await writeFile(path, this.wavFromPcm(pcm), { flag: 'wx', mode: 0o600, signal });
      } catch {
        signal.throwIfAborted();
        throw new ProviderError('stt_temp');
      }
      const id = ++this.#id;
      request = deferred();
      worker.pending = { id, resolve: request.resolve, reject: request.reject };
      worker.child.stdin.write(JSON.stringify({ id, wav_path: path }) + '\n');
      const text = await waitFor(request.promise, signal);
      completed = true;
      onResult?.();
      return text;
    } catch (error) {
      if (!completed && worker.pending?.resolve === request?.resolve) {
        shouldRespawn = Boolean(timeoutSignal?.aborted && !this.#closing.signal.aborted);
        waitForWorkerExit = this.#stop(worker, false);
      }
      throw error;
    } finally {
      if (worker.pending?.resolve === request?.resolve) worker.pending = null;
      if (waitForWorkerExit) {
        await waitForWorkerExit.catch(() => {});
      }
      if (directory && path) {
        if (completed) {
          await discardRecording(directory, path);
        } else {
          await discardRecording(directory, path).catch(() => {});
        }
      }
      if (shouldRespawn && !this.#closing.signal.aborted) {
        void this.#getWorker(this.#closing.signal).catch(() => {});
      }
    }
  }

  close() {
    if (!this.#closed) {
      this.#closing.abort(new ProviderError('stt_worker'));
      this.#closed = this.#worker ? this.#stop(this.#worker, true) : Promise.resolve();
    }
    return this.#closed;
  }
}
