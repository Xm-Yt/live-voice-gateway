import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VAD_SETTINGS } from './audio/vad.mjs';
import { parseTtsTemplate } from './providers/tts-request.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_PROMPT =
  'You are in a real-time voice call. Respond naturally and concisely in spoken language (1 to 3 sentences). Avoid Markdown, code blocks, or emojis.';

export class ConfigError extends Error {}

export function loadLocalEnv() {
  const path = fileURLToPath(new URL('../.env', import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}

function choice(env, name, allowed) {
  const value = env[name]?.trim() || allowed[0];
  if (!allowed.includes(value)) {
    throw new ConfigError(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function number(env, name, fallback, min, max) {
  const raw = env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function inside(root, targetPath) {
  const rel = relative(root, targetPath);
  return rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function systemPrompt(env) {
  const inline = env.SYSTEM_PROMPT?.trim();
  if (inline) return inline;
  const file = env.SYSTEM_PROMPT_FILE?.trim();
  if (!file) return DEFAULT_PROMPT;

  try {
    const path = resolve(ROOT, file);
    if (!inside(ROOT, path)) throw new Error();
    const real = realpathSync(path);
    if (!inside(realpathSync(ROOT), real)) throw new Error();
    const stat = statSync(real);
    if (!stat.isFile() || stat.size > 65536) throw new Error();
    const prompt = readFileSync(real, 'utf8').trim();
    if (!prompt) throw new Error();
    return prompt;
  } catch {
    throw new ConfigError('SYSTEM_PROMPT_FILE must be a readable non-empty UTF-8 file inside the project (max 64 KiB)');
  }
}

function endpoint(env, name, fallback, protocols, suffix = '') {
  const raw = env[name]?.trim() || fallback;
  if (!raw) throw new ConfigError(`Missing ${name}`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be a valid URL`);
  }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.hash) {
    throw new ConfigError(`${name} has an invalid protocol or contains credentials/hash`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (suffix && !path.endsWith(suffix)) url.pathname = path + suffix;
  return url;
}

function optionalEndpoint(raw, protocols, suffix = '') {
  const clean = String(raw ?? '').trim();
  if (!clean) return null;
  let url;
  try {
    url = new URL(clean);
  } catch {
    throw new ConfigError(`Invalid URL: ${clean}`);
  }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.hash) {
    throw new ConfigError(`Invalid protocol or credentials in URL: ${clean}`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (suffix && !path.endsWith(suffix)) url.pathname = path + suffix;
  return url;
}

function executablePath(env, name) {
  const path = env[name]?.trim();
  if (!path) throw new ConfigError(`Missing ${name}`);
  try {
    if (isAbsolute(path) && statSync(path).isFile()) return path;
  } catch { /* ignore */ }
  throw new ConfigError(`${name} must be an absolute path to an existing file`);
}

function readHookConfig(env, requireTurnUrl = false) {
  const baseRaw = env.VOICE_HOOK_BASE_URL?.trim() || (requireTurnUrl ? 'http://127.0.0.1:4000' : '');
  const baseUrl = baseRaw ? optionalEndpoint(baseRaw, ['http:', 'https:']) : null;
  const turnUrl = env.VOICE_HOOK_TURN_URL?.trim()
    ? optionalEndpoint(env.VOICE_HOOK_TURN_URL, ['http:', 'https:'])
    : (baseUrl ? optionalEndpoint(baseUrl.href, ['http:', 'https:'], '/voice/turn') : null);
  const commitUrl = env.VOICE_HOOK_COMMIT_URL?.trim()
    ? optionalEndpoint(env.VOICE_HOOK_COMMIT_URL, ['http:', 'https:'])
    : (baseUrl ? optionalEndpoint(baseUrl.href, ['http:', 'https:'], '/voice/commit') : null);

  return {
    baseUrl,
    turnUrl,
    commitUrl,
    token: env.VOICE_HOOK_TOKEN?.trim() || '',
    sessionId: env.VOICE_HOOK_SESSION_ID?.trim() || 'voice-default',
    commitTimeoutMs: number(env, 'VOICE_HOOK_COMMIT_TIMEOUT_MS', 2000, 100, 30000),
  };
}

const PROVIDERS = {
  stt: { modes: ['mock', 'openai'], timeout: 25000 },
  llm: { modes: ['mock', 'openai'], timeout: 45000 },
  tts: { modes: ['mock', 'http', 'ws'], timeout: 30000 },
};

export function readProviderConfig(name, env = process.env, forceMock = false) {
  const spec = PROVIDERS[name];
  const prefix = name.toUpperCase();

  if (name === 'llm') {
    const provider = forceMock ? 'mock' : choice(env, 'LLM_PROVIDER', ['openai', 'webhook', 'mock']);
    const mode = forceMock ? 'mock' : choice(env, 'LLM_MODE', ['mock', 'openai']);
    const hook = readHookConfig(env, provider === 'webhook' && mode !== 'mock');

    if (forceMock || mode === 'mock' || provider === 'mock') {
      return { mode: 'mock', provider: 'mock', hook };
    }

    const timeoutMs = number(env, 'LLM_TIMEOUT_MS', spec.timeout, 100, 180000);
    const maxTokens = number(env, 'LLM_MAX_TOKENS', 256, 16, 1024);

    if (provider === 'webhook') {
      return {
        mode: 'webhook',
        provider: 'webhook',
        url: hook.turnUrl,
        commitUrl: hook.commitUrl,
        sessionId: hook.sessionId,
        token: hook.token,
        commitTimeoutMs: hook.commitTimeoutMs,
        maxTokens,
        timeoutMs,
        hook,
      };
    }

    const url = endpoint(env, 'LLM_BASE_URL', 'https://api.openai.com/v1', ['http:', 'https:'], '/chat/completions');
    const deepSeek = url.hostname === 'api.deepseek.com';
    const apiKey = env.LLM_API_KEY?.trim() || (deepSeek ? env.DEEPSEEK_API_KEY?.trim() : '');
    if ((deepSeek || url.hostname === 'api.openai.com') && !apiKey) {
      throw new ConfigError('Missing LLM_API_KEY');
    }
    return {
      mode: 'openai',
      provider: 'openai',
      timeoutMs,
      key: apiKey,
      deepSeek,
      url,
      model: env.LLM_MODEL?.trim() || 'gpt-4o-mini',
      maxTokens,
      hook,
    };
  }

  if (name === 'stt' && !forceMock) {
    const sttProvider = choice(env, 'STT_PROVIDER', ['generic', 'sensevoice-stdio', 'openai']);
    if (sttProvider === 'sensevoice-stdio') {
      return {
        mode: 'stdio',
        provider: 'sensevoice-stdio',
        python: executablePath(env, 'STT_PYTHON'),
        script: executablePath(env, 'STT_SCRIPT'),
        modelDir: env.STT_MODEL_DIR?.trim() || '',
        readyTimeoutMs: number(env, 'STT_READY_TIMEOUT_MS', 15000, 100, 180000),
        timeoutMs: number(env, 'STT_TIMEOUT_MS', spec.timeout, 100, 180000),
      };
    }
    if (sttProvider === 'openai') {
      const apiKey = env.STT_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.LLM_API_KEY?.trim();
      if (!apiKey) throw new ConfigError('Missing STT_API_KEY (or OPENAI_API_KEY / LLM_API_KEY)');
      const baseFallback = env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
      return {
        mode: 'openai',
        provider: 'openai',
        timeoutMs: number(env, 'STT_TIMEOUT_MS', spec.timeout, 100, 180000),
        key: apiKey,
        url: endpoint(env, 'STT_BASE_URL', baseFallback, ['http:', 'https:'], '/audio/transcriptions'),
        model: env.STT_MODEL?.trim() || 'whisper-1',
        language: env.STT_LANGUAGE?.trim() || undefined,
      };
    }
  }

  if (name === 'tts' && !forceMock) {
    const ttsProvider = choice(env, 'TTS_PROVIDER', ['generic', 'breeze', 'openai']);
    if (ttsProvider === 'breeze') {
      const voice = env.BREEZE_VOICE?.trim();
      if (!voice) throw new ConfigError('Missing BREEZE_VOICE (registered Breeze voice ID)');
      const seed = Number(env.BREEZE_SEED?.trim() || '13');
      const cfgScale = Number(env.BREEZE_CFG_SCALE?.trim() || '1.4');
      const firstMinLetters = env.TTS_FIRST_MIN_LETTERS?.trim()
        ? number(env, 'TTS_FIRST_MIN_LETTERS', 8, 4, 30)
        : null;
      return {
        mode: 'http',
        provider: 'breeze',
        url: endpoint(env, 'BREEZE_URL', 'http://127.0.0.1:8080', ['http:', 'https:'], '/v1/audio/speech'),
        voice,
        seed: Number.isFinite(seed) ? Math.trunc(seed) : 13,
        cfgScale: Number.isFinite(cfgScale) ? cfgScale : undefined,
        timeoutMs: number(env, 'BREEZE_TIMEOUT_MS', 480000, 0, 2147483647) || 480000,
        prefetch: number(env, 'TTS_PREFETCH', 2, 1, 4),
        firstMinLetters,
      };
    }
    if (ttsProvider === 'openai') {
      const apiKey = env.TTS_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.LLM_API_KEY?.trim();
      if (!apiKey) throw new ConfigError('Missing TTS_API_KEY (or OPENAI_API_KEY / LLM_API_KEY)');
      const baseFallback = env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
      const firstMinLetters = env.TTS_FIRST_MIN_LETTERS?.trim()
        ? number(env, 'TTS_FIRST_MIN_LETTERS', 8, 4, 30)
        : null;
      return {
        mode: 'http',
        provider: 'openai',
        timeoutMs: number(env, 'TTS_TIMEOUT_MS', spec.timeout, 100, 180000),
        key: apiKey,
        url: endpoint(env, 'TTS_BASE_URL', baseFallback, ['http:', 'https:'], '/audio/speech'),
        model: env.TTS_MODEL?.trim() || 'gpt-4o-mini-tts',
        voice: env.TTS_VOICE?.trim() || 'alloy',
        inputFormat: 'auto',
        pcmRate: 24000,
        pcmChannels: 1,
        prefetch: number(env, 'TTS_PREFETCH', 1, 1, 4),
        firstMinLetters,
        httpMode: choice(env, 'TTS_HTTP_MODE', ['stream', 'sentence']),
      };
    }
  }

  const mode = forceMock ? 'mock' : choice(env, `${prefix}_MODE`, spec.modes);
  if (mode === 'mock') return { mode };
  const timeoutMs = number(env, `${prefix}_TIMEOUT_MS`, spec.timeout, 100, 180000);
  const key = env[`${prefix}_API_KEY`]?.trim();

  if (name === 'stt') {
    const url = endpoint(env, 'STT_BASE_URL', 'http://127.0.0.1:8000/v1', ['http:', 'https:'], '/audio/transcriptions');
    if (url.hostname === 'api.openai.com' && !key) throw new ConfigError('Missing STT_API_KEY');
    return {
      mode,
      timeoutMs,
      key,
      url,
      model: env.STT_MODEL?.trim() || 'Systran/faster-whisper-small',
      language: env.STT_LANGUAGE?.trim(),
    };
  }

  const protocols = mode === 'http' ? ['http:', 'https:'] : ['ws:', 'wss:'];
  const httpMode = mode === 'http' ? choice(env, 'TTS_HTTP_MODE', ['stream', 'sentence']) : 'stream';
  let template;
  if (mode === 'http' && env.TTS_HTTP_JSON_TEMPLATE?.trim()) {
    try {
      template = parseTtsTemplate(env.TTS_HTTP_JSON_TEMPLATE);
    } catch {
      throw new ConfigError('TTS_HTTP_JSON_TEMPLATE must be a JSON object containing {{text}}');
    }
  }
  const firstMinLetters = env.TTS_FIRST_MIN_LETTERS?.trim()
    ? number(env, 'TTS_FIRST_MIN_LETTERS', 8, 4, 30)
    : null;
  return {
    mode,
    timeoutMs,
    key,
    url: endpoint(env, 'TTS_URL', '', protocols),
    voice: env.TTS_VOICE?.trim() || undefined,
    inputFormat: choice(env, 'TTS_INPUT_FORMAT', ['auto', 'wav', 'pcm']),
    requestFormat: choice(env, 'TTS_REQUEST_FORMAT', ['pcm_s16le', 'wav']),
    pcmRate: number(env, 'TTS_PCM_RATE', 24000, 8000, 96000),
    pcmChannels: number(env, 'TTS_PCM_CHANNELS', 1, 1, 8),
    prefetch: number(env, 'TTS_PREFETCH', 1, 1, 4),
    firstMinLetters,
    httpMode,
    template,
  };
}

export function readConfig(env = process.env, forceMock = false) {
  const vad = {};
  for (const [key, envName] of Object.entries({
    startDb: 'VAD_START_DB',
    silenceMs: 'VAD_SILENCE_MS',
    bargeMs: 'VAD_BARGE_MS',
  })) {
    const { initial, min, max } = VAD_SETTINGS[key];
    const fallback = key === 'silenceMs' ? 360 : initial;
    vad[key] = number(env, envName, fallback, min, max);
  }

  return {
    port: number(env, 'PORT', 18765, 0, 65535),
    host: env.HOST?.trim() || '127.0.0.1',
    systemPrompt: systemPrompt(env),
    features: Object.entries({
      recover: 'RECOVERABLE_BARGE_IN', endpoint: 'ADAPTIVE_ENDPOINTING',
      early: 'EARLY_STT', shortFirst: 'SHORT_FIRST_SEGMENT', buffer: 'ADAPTIVE_BUFFER',
      noise: 'ADAPTIVE_NOISE_GATE', backchannel: 'BACKCHANNEL',
    }).filter(([, key]) => /^(1|true)$/i.test(env['VOICE_' + key] || '')).map(([name]) => name),
    historyTurns: number(env, 'HISTORY_TURNS', 6, 0, 12),
    vad: { ...vad, bandpass: choice(env, 'VAD_BANDPASS', ['0', '1']) === '1' },
    stt: readProviderConfig('stt', env, forceMock),
    llm: readProviderConfig('llm', env, forceMock),
    tts: readProviderConfig('tts', env, forceMock),
  };
}
