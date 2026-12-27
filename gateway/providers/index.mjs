import { on, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { AudioFormatError, normalizeAudio } from '../audio/normalizer.mjs';
import { OUTPUT_RATE } from '../audio/vad.mjs';
import {
  clearSessionHooks,
  composeSessionHooks,
  getSttProvider,
  getTtsProvider,
  hasLlmProvider,
  hasSttProvider,
  hasTtsProvider,
  listLlmProviders,
  listSessionHooks,
  listSttProviders,
  listTtsProviders,
  loadLlmPlugin,
  loadVoicePlugin,
  loadVoicePlugins,
  registerLlmProvider,
  registerSessionHooks,
  registerSttProvider,
  registerTtsProvider,
  unregisterLlmProvider,
  unregisterSessionHooks,
  unregisterSttProvider,
  unregisterTtsProvider,
} from '../plugins.mjs';
import { ProviderError } from '../provider-error.mjs';
import { breezeCloneSpeech } from './breeze.mjs';
import { createLlmProvider } from './llm.mjs';
import { openaiTranscribe } from './openai-stt.mjs';
import { openaiSpeech } from './openai-tts.mjs';
import { SenseVoiceStt } from './sensevoice-stdio.mjs';
import { SileroVadStdioProvider } from './silero-vad-stdio.mjs';
import { createSpeakerProvider } from './speaker.mjs';
import { ttsRequest } from './tts-request.mjs';
import { wavFromPcm } from './wav.mjs';

export { ProviderError, providerHint } from '../provider-error.mjs';
export {
  clearSessionHooks,
  composeSessionHooks,
  hasLlmProvider,
  hasSttProvider,
  hasTtsProvider,
  listLlmProviders,
  listSessionHooks,
  listSttProviders,
  listTtsProviders,
  loadLlmPlugin,
  loadVoicePlugin,
  loadVoicePlugins,
  registerLlmProvider,
  registerSessionHooks,
  registerSttProvider,
  registerTtsProvider,
  unregisterLlmProvider,
  unregisterSessionHooks,
  unregisterSttProvider,
  unregisterTtsProvider,
};
export { createSpeakerProvider } from './speaker.mjs';
export { SpeakerStore } from '../speaker/store.mjs';
export { wavFromPcm } from './wav.mjs';

const stageSignal = (signal, ms) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));
const authHeaders = (key) => (key ? { Authorization: `Bearer ${key}` } : {});

function requestFailure(error, signal) {
  if (signal.aborted) {
    if (signal.reason?.name === 'TimeoutError') return new ProviderError('timeout');
    return signal.reason;
  }
  if (error instanceof ProviderError) return error;
  return new ProviderError(error instanceof SyntaxError || error instanceof AudioFormatError ? 'protocol' : 'network');
}

async function* withDeadline(config, signal, stream) {
  const limited = stageSignal(signal, config.timeoutMs);
  try {
    yield* stream(limited);
  } catch (error) {
    throw requestFailure(error, limited);
  }
}

async function transcribe(config, pcm, signal, onFirstByte) {
  if (config.mode === 'mock') {
    await delay(65, undefined, { signal });
    return 'Hello, this is a live voice gateway test.';
  }
  if (config.provider === 'openai') {
    return openaiTranscribe(config, pcm, signal, onFirstByte);
  }

  const form = new FormData();
  form.set('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'utterance.wav');
  form.set('model', config.model);
  form.set('response_format', 'json');
  if (config.language) form.set('language', config.language);

  const limited = stageSignal(signal, config.timeoutMs);
  try {
    const response = await post(config.url, form, { ...authHeaders(config.key), Accept: 'application/json' }, limited);
    const decoder = new TextDecoder();
    let json = '';
    let size = 0;
    for await (const chunk of response.body) {
      if (!size && chunk.length) onFirstByte?.();
      size += chunk.length;
      if (size > 512 * 1024) throw new ProviderError('limit');
      json += decoder.decode(chunk, { stream: true });
    }
    if (!size) throw new ProviderError('empty');
    const result = JSON.parse(json + decoder.decode());
    if (result?.error) throw new ProviderError('upstream');
    if (typeof result?.text !== 'string') throw new ProviderError('protocol');
    return result.text.trim().slice(0, 4000);
  } catch (error) {
    throw requestFailure(error, limited);
  }
}

async function post(url, body, headers, signal) {
  const response = await fetch(url, { method: 'POST', body, headers, signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError('http', response.status);
  }
  if (!response.body) throw new ProviderError('empty');
  return response;
}

async function* mockSpeech(text, signal) {
  const samplesPerBlock = OUTPUT_RATE / 50;
  const symbols = [...text].filter((char) => !/\s/u.test(char));
  await delay(45, undefined, { signal });
  for (const symbol of symbols) {
    const frequency = 280 + (symbol.codePointAt(0) % 330);
    for (let block = 0; block < 5; block += 1) {
      await delay(14, undefined, { signal });
      const pcm = Buffer.allocUnsafe(samplesPerBlock * 2);
      for (let i = 0; i < samplesPerBlock; i += 1) {
        const sample = block * samplesPerBlock + i;
        const envelope = Math.max(0, Math.min(sample / 110, (2050 - sample) / 200, 1));
        const phase = (2 * Math.PI * frequency * sample) / OUTPUT_RATE;
        const wave = Math.sin(phase) + 0.22 * Math.sin(phase * 2);
        pcm.writeInt16LE(Math.round(3700 * envelope * wave), i * 2);
      }
      yield pcm;
    }
  }
}

const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave']);
const PCM_TYPES = new Set(['audio/pcm', 'audio/x-pcm', 'application/octet-stream']);
const MAX_TTS_BYTES = OUTPUT_RATE * 2 * 90;

async function* httpSpeech(config, request, signal, metadata) {
  const response = await post(
    config.url,
    JSON.stringify(request),
    {
      ...authHeaders(config.key),
      'Content-Type': 'application/json',
      Accept: 'audio/wav, audio/pcm, application/octet-stream',
    },
    signal,
  );
  const [format, ...parameters] = (response.headers.get('content-type') || '').toLowerCase().split(';');
  const type = format.trim();
  if (type && !WAV_TYPES.has(type) && !PCM_TYPES.has(type)) {
    await response.body.cancel();
    throw new ProviderError('protocol');
  }
  if (WAV_TYPES.has(type)) metadata.format = 'wav';
  const fields = new Map(parameters.map((parameter) => parameter.trim().replaceAll('"', '').split(/\s*=\s*/, 2)));
  const rate = fields.get('rate') ?? fields.get('sample_rate') ?? response.headers.get('x-audio-sample-rate');
  const channels = fields.get('channels') ?? response.headers.get('x-audio-channels');
  if (rate !== null && rate !== undefined) metadata.sampleRate = Number(rate);
  if (channels !== null && channels !== undefined) metadata.channels = Number(channels);
  for await (const bytes of response.body) yield Buffer.from(bytes);
}

async function* websocketSpeech(config, request, signal, metadata) {
  const socket = new WebSocket(config.url, {
    headers: authHeaders(config.key),
    signal,
    maxPayload: 32 * 1024 * 1024,
    perMessageDeflate: false,
  });
  socket.on('error', () => {});
  let httpStatus;
  socket.once('unexpected-response', (_request, response) => {
    httpStatus = response.statusCode;
    response.resume();
    socket.terminate();
  });
  const messages = on(socket, 'message', {
    signal,
    close: ['close'],
    highWaterMark: 16,
    lowWaterMark: 8,
  });
  try {
    await once(socket, 'open', { signal });
    socket.send(JSON.stringify({ type: 'synthesize', ...request }));
    let receivedAudio = false;
    for await (const [data, binary] of messages) {
      if (binary) {
        receivedAudio ||= data.length > 0;
        yield data;
      } else {
        const event = JSON.parse(data.toString());
        if (event?.type === 'done') return;
        if (event?.type === 'error') throw new ProviderError('upstream');
        if (event?.type === 'audio:format') {
          if (receivedAudio || !['wav', 'pcm_s16le'].includes(event.format)) throw new ProviderError('protocol');
          metadata.format = event.format === 'wav' ? 'wav' : 'pcm';
          if (event.sample_rate !== undefined) metadata.sampleRate = Number(event.sample_rate);
          if (event.channels !== undefined) metadata.channels = Number(event.channels);
        }
      }
    }
    throw new ProviderError('protocol');
  } catch (error) {
    if (httpStatus) throw new ProviderError('http', httpStatus);
    throw error;
  } finally {
    socket.terminate();
    await messages.return();
  }
}

async function* sourceBytes(stream, metadata) {
  for await (const bytes of stream) {
    if (!bytes.length) continue;
    metadata.onSourceByte?.();
    metadata.onSourceByte = undefined;
    yield bytes;
  }
}

async function* normalizedSpeech(config, stream, request, signal, observe) {
  const metadata = {
    format: config.inputFormat,
    sampleRate: config.pcmRate,
    channels: config.pcmChannels,
    onFormat: observe?.format,
    onSourceByte: observe?.firstByte,
  };
  const buffered = config.httpMode === 'sentence' ? [] : null;
  let size = 0;
  const source = sourceBytes(stream(config, request, signal, metadata), metadata);
  for await (const chunk of normalizeAudio(source, metadata)) {
    size += chunk.length;
    if (size > MAX_TTS_BYTES) throw new ProviderError('limit');
    if (buffered) buffered.push(chunk);
    else yield chunk;
  }
  if (!size) throw new ProviderError('empty');
  if (buffered) yield Buffer.concat(buffered, size);
}

async function* synthesize(config, text, signal, observe) {
  if (config.mode === 'mock') {
    yield* mockSpeech(text, signal);
    return;
  }
  if (config.provider === 'breeze') {
    if (!text.trim()) return;
    try {
      yield* normalizedSpeech(config, breezeCloneSpeech, text, signal, observe);
    } catch (error) {
      throw requestFailure(error, signal);
    }
    return;
  }
  if (config.provider === 'openai') {
    if (!text.trim()) return;
    yield* withDeadline(config, signal, (limited) => normalizedSpeech(config, openaiSpeech, text, limited, observe));
    return;
  }
  const request = ttsRequest(config, text);
  const stream = config.mode === 'http' ? httpSpeech : websocketSpeech;
  yield* withDeadline(config, signal, (limited) => normalizedSpeech(config, stream, request, limited, observe));
}

const BREEZE_DEFAULT_CAPABILITIES = Object.freeze({
  utteranceFade: true,
  interSentencePauseMs: 60,
  firstMinLetters: 8,
  allowTextFallback: true,
});

function coerceCapabilityBool(value) {
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return Boolean(value);
  if (value === '0' || value === '1') return value === '1';
  return undefined;
}

function coerceCapabilityInt(value, min, max) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return undefined;
  return parsed;
}

function applyDeclaredTtsCapabilities(target, caps) {
  if (!caps || typeof caps !== 'object') return target;
  const utteranceFade = coerceCapabilityBool(caps.utteranceFade);
  if (utteranceFade !== undefined) target.utteranceFade = utteranceFade;
  else if (caps.utteranceFade !== undefined) {
    console.warn('[voice-plugin] ignoring invalid TTS capability utteranceFade:', caps.utteranceFade);
  }
  const interSentencePauseMs = coerceCapabilityInt(caps.interSentencePauseMs, 0, 1000);
  if (interSentencePauseMs !== undefined) target.interSentencePauseMs = interSentencePauseMs;
  else if (caps.interSentencePauseMs !== undefined) {
    console.warn('[voice-plugin] ignoring invalid TTS capability interSentencePauseMs:', caps.interSentencePauseMs);
  }
  const firstMinLetters = coerceCapabilityInt(caps.firstMinLetters, 4, 30);
  if (firstMinLetters !== undefined) target.firstMinLetters = firstMinLetters;
  else if (caps.firstMinLetters !== undefined && caps.firstMinLetters !== null) {
    console.warn('[voice-plugin] ignoring invalid TTS capability firstMinLetters:', caps.firstMinLetters);
  }
  const allowTextFallback = coerceCapabilityBool(caps.allowTextFallback);
  if (allowTextFallback !== undefined) target.allowTextFallback = allowTextFallback;
  else if (caps.allowTextFallback !== undefined) {
    console.warn('[voice-plugin] ignoring invalid TTS capability allowTextFallback:', caps.allowTextFallback);
  }
  return target;
}

function resolveTtsCapabilities(ttsConfig, providerCaps = null) {
  const base = ttsConfig?.provider === 'breeze'
    ? { ...BREEZE_DEFAULT_CAPABILITIES }
    : { utteranceFade: false, interSentencePauseMs: 0, firstMinLetters: null, allowTextFallback: false };
  const merged = applyDeclaredTtsCapabilities({ ...base }, providerCaps);
  if (typeof ttsConfig?.utteranceFade === 'boolean') merged.utteranceFade = ttsConfig.utteranceFade;
  if (Number.isFinite(Number(ttsConfig?.interSentencePauseMs)) && Number(ttsConfig.interSentencePauseMs) >= 0) {
    merged.interSentencePauseMs = Math.round(Number(ttsConfig.interSentencePauseMs));
  }
  if (Number.isFinite(Number(ttsConfig?.firstMinLetters)) && Number(ttsConfig.firstMinLetters) > 0) {
    merged.firstMinLetters = Math.round(Number(ttsConfig.firstMinLetters));
  }
  if (typeof ttsConfig?.allowTextFallback === 'boolean') merged.allowTextFallback = ttsConfig.allowTextFallback;
  return merged;
}

function customTtsNormConfig(ttsConfig) {
  return {
    inputFormat: ttsConfig.inputFormat || 'auto',
    pcmRate: ttsConfig.pcmRate || OUTPUT_RATE,
    pcmChannels: ttsConfig.pcmChannels || 1,
    httpMode: ttsConfig.httpMode || 'stream',
    ...ttsConfig,
  };
}

function wrapNormalizedCustomTts(ttsConfig, streamFn) {
  return async function* customNormalizedStream(text, signal, observe) {
    if (!String(text ?? '').trim()) return;
    const wrappedStream = async function* wrappedCustomStream(cfg, request, limited, metadata) {
      yield* streamFn(cfg, request, limited, metadata, observe);
    };
    try {
      yield* normalizedSpeech(customTtsNormConfig(ttsConfig), wrappedStream, text, signal, observe);
    } catch (error) {
      throw requestFailure(error, signal);
    }
  };
}

async function transcribeWithDeadline(sttConfig, signal, run) {
  const timeoutMs = Number(sttConfig?.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return run(signal);
  const limited = stageSignal(signal, timeoutMs);
  try {
    return await run(limited);
  } catch (error) {
    throw requestFailure(error, limited);
  }
}

function createCustomSttAdapter(sttConfig) {
  const factory = getSttProvider(sttConfig?.provider);
  if (!factory) {
    if (sttConfig?.mode === 'custom') {
      throw new Error(`Custom STT provider "${sttConfig.provider}" is not registered`);
    }
    return null;
  }
  const instance = factory(sttConfig, { wavFromPcm, stageSignal, requestFailure, ProviderError });
  if (typeof instance === 'function') {
    return { transcribe: instance };
  }
  if (!instance || typeof instance.transcribe !== 'function') {
    throw new Error(`Custom STT provider "${sttConfig.provider}" must return a transcribe() function`);
  }
  return instance;
}

function createCustomTtsAdapter(ttsConfig) {
  const factory = getTtsProvider(ttsConfig?.provider);
  if (!factory) {
    if (ttsConfig?.mode === 'custom') {
      throw new Error(`Custom TTS provider "${ttsConfig.provider}" is not registered`);
    }
    return null;
  }
  const instance = factory(ttsConfig, {
    normalizeAudio,
    normalizedSpeech,
    withDeadline,
    requestFailure,
    ProviderError,
  });
  if (typeof instance === 'function') {
    return {
      synthesize: wrapNormalizedCustomTts(ttsConfig, async function* customFnStream(_cfg, text, signal, _metadata, observe) {
        yield* instance(text, signal, observe);
      }),
      capabilities: resolveTtsCapabilities(ttsConfig),
    };
  }
  if (!instance || (typeof instance.synthesize !== 'function' && typeof instance.stream !== 'function')) {
    throw new Error(`Custom TTS provider "${ttsConfig.provider}" must return a stream() or synthesize() generator`);
  }
  const capabilities = resolveTtsCapabilities(ttsConfig, instance.capabilities);
  const synth = typeof instance.synthesize === 'function'
    ? wrapNormalizedCustomTts(ttsConfig, async function* customSynthStream(_cfg, text, signal, _metadata, observe) {
        yield* instance.synthesize(text, signal, observe);
      })
    : wrapNormalizedCustomTts(ttsConfig, (cfg, text, signal, metadata) => instance.stream(cfg, text, signal, metadata));
  return {
    synthesize: synth,
    capabilities,
    close: typeof instance.close === 'function' ? () => instance.close() : undefined,
  };
}

export function makeAdapters(config) {
  const customStt = config.stt?.mode !== 'mock' ? createCustomSttAdapter(config.stt) : null;
  const senseVoice = !customStt && config.stt?.provider === 'sensevoice-stdio'
    ? new SenseVoiceStt(config.stt, wavFromPcm)
    : null;
  const llm = createLlmProvider(config.llm, withDeadline);
  const customTts = config.tts?.mode !== 'mock' ? createCustomTtsAdapter(config.tts) : null;
  const ttsCapabilities = customTts ? customTts.capabilities : resolveTtsCapabilities(config.tts);
  const speaker = createSpeakerProvider(config.speaker);
  const sileroVad = config.vadProvider?.provider === 'silero-stdio'
    ? new SileroVadStdioProvider(config.vadProvider)
    : null;
  return {
    vadScorer: sileroVad,
    warmupVad: sileroVad ? () => sileroVad.warmup() : undefined,
    transcribe: customStt
      ? (pcm, signal, onFirstByte) => transcribeWithDeadline(
        config.stt,
        signal,
        (limited) => customStt.transcribe(pcm, limited, onFirstByte),
      )
      : senseVoice
        ? (pcm, signal, onFirstByte) => senseVoice.transcribe(pcm, signal, onFirstByte)
        : (pcm, signal, onFirstByte) => transcribe(config.stt, pcm, signal, onFirstByte),
    warmupStt: customStt?.warmup
      ? (signal) => customStt.warmup(signal)
      : senseVoice
        ? (signal) => senseVoice.warmup(signal)
        : undefined,
    identifySpeaker: speaker.identify,
    extractSpeakerEmbedding: speaker.extractEmbedding,
    speakerStore: speaker.store,
    warmupSpeaker: speaker.warmup,
    close: async () => {
      await Promise.all([
        customStt?.close?.(),
        senseVoice?.close(),
        customTts?.close?.(),
        speaker.close(),
        sileroVad?.close(),
      ]);
    },
    generate: llm.generate,
    commitTurn: llm.commitTurn,
    ttsCapabilities,
    synthesize: customTts
      ? (text, signal, observe) => withDeadline(
        config.tts,
        signal,
        (limited) => customTts.synthesize(text, limited, observe),
      )
      : (text, signal, observe) => synthesize(config.tts, text, signal, observe),
  };
}
