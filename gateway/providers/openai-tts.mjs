import { ProviderError } from '../provider-error.mjs';

const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave']);
const PCM_TYPES = new Set(['audio/pcm', 'audio/x-pcm', 'application/octet-stream']);

export async function* openaiSpeech(config, text, signal, metadata = {}) {
  const utterance = String(text ?? '').trim();
  if (!utterance) return;

  const headers = {
    ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
    'Content-Type': 'application/json',
    Accept: 'audio/wav, audio/pcm, application/octet-stream',
  };
  const body = JSON.stringify({
    model: config.model || 'gpt-4o-mini-tts',
    input: utterance,
    voice: config.voice || 'alloy',
    response_format: 'wav',
  });

  const response = await fetch(config.url, {
    method: 'POST',
    headers,
    body,
    signal,
    redirect: 'error',
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError('http', response.status);
  }
  if (!response.body) throw new ProviderError('empty');

  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type && !WAV_TYPES.has(type) && !PCM_TYPES.has(type)) {
    await response.body.cancel().catch(() => {});
    throw new ProviderError(
      type === 'application/json' || type.endsWith('+json') ? 'non_audio_json' : 'protocol',
      response.status,
    );
  }
  metadata.format = WAV_TYPES.has(type) ? 'wav' : 'auto';

  for await (const chunk of response.body) {
    if (chunk.length) yield Buffer.from(chunk);
  }
}
