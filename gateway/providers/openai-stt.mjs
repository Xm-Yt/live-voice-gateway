import { ProviderError } from '../provider-error.mjs';
import { wavFromPcm } from './wav.mjs';

const MAX_STT_RESPONSE_BYTES = 512 * 1024;

function buildTimeoutSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function mapFailure(error, limited) {
  if (limited.aborted) {
    if (limited.reason?.name === 'TimeoutError') return new ProviderError('timeout');
    return limited.reason;
  }
  if (error instanceof ProviderError) return error;
  if (error instanceof SyntaxError) return new ProviderError('protocol');
  return new ProviderError('network');
}

export async function openaiTranscribe(config, pcm, signal, onFirstByte) {
  const form = new FormData();
  form.set('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'utterance.wav');
  form.set('model', config.model || 'whisper-1');
  form.set('response_format', 'json');
  if (config.language) form.set('language', config.language);

  const limited = buildTimeoutSignal(signal, config.timeoutMs ?? 25000);
  const headers = {
    ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
    Accept: 'application/json',
  };

  try {
    const response = await fetch(config.url, {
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
    if (!response.body) throw new ProviderError('empty');

    const decoder = new TextDecoder();
    let json = '';
    let size = 0;
    for await (const chunk of response.body) {
      if (!size && chunk.length) onFirstByte?.();
      size += chunk.length;
      if (size > MAX_STT_RESPONSE_BYTES) throw new ProviderError('limit');
      json += decoder.decode(chunk, { stream: true });
    }
    if (!size) throw new ProviderError('empty');
    const result = JSON.parse(json + decoder.decode());
    if (result?.error) throw new ProviderError('upstream');
    if (typeof result?.text !== 'string') throw new ProviderError('protocol');
    return result.text.trim().slice(0, 4000);
  } catch (error) {
    throw mapFailure(error, limited);
  }
}
