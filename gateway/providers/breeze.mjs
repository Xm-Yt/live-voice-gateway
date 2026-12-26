import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from '../provider-error.mjs';

const RETRY_DELAYS = [120, 220, 400, 700, 1200];
const MIN_AUDIO_BYTES = 2000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;
const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave']);
const COMPRESSED_TYPES = new Set(['audio/mpeg', 'audio/ogg', 'audio/opus', 'audio/aac', 'audio/flac']);

function makeForm(config, text) {
  const form = new FormData();
  form.set('text', text);
  form.set('voice_id', config.voice);
  form.set('seed', String(config.seed));
  if (config.cfgScale !== undefined) form.set('cfg_scale', String(config.cfgScale));
  return form;
}

async function* readBreezeAudio(response, metadata) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const wav = WAV_TYPES.has(type);
  if (type !== 'audio/pcm' && !wav) {
    await response.body?.cancel().catch(() => {});
    const kind = type === 'application/json' || type.endsWith('+json')
      ? 'non_audio_json'
      : COMPRESSED_TYPES.has(type)
        ? 'compressed_audio'
        : 'non_audio';
    throw new ProviderError(kind, response.status);
  }
  if (!response.body) throw new ProviderError('empty', response.status);
  const format = response.headers.get('x-sample-format')?.trim().toLowerCase();
  if (!wav && format && format !== 's16le') {
    await response.body.cancel().catch(() => {});
    throw new ProviderError('protocol', response.status);
  }

  metadata.format = wav ? 'wav' : 'auto';
  metadata.sampleRate = Number(response.headers.get('x-sample-rate') ?? 24000);
  metadata.channels = 1;
  let received = 0;
  let prefix = [];
  for await (const fragment of response.body) {
    if (!fragment.length) continue;
    if (!received) {
      metadata.onSourceByte?.();
      metadata.onSourceByte = undefined;
    }
    received += fragment.length;
    const data = Buffer.from(fragment);
    if (prefix) {
      prefix.push(data);
      if (received < MIN_AUDIO_BYTES) continue;
      yield Buffer.concat(prefix, received);
      prefix = null;
    } else {
      yield data;
    }
  }
  if (received < MIN_AUDIO_BYTES) throw new ProviderError('empty', response.status);
}

export async function* breezeCloneSpeech(config, text, signal, metadata) {
  const utterance = text.trim();
  if (!utterance) return;
  const totalTimeoutMs = Number.isFinite(Number(config.totalTimeoutMs)) && Number(config.totalTimeoutMs) > 0
    ? Number(config.totalTimeoutMs)
    : DEFAULT_TOTAL_TIMEOUT_MS;
  const totalDeadline = AbortSignal.timeout(totalTimeoutMs);
  const totalSignal = signal ? AbortSignal.any([signal, totalDeadline]) : totalDeadline;

  for (const wait of RETRY_DELAYS) {
    signal?.throwIfAborted();
    if (totalDeadline.aborted) throw new ProviderError('timeout');
    const attemptMs = Math.min(config.timeoutMs || totalTimeoutMs, totalTimeoutMs);
    const attemptDeadline = AbortSignal.timeout(attemptMs);
    const limited = AbortSignal.any([totalSignal, attemptDeadline]);
    try {
      const response = await fetch(config.url, {
        method: 'POST',
        body: makeForm(config, utterance),
        redirect: 'error',
        signal: limited,
      });
      if (response.status === 200) {
        yield* readBreezeAudio(response, metadata);
        return;
      }
      await response.body?.cancel().catch(() => {});
      if (response.status !== 409) {
        const kind = response.status === 400
          ? 'invalid_request'
          : response.status === 404
            ? 'voice_not_found'
            : 'http';
        throw new ProviderError(kind, response.status);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (totalDeadline.aborted || attemptDeadline.aborted || limited.aborted) {
        throw new ProviderError('timeout');
      }
      if (error instanceof ProviderError) throw error;
      const cause = error?.cause?.code;
      throw new ProviderError(
        ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(cause) ? 'unreachable' : 'network',
      );
    }
    try {
      await delay(wait, undefined, { signal: totalSignal });
    } catch (error) {
      signal?.throwIfAborted();
      if (totalDeadline.aborted) throw new ProviderError('timeout');
      throw error;
    }
  }
  throw new ProviderError('busy', 409);
}
