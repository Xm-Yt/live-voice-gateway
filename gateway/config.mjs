import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VAD_SETTINGS } from './audio/vad.mjs';
import {
  BUILTIN_LLM_PROVIDERS,
  BUILTIN_STT_PROVIDERS,
  BUILTIN_TTS_PROVIDERS,
  hasLlmProvider,
  hasSttProvider,
  hasTtsProvider,
} from './plugins.mjs';
import { parseTtsTemplate } from './providers/tts-request.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_PROMPT =
  'You are in a real-time voice call. Respond naturally and concisely in spoken language (1 to 3 sentences). Avoid Markdown, code blocks, or emojis.';

const VALID_HOST_ENTRY_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;
const VALID_VOICE_CONVERSATION_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const VALID_HTTP_HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const VALID_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_HOOK_AUTH_HEADERS = new Set(['content-type', 'authorization', 'host', 'content-length']);
const RESERVED_MODEL_ENV_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_DEBUG',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP',
]);

export function isLoopbackHost(host) {
  const clean = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean === '::1' || clean === '::ffff:127.0.0.1') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(clean);
}

function parseAllowedHosts(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const list = [];
  for (const part of text.split(',')) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (!VALID_HOST_ENTRY_RE.test(entry)) {
      throw new ConfigError(`Invalid host entry in VOICE_ALLOWED_HOSTS: ${entry}`);
    }
    const portMatch = entry.match(/:(\d+)$/);
    if (portMatch) {
      const p = Number(portMatch[1]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new ConfigError(`Invalid port in VOICE_ALLOWED_HOSTS: ${entry}`);
      }
    }
    if (!list.includes(entry)) list.push(entry);
  }
  return list;
}

function parsePublicOrigin(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError('VOICE_PUBLIC_ORIGIN must be a valid http:// or https:// origin');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new ConfigError('VOICE_PUBLIC_ORIGIN must be a valid http:// or https:// origin without credentials');
  }
  if ((url.pathname && url.pathname !== '/') || url.search) {
    throw new ConfigError('VOICE_PUBLIC_ORIGIN must be an origin without path or query string');
  }
  return url.origin;
}

function parseAllowedOrigins(raw) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((item) => {
      if (!item) return false;
      try {
        const u = new URL(item);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    })
    .map((item) => new URL(item).origin);
}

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

function decimal(env, name, fallback, min, max) {
  const raw = env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(name + ' must be a number between ' + min + ' and ' + max);
  }
  return value;
}

function existingFile(path, message) {
  try {
    if (statSync(path).isFile()) return path;
  } catch { /* ignore */ }
  throw new ConfigError(message);
}

function readVadProviderConfig(env) {
  const provider = choice(env, 'VAD_PROVIDER', ['energy', 'silero-stdio']);
  if (provider === 'energy') return { provider };
  const pythonEnv = env.SILERO_VAD_PYTHON?.trim() ? 'SILERO_VAD_PYTHON' : 'STT_PYTHON';
  const script = existingFile(
    resolve(ROOT, env.SILERO_VAD_SCRIPT?.trim() || resolve(ROOT, 'scripts', 'silero-vad-worker.py')),
    'SILERO_VAD_SCRIPT must point to an existing file',
  );
  const modelRaw = env.SILERO_VAD_MODEL?.trim();
  if (!modelRaw) throw new ConfigError('Missing SILERO_VAD_MODEL (path to silero_vad.onnx)');
  const model = existingFile(resolve(ROOT, modelRaw), 'SILERO_VAD_MODEL must point to an existing file');
  return {
    provider,
    python: executablePath(env, pythonEnv),
    script,
    model,
    threshold: decimal(env, 'SILERO_VAD_THRESHOLD', 0.5, 0.05, 0.95),
    timeoutMs: number(env, 'SILERO_VAD_TIMEOUT_MS', 150, 10, 5000),
    readyTimeoutMs: 15000,
  };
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

function optionalBool(env, name) {
  if (!env[name]?.trim()) return undefined;
  return choice(env, name, ['0', '1']) === '1';
}

function optionalInt(env, name, min, max) {
  if (!env[name]?.trim()) return undefined;
  return number(env, name, min, min, max);
}

function resolvePluginFile(rawSpec, envName) {
  const resolvedPlugin = resolve(ROOT, rawSpec);
  const ext = extname(resolvedPlugin).toLowerCase();
  if (!['.mjs', '.js'].includes(ext) || !existsSync(resolvedPlugin) || !statSync(resolvedPlugin).isFile()) {
    throw new ConfigError(`${envName} must point to an existing .mjs or .js file`);
  }
  return resolvedPlugin;
}

function parsePluginPaths(env) {
  const paths = [];
  const rawList = String(env.VOICE_PLUGIN ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const spec of rawList) {
    const resolved = resolvePluginFile(spec, 'VOICE_PLUGIN');
    if (!paths.includes(resolved)) paths.push(resolved);
  }
  const legacyRaw = env.VOICE_LLM_PLUGIN?.trim() || '';
  if (legacyRaw) {
    const resolved = resolvePluginFile(legacyRaw, 'VOICE_LLM_PLUGIN');
    if (!paths.includes(resolved)) paths.push(resolved);
  }
  return paths;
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
  const authHeader = env.VOICE_HOOK_AUTH_HEADER?.trim() || '';
  if (authHeader && !VALID_HTTP_HEADER_RE.test(authHeader)) {
    throw new ConfigError('VOICE_HOOK_AUTH_HEADER must be a valid HTTP header name');
  }
  if (authHeader && RESERVED_HOOK_AUTH_HEADERS.has(authHeader.toLowerCase())) {
    throw new ConfigError('VOICE_HOOK_AUTH_HEADER must not override reserved HTTP headers');
  }

  return {
    baseUrl,
    turnUrl,
    commitUrl,
    token: env.VOICE_HOOK_TOKEN?.trim() || '',
    authHeader,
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
  const pluginPaths = parsePluginPaths(env);
  const hasAnyPlugin = pluginPaths.length > 0;

  if (name === 'llm') {
    const rawProvider = env.LLM_PROVIDER?.trim() || '';
    const rawMode = env.LLM_MODE?.trim() || '';
    const pluginRaw = env.VOICE_LLM_PLUGIN?.trim() || '';
    const pluginPath = pluginRaw ? resolvePluginFile(pluginRaw, 'VOICE_LLM_PLUGIN') : '';

    const mode = forceMock ? 'mock' : (rawMode ? choice(env, 'LLM_MODE', ['mock', 'openai']) : 'mock');
    const builtinProviders = [...BUILTIN_LLM_PROVIDERS];
    let provider;
    if (forceMock) {
      provider = 'mock';
    } else if (!rawProvider || rawProvider === 'generic') {
      provider = mode;
    } else if (BUILTIN_LLM_PROVIDERS.has(rawProvider) || hasLlmProvider(rawProvider) || hasAnyPlugin) {
      provider = rawProvider;
    } else {
      throw new ConfigError(`LLM_PROVIDER must be one of: ${builtinProviders.join(', ')} (or a registered custom provider)`);
    }
    const hook = readHookConfig(env, provider === 'webhook');

    if (forceMock || provider === 'mock') {
      return { mode: 'mock', provider: 'mock', hook };
    }

    const timeoutMs = number(env, 'LLM_TIMEOUT_MS', spec.timeout, 100, 180000);
    const maxTokens = number(env, 'LLM_MAX_TOKENS', 256, 16, 1024);

    if (provider !== 'openai' && provider !== 'webhook') {
      return {
        mode: 'custom',
        provider,
        ...(pluginPath ? { plugin: pluginPath } : {}),
        timeoutMs,
        maxTokens,
        model: env.LLM_MODEL?.trim() || undefined,
        url: env.LLM_BASE_URL?.trim() ? optionalEndpoint(env.LLM_BASE_URL, ['http:', 'https:']) : null,
        key: env.LLM_API_KEY?.trim() || '',
        hook,
      };
    }

    if (provider === 'webhook') {
      return {
        mode: 'webhook',
        provider: 'webhook',
        url: hook.turnUrl,
        commitUrl: hook.commitUrl,
        sessionId: hook.sessionId,
        token: hook.token,
        authHeader: hook.authHeader,
        commitTimeoutMs: hook.commitTimeoutMs,
        maxTokens,
        timeoutMs,
        hook,
      };
    }

    const url = endpoint(env, 'LLM_BASE_URL', 'https://api.openai.com/v1', ['http:', 'https:'], '/chat/completions');
    const deepSeek = url.hostname === 'api.deepseek.com';
    const apiKey = env.LLM_API_KEY?.trim() || (deepSeek ? env.DEEPSEEK_API_KEY?.trim() : env.OPENAI_API_KEY?.trim()) || '';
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
    const rawSttProvider = env.STT_PROVIDER?.trim() || 'generic';
    if (!BUILTIN_STT_PROVIDERS.has(rawSttProvider)) {
      if (hasSttProvider(rawSttProvider) || hasAnyPlugin) {
        return {
          mode: 'custom',
          provider: rawSttProvider,
          timeoutMs: number(env, 'STT_TIMEOUT_MS', spec.timeout, 100, 180000),
          model: env.STT_MODEL?.trim() || undefined,
          language: env.STT_LANGUAGE?.trim() || undefined,
          url: env.STT_BASE_URL?.trim() ? optionalEndpoint(env.STT_BASE_URL, ['http:', 'https:']) : null,
          key: env.STT_API_KEY?.trim() || '',
        };
      }
      throw new ConfigError(
        `STT_PROVIDER must be one of: ${[...BUILTIN_STT_PROVIDERS].join(', ')} (or a registered custom provider)`,
      );
    }
    const sttProvider = rawSttProvider;
    if (sttProvider === 'sensevoice-stdio') {
      const modelEnv = env.STT_MODEL_ENV?.trim() || 'ASR_MODEL_DIR';
      if (!VALID_ENV_NAME_RE.test(modelEnv)) {
        throw new ConfigError('STT_MODEL_ENV must be a valid environment variable name');
      }
      if (RESERVED_MODEL_ENV_NAMES.has(modelEnv.toUpperCase())) {
        throw new ConfigError('STT_MODEL_ENV must not override critical process environment variables');
      }
      return {
        mode: 'stdio',
        provider: 'sensevoice-stdio',
        python: executablePath(env, 'STT_PYTHON'),
        script: executablePath(env, 'STT_SCRIPT'),
        modelDir: env.STT_MODEL_DIR?.trim() || '',
        modelEnv,
        readyTimeoutMs: number(env, 'STT_READY_TIMEOUT_MS', 15000, 100, 180000),
        timeoutMs: number(env, 'STT_TIMEOUT_MS', spec.timeout, 100, 180000),
        maxQueue: number(env, 'SENSEVOICE_MAX_QUEUE', 4, 1, 64),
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
    const rawTtsProvider = env.TTS_PROVIDER?.trim() || 'generic';
    const utteranceFade = optionalBool(env, 'TTS_UTTERANCE_FADE');
    const interSentencePauseMs = optionalInt(env, 'TTS_INTER_SENTENCE_PAUSE_MS', 0, 1000);
    const allowTextFallback = optionalBool(env, 'TTS_ALLOW_TEXT_FALLBACK');
    const capOverrides = {
      ...(utteranceFade !== undefined ? { utteranceFade } : {}),
      ...(interSentencePauseMs !== undefined ? { interSentencePauseMs } : {}),
      ...(allowTextFallback !== undefined ? { allowTextFallback } : {}),
    };

    if (!BUILTIN_TTS_PROVIDERS.has(rawTtsProvider)) {
      if (hasTtsProvider(rawTtsProvider) || hasAnyPlugin) {
        const firstMinLetters = env.TTS_FIRST_MIN_LETTERS?.trim()
          ? number(env, 'TTS_FIRST_MIN_LETTERS', 8, 4, 30)
          : null;
        return {
          mode: 'custom',
          provider: rawTtsProvider,
          timeoutMs: number(env, 'TTS_TIMEOUT_MS', spec.timeout, 100, 180000),
          prefetch: number(env, 'TTS_PREFETCH', 1, 1, 4),
          firstMinLetters,
          inputFormat: choice(env, 'TTS_INPUT_FORMAT', ['auto', 'wav', 'pcm']),
          pcmRate: number(env, 'TTS_PCM_RATE', 24000, 8000, 96000),
          pcmChannels: number(env, 'TTS_PCM_CHANNELS', 1, 1, 8),
          httpMode: choice(env, 'TTS_HTTP_MODE', ['stream', 'sentence']),
          voice: env.TTS_VOICE?.trim() || undefined,
          key: env.TTS_API_KEY?.trim() || '',
          url: env.TTS_URL?.trim() ? optionalEndpoint(env.TTS_URL, ['http:', 'https:', 'ws:', 'wss:']) : null,
          ...capOverrides,
        };
      }
      throw new ConfigError(
        `TTS_PROVIDER must be one of: ${[...BUILTIN_TTS_PROVIDERS].join(', ')} (or a registered custom provider)`,
      );
    }
    const ttsProvider = rawTtsProvider;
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
        totalTimeoutMs: number(env, 'BREEZE_TOTAL_TIMEOUT_MS', 60000, 100, 2147483647),
        prefetch: number(env, 'TTS_PREFETCH', 2, 1, 4),
        firstMinLetters,
        ...capOverrides,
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
        ...capOverrides,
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
  const utteranceFade = optionalBool(env, 'TTS_UTTERANCE_FADE');
  const interSentencePauseMs = optionalInt(env, 'TTS_INTER_SENTENCE_PAUSE_MS', 0, 1000);
  const allowTextFallback = optionalBool(env, 'TTS_ALLOW_TEXT_FALLBACK');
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
    ...(utteranceFade !== undefined ? { utteranceFade } : {}),
    ...(interSentencePauseMs !== undefined ? { interSentencePauseMs } : {}),
    ...(allowTextFallback !== undefined ? { allowTextFallback } : {}),
  };
}

function floatNumber(env, name, fallback, min, max) {
  const raw = env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

function readSpeakerConfig(env, forceMock = false) {
  const rawMode = env.SPEAKER_MODE?.trim() || 'off';
  let mode;
  if (forceMock) {
    mode = rawMode === 'off' ? 'off' : 'mock';
  } else {
    mode = choice({ ...env, SPEAKER_MODE: rawMode }, 'SPEAKER_MODE', ['off', 'mock', 'stdio', 'webhook']);
  }
  const policy = choice(env, 'SPEAKER_POLICY', ['label', 'owner-only']);
  const minDurationMs = number(env, 'SPEAKER_MIN_DURATION_MS', 1200, 200, 30000);
  const threshold = floatNumber(env, 'SPEAKER_THRESHOLD', 0.65, 0.01, 1);
  const shortFallback = choice(env, 'SPEAKER_SHORT_FALLBACK', ['allow', 'reject']);
  const storeRaw = env.SPEAKER_STORE_PATH?.trim() || './data/speakers.json';
  const storePath = resolve(ROOT, storeRaw);
  const apiToken = env.SPEAKER_API_TOKEN?.trim() || '';
  const historyPrefix = choice(env, 'SPEAKER_HISTORY_PREFIX', ['1', '0']) === '1';

  const base = {
    mode,
    policy,
    minDurationMs,
    threshold,
    shortFallback,
    storePath,
    apiToken,
    historyPrefix,
  };

  if (mode === 'off' || mode === 'mock') {
    return base;
  }

  if (mode === 'stdio') {
    const pythonEnv = env.SPEAKER_PYTHON?.trim() ? 'SPEAKER_PYTHON' : 'STT_PYTHON';
    const python = executablePath(env, pythonEnv);
    const scriptRaw = env.SPEAKER_SCRIPT?.trim() || resolve(ROOT, 'scripts', 'speaker-worker.py');
    const scriptResolved = resolve(ROOT, scriptRaw);
    try {
      if (!statSync(scriptResolved).isFile()) throw new Error();
    } catch {
      throw new ConfigError('SPEAKER_SCRIPT must point to an existing file');
    }
    const backend = choice(env, 'SPEAKER_BACKEND', ['sherpa-onnx', 'wespeaker']);
    const device = env.SPEAKER_DEVICE?.trim() || (backend === 'wespeaker' ? 'cuda' : 'cpu');
    return {
      ...base,
      python,
      script: scriptResolved,
      backend,
      model: env.SPEAKER_MODEL?.trim() || '',
      device,
      readyTimeoutMs: number(env, 'SPEAKER_READY_TIMEOUT_MS', 30000, 100, 180000),
      timeoutMs: number(env, 'SPEAKER_TIMEOUT_MS', 15000, 100, 180000),
      maxQueue: number(env, 'SPEAKER_MAX_QUEUE', 4, 1, 64),
    };
  }

  return {
    ...base,
    webhookUrl: endpoint(env, 'SPEAKER_WEBHOOK_URL', '', ['http:', 'https:']),
    webhookToken: env.SPEAKER_WEBHOOK_TOKEN?.trim() || '',
    timeoutMs: number(env, 'SPEAKER_TIMEOUT_MS', 15000, 100, 180000),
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
    vad[key] = number(env, envName, initial, min, max);
  }

  const host = env.HOST?.trim() || '127.0.0.1';
  const wsSecret = env.VOICE_WS_SECRET?.trim() || '';
  const allowInsecureRemote = /^(1|true)$/i.test(env.VOICE_ALLOW_INSECURE_REMOTE?.trim() || '');
  if (!isLoopbackHost(host) && !wsSecret && !allowInsecureRemote) {
    throw new ConfigError(
      'Refusing to bind non-loopback HOST without VOICE_WS_SECRET (set VOICE_WS_SECRET or VOICE_ALLOW_INSECURE_REMOTE=1)',
    );
  }
  const allowedHosts = parseAllowedHosts(env.VOICE_ALLOWED_HOSTS);
  const publicOrigin = parsePublicOrigin(env.VOICE_PUBLIC_ORIGIN);
  const allowedOrigins = parseAllowedOrigins(env.VOICE_ALLOWED_ORIGINS);
  const maxSessions = number(env, 'VOICE_MAX_SESSIONS', 8, 1, 10000);
  const sessionOpenTimeoutMs = number(env, 'VOICE_SESSION_OPEN_TIMEOUT_MS', 10000, 100, 180000);
  const plugins = parsePluginPaths(env);

  const conversationPattern = env.VOICE_CONVERSATION_PATTERN?.trim() || '';
  let conversationRegex = null;
  if (conversationPattern) {
    try {
      conversationRegex = new RegExp(conversationPattern);
    } catch {
      throw new ConfigError('VOICE_CONVERSATION_PATTERN must be a valid regular expression');
    }
  }
  const defaultConversation = env.VOICE_DEFAULT_CONVERSATION?.trim() || 'default:main';
  if (!VALID_VOICE_CONVERSATION_RE.test(defaultConversation)
    || (conversationRegex && !conversationRegex.test(defaultConversation))) {
    throw new ConfigError('VOICE_DEFAULT_CONVERSATION does not match allowed conversation format');
  }

  const backchannelSource = choice(env, 'VOICE_BACKCHANNEL_SOURCE', ['tone', 'tts']);
  const backchannelCuesRaw = env.VOICE_BACKCHANNEL_CUES?.trim() || '';
  const backchannelCues = backchannelCuesRaw
    ? backchannelCuesRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 2)
    : ['嗯。', '嗯？'];
  if (backchannelCuesRaw && backchannelCues.length === 0) {
    throw new ConfigError('VOICE_BACKCHANNEL_CUES must contain at least one non-empty cue');
  }

  return {
    port: number(env, 'PORT', 18765, 0, 65535),
    host,
    wsSecret,
    allowInsecureRemote,
    allowedHosts,
    publicOrigin,
    allowedOrigins,
    maxSessions,
    sessionOpenTimeoutMs,
    plugins,
    defaultConversation,
    conversationPattern,
    backchannel: {
      source: backchannelSource,
      cues: backchannelCues,
    },
    systemPrompt: systemPrompt(env),
    features: Object.entries({
      recover: 'RECOVERABLE_BARGE_IN', endpoint: 'ADAPTIVE_ENDPOINTING',
      early: 'EARLY_STT', shortFirst: 'SHORT_FIRST_SEGMENT', buffer: 'ADAPTIVE_BUFFER',
      noise: 'ADAPTIVE_NOISE_GATE', backchannel: 'BACKCHANNEL',
    }).filter(([, key]) => /^(1|true)$/i.test(env['VOICE_' + key] || '')).map(([name]) => name),
    historyTurns: number(env, 'HISTORY_TURNS', 6, 0, 12),
    vad: { ...vad, bandpass: choice(env, 'VAD_BANDPASS', ['0', '1']) === '1' },
    vadProvider: readVadProviderConfig(env),
    transcriptNoiseFilter: choice(env, 'TRANSCRIPT_NOISE_FILTER', ['1', '0']) === '1',
    stt: readProviderConfig('stt', env, forceMock),
    llm: readProviderConfig('llm', env, forceMock),
    tts: readProviderConfig('tts', env, forceMock),
    speaker: readSpeakerConfig(env, forceMock),
  };
}
