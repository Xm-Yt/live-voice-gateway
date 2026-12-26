import { spawn } from 'node:child_process';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { INPUT_RATE } from '../audio/vad.mjs';
import { ProviderError } from '../provider-error.mjs';
import { l2Normalize, SpeakerStore } from '../speaker/store.mjs';
import { wavFromPcm } from './wav.mjs';

const STDERR_RING_MAX_LINES = 32;
const STDERR_LINE_MAX_CHARS = 256;
const DEFAULT_MAX_QUEUE = 4;
const MOCK_FREQUENCIES = [
  140, 210, 300, 410, 540, 690, 860, 1050,
  1260, 1500, 1780, 2100, 2450, 2850, 3300, 3800,
];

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

async function discardTempWav(directory, path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(directory).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      return;
    } catch (error) {
      if (attempt === 6 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(error.code)) {
        return;
      }
      await delay(30 * (attempt + 1));
    }
  }
}

export function pcmDurationMs(pcm, sampleRate = INPUT_RATE) {
  if (!pcm || !pcm.length || sampleRate <= 0) return 0;
  return Math.round((Math.floor(pcm.length / 2) / sampleRate) * 1000);
}

/**
 * Deterministic offline spectral embedding for SPEAKER_MODE=mock.
 * Computes Goertzel band energies across 16 distinct frequency bins and L2-normalizes.
 */
export function extractMockEmbedding(pcm, sampleRate = INPUT_RATE) {
  if (!Buffer.isBuffer(pcm) || pcm.length < 32 || pcm.length % 2 !== 0) {
    throw new ProviderError('protocol');
  }
  const totalSamples = Math.min(Math.floor(pcm.length / 2), sampleRate * 5);
  const features = new Array(MOCK_FREQUENCIES.length);
  let energySum = 0;
  for (let b = 0; b < MOCK_FREQUENCIES.length; b += 1) {
    const freq = MOCK_FREQUENCIES[b];
    const coeff = 2 * Math.cos((2 * Math.PI * freq) / sampleRate);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const sample = pcm.readInt16LE(i * 2) / 32768;
      const s0 = sample + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2) / Math.max(1, totalSamples);
    const mag = Math.sqrt(power);
    features[b] = mag;
    energySum += mag;
  }
  if (!(energySum > 1e-9)) {
    features.fill(1 / Math.sqrt(features.length));
  }
  return l2Normalize(features);
}

function speakerPythonEnv(config) {
  const allowed = /^(?:path|systemroot|windir|systemdrive|pathext|temp|tmp|lang|lc_all|ld_library_path|cuda_visible_devices)$/iu;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    SPEAKER_BACKEND: config.backend || 'sherpa-onnx',
    ...(config.model ? { SPEAKER_MODEL: config.model } : {}),
    ...(config.device ? { SPEAKER_DEVICE: config.device } : {}),
  };
}

export class StdioSpeakerExtractor {
  #worker = null;
  #closing = new AbortController();
  #queue = Promise.resolve();
  #queued = 0;
  #id = 0;
  #closed;
  #stderrRing = [];

  constructor(config, { launch = spawn, tempRoot = tmpdir() } = {}) {
    this.config = config;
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
    if (this.#stderrRing.length > STDERR_RING_MAX_LINES) this.#stderrRing.shift();
  }

  getRecentStderr() {
    return [...this.#stderrRing];
  }

  #spawn() {
    const args = ['-B', this.config.script, '--serve', '--backend', this.config.backend || 'sherpa-onnx'];
    if (this.config.model) args.push('--model', this.config.model);
    if (this.config.device) args.push('--device', this.config.device);

    let child;
    try {
      child = this.launch(this.config.python, args, {
        windowsHide: true,
        env: speakerPythonEnv(this.config),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      throw new ProviderError('network');
    }

    const worker = { child, ready: deferred(), closed: deferred(), pending: null, seenReady: false };
    void worker.ready.promise.catch(() => {});
    const startup = setTimeout(() => {
      worker.ready.reject(new ProviderError('timeout'));
      this.#stop(worker, false);
    }, this.config.readyTimeoutMs || 30_000);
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
      if (Array.isArray(message.embedding)) {
        try {
          pending.resolve(l2Normalize(message.embedding));
        } catch {
          pending.reject(new ProviderError('protocol'));
        }
      } else {
        pending.reject(new ProviderError(Object.hasOwn(message, 'error') ? 'upstream' : 'protocol'));
      }
    });

    let errLines = null;
    if (child.stderr) {
      errLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errLines.on('line', (line) => this.#pushStderr(line));
    }

    const failed = () => {
      const error = new ProviderError('network');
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

  async extractEmbedding(pcm, signal) {
    const maxQueue = Number.isInteger(this.config.maxQueue) && this.config.maxQueue > 0
      ? this.config.maxQueue
      : DEFAULT_MAX_QUEUE;
    if (this.#queued >= maxQueue) throw new ProviderError('busy');
    this.#queued += 1;

    const timeout = createTimeoutSignal(this.config.timeoutMs || 15_000);
    const timeoutSignal = timeout.signal;
    const limited = signal
      ? AbortSignal.any([signal, this.#closing.signal, timeoutSignal])
      : AbortSignal.any([this.#closing.signal, timeoutSignal]);
    const previous = this.#queue;
    const ticket = deferred();
    this.#queue = Promise.all([previous, ticket.promise]).then(() => {});
    try {
      await waitFor(previous, limited);
      const worker = await this.#getWorker(limited);
      limited.throwIfAborted();
      return await this.#request(worker, pcm, limited, timeoutSignal);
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

  async #request(worker, pcm, signal, timeoutSignal) {
    if (!pcm?.length || pcm.length % 2) throw new ProviderError('protocol');
    let directory;
    let path;
    let request;
    let completed = false;
    let waitForExit = null;
    let shouldRespawn = false;
    try {
      directory = await mkdtemp(join(this.tempRoot, 'voice-gateway-spk-'));
      path = join(directory, 'input.wav');
      await writeFile(path, wavFromPcm(pcm), { flag: 'wx', mode: 0o600, signal });
      const id = ++this.#id;
      request = deferred();
      worker.pending = { id, resolve: request.resolve, reject: request.reject };
      worker.child.stdin.write(JSON.stringify({ id, wav_path: path }) + '\n');
      const embedding = await waitFor(request.promise, signal);
      completed = true;
      return embedding;
    } catch (error) {
      if (!completed && worker.pending?.resolve === request?.resolve) {
        shouldRespawn = Boolean(timeoutSignal?.aborted && !this.#closing.signal.aborted);
        waitForExit = this.#stop(worker, false);
      }
      throw error;
    } finally {
      if (worker.pending?.resolve === request?.resolve) worker.pending = null;
      if (waitForExit) await waitForExit.catch(() => {});
      if (directory && path) await discardTempWav(directory, path);
      if (shouldRespawn && !this.#closing.signal.aborted) {
        void this.#getWorker(this.#closing.signal).catch(() => {});
      }
    }
  }

  close() {
    if (!this.#closed) {
      this.#closing.abort(new ProviderError('network'));
      this.#closed = this.#worker ? this.#stop(this.#worker, true) : Promise.resolve();
    }
    return this.#closed;
  }
}

async function webhookSpeakerRequest(config, pcm, signal, fetchImpl = globalThis.fetch) {
  const timeout = createTimeoutSignal(config.timeoutMs || 15_000);
  const timeoutSignal = timeout.signal;
  const limited = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const form = new FormData();
  form.set('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'utterance.wav');
  const headers = {
    Accept: 'application/json',
    ...(config.webhookToken
      ? { Authorization: `Bearer ${config.webhookToken}`, 'x-speaker-token': config.webhookToken }
      : {}),
  };
  try {
    const response = await fetchImpl(config.webhookUrl, {
      method: 'POST',
      body: form,
      headers,
      signal: limited,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ProviderError('http', response.status);
    }
    const data = await response.json();
    if (!data || typeof data !== 'object') throw new ProviderError('protocol');
    if (data.error) throw new ProviderError('upstream');
    return data;
  } catch (error) {
    if (timeoutSignal.aborted) throw new ProviderError('timeout');
    if (signal?.aborted) throw signal.reason;
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(error instanceof SyntaxError ? 'protocol' : 'network');
  } finally {
    timeout.clear();
  }
}

export function createSpeakerProvider(config, store = null, { launch = spawn, fetchImpl = globalThis.fetch, tempRoot = tmpdir() } = {}) {
  const speakerStore = store || new SpeakerStore(config?.storePath);
  const mode = config?.mode || 'off';
  if (mode === 'off') {
    return {
      mode: 'off',
      policy: config?.policy || 'label',
      minDurationMs: config?.minDurationMs ?? 1200,
      threshold: config?.threshold ?? 0.65,
      shortFallback: config?.shortFallback || 'allow',
      store: speakerStore,
      identify: null,
      extractEmbedding: null,
      close: async () => {},
    };
  }

  const minDurationMs = Number.isFinite(Number(config?.minDurationMs)) ? Number(config.minDurationMs) : 1200;
  const threshold = Number.isFinite(Number(config?.threshold)) ? Number(config.threshold) : 0.65;
  const stdio = mode === 'stdio' ? new StdioSpeakerExtractor(config, { launch, tempRoot }) : null;

  async function extractEmbedding(pcm, signal) {
    if (mode === 'mock') {
      return extractMockEmbedding(pcm, INPUT_RATE);
    }
    if (mode === 'stdio') {
      return stdio.extractEmbedding(pcm, signal);
    }
    if (mode === 'webhook') {
      const data = await webhookSpeakerRequest(config, pcm, signal, fetchImpl);
      if (!Array.isArray(data.embedding)) throw new ProviderError('protocol');
      return l2Normalize(data.embedding);
    }
    throw new ProviderError('protocol');
  }

  async function identify(pcm, signal) {
    const durationMs = pcmDurationMs(pcm, INPUT_RATE);
    if (durationMs < minDurationMs) {
      return {
        status: 'short_audio',
        fallback: true,
        matched: false,
        speakerId: 'unknown',
        speakerName: 'Unknown',
        role: 'unknown',
        isOwner: false,
        score: null,
        threshold,
        durationMs,
        minDurationMs,
      };
    }

    if (mode === 'webhook') {
      const data = await webhookSpeakerRequest(config, pcm, signal, fetchImpl);
      if (Array.isArray(data.embedding)) {
        return { ...speakerStore.match(data.embedding, threshold), durationMs };
      }
      const rawSpeakerId = String(data.speakerId ?? data.speaker_id ?? 'unknown').trim() || 'unknown';
      const rawRole = String(data.role ?? (data.isOwner || data.is_owner ? 'owner' : 'unknown')).trim() || 'unknown';
      const score = Number.isFinite(Number(data.score)) ? Number(data.score) : null;
      const rawMatched = typeof data.matched === 'boolean' ? data.matched : rawSpeakerId !== 'unknown';
      const passesThreshold = score === null ? true : score >= threshold;
      const matched = Boolean(rawMatched && rawSpeakerId !== 'unknown' && passesThreshold);
      const rawIsOwner = typeof data.isOwner === 'boolean'
        ? data.isOwner
        : (typeof data.is_owner === 'boolean' ? data.is_owner : rawRole === 'owner');
      const speakerId = matched ? rawSpeakerId : 'unknown';
      const speakerName = matched
        ? (String(data.speakerName ?? data.speaker_name ?? rawSpeakerId).trim() || rawSpeakerId)
        : 'Unknown';
      const role = matched ? rawRole : 'unknown';
      return {
        status: matched ? 'identified' : 'unknown',
        matched,
        speakerId,
        speakerName,
        role,
        isOwner: Boolean(matched && rawIsOwner),
        score,
        threshold,
        durationMs,
      };
    }

    const embedding = await extractEmbedding(pcm, signal);
    return { ...speakerStore.match(embedding, threshold), durationMs };
  }

  return {
    mode,
    policy: config?.policy || 'label',
    minDurationMs,
    threshold,
    shortFallback: config?.shortFallback || 'allow',
    store: speakerStore,
    identify,
    extractEmbedding,
    warmup: stdio ? (signal) => stdio.warmup(signal) : undefined,
    getRecentStderr: stdio ? () => stdio.getRecentStderr() : undefined,
    close: () => (stdio ? stdio.close() : Promise.resolve()),
  };
}
