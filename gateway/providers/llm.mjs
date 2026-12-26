import { existsSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProviderError } from '../provider-error.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BUILTIN_LLM_PROVIDERS = new Set(['generic', 'openai', 'webhook', 'mock']);
const authHeaders = (key) => (key ? { Authorization: `Bearer ${key}` } : {});
const customProviders = new Map();
const loadedPlugins = new Set();

/**
 * Register a custom pluggable LLM provider.
 * @param {string} name
 * @param {(config: object) => { generate: Function, commitTurn?: Function }} factory
 */
export function registerLlmProvider(name, factory) {
  const key = String(name ?? '').trim();
  if (!key || typeof factory !== 'function') {
    throw new TypeError('registerLlmProvider requires a provider name and factory function');
  }
  customProviders.set(key, factory);
}

export function hasLlmProvider(name) {
  const key = String(name ?? '').trim();
  return Boolean(key && customProviders.has(key));
}

export function unregisterLlmProvider(name) {
  const key = String(name ?? '').trim();
  return customProviders.delete(key);
}

export function listLlmProviders() {
  return [...customProviders.keys()];
}

export async function loadLlmPlugin(pluginSpec, expectedProvider = '', baseDir = ROOT) {
  const raw = String(pluginSpec ?? '').trim();
  if (!raw) return;
  const resolved = resolve(baseDir, raw);
  const ext = extname(resolved).toLowerCase();
  if (!['.mjs', '.js'].includes(ext) || !existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`VOICE_LLM_PLUGIN must point to an existing .mjs or .js file: ${raw}`);
  }
  const url = pathToFileURL(resolved).href;
  const mod = await import(url);
  if (typeof mod.register === 'function') {
    await mod.register(registerLlmProvider);
  } else if (mod.default && typeof mod.default === 'object' && typeof mod.default.name === 'string' && typeof mod.default.create === 'function') {
    registerLlmProvider(mod.default.name, mod.default.create);
  } else if (typeof mod.name === 'string' && typeof mod.createProvider === 'function') {
    registerLlmProvider(mod.name, mod.createProvider);
  } else if (typeof mod.name === 'string' && typeof mod.default === 'function') {
    registerLlmProvider(mod.name, mod.default);
  } else if (typeof mod.default === 'function' && expectedProvider && !BUILTIN_LLM_PROVIDERS.has(expectedProvider)) {
    registerLlmProvider(expectedProvider, mod.default);
  }
  loadedPlugins.add(resolved);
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

async function* sseData(body) {
  let pending = '';
  let eventLines = [];
  let eventLength = 0;
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      if (!line) {
        if (eventLines.length) yield eventLines.join('\n');
        eventLines = [];
        eventLength = 0;
      } else if (line.startsWith('data:')) {
        eventLength += line.length;
        if (eventLength > 128 * 1024) throw new ProviderError('limit');
        eventLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (pending.length > 128 * 1024) throw new ProviderError('limit');
  }
  const finalLine = pending.replace(/\r$/, '');
  if (eventLength + finalLine.length > 128 * 1024) throw new ProviderError('limit');
  if (finalLine.startsWith('data:')) eventLines.push(finalLine.slice(5).replace(/^ /, ''));
  if (eventLines.length) yield eventLines.join('\n');
}

export async function* consumeOpenAiSse(body, signal = null) {
  let finished = false;
  const onAbort = () => {
    void body?.cancel?.().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw signal.reason ?? new Error('Aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for await (const event of sseData(body)) {
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
      if (event.trim() === '[DONE]') return;
      const data = JSON.parse(event);
      if (data?.error) throw new ProviderError('upstream');
      const choice = data?.choices?.[0];
      if (typeof choice?.delta?.content === 'string') yield choice.delta.content;
      if (choice?.finish_reason === 'content_filter') throw new ProviderError('upstream');
      if (choice?.finish_reason) finished = true;
    }
    if (!finished) throw new ProviderError('protocol');
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    void body?.cancel?.().catch(() => {});
  }
}

async function* mockGenerate(_messages, signal) {
  const chunks = [
    'I heard you loud and clear. ',
    'Subtitles update in real time ',
    'while synthesized audio streams back. ',
    'Feel free to interrupt anytime.',
  ];
  for (const [index, chunk] of chunks.entries()) {
    await delay(index === 0 ? 100 : 110, undefined, { signal });
    yield chunk;
  }
}

async function* openaiChatStream(config, messages, signal) {
  const request = {
    stream: true,
    model: config.model,
    max_tokens: config.maxTokens,
    messages,
  };
  if (config.deepSeek) request.thinking = { type: 'disabled' };
  const response = await post(
    config.url,
    JSON.stringify(request),
    {
      ...authHeaders(config.key),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    signal,
  );
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'text/event-stream') {
    await response.body.cancel();
    throw new ProviderError('protocol');
  }
  yield* consumeOpenAiSse(response.body, signal);
}

async function* webhookTurnStream(config, messages, signal, options = {}) {
  const nonSystem = Array.isArray(messages)
    ? messages.filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
    : [];
  const last = nonSystem.at(-1);
  const text = typeof options.text === 'string' && options.text.trim()
    ? options.text.trim()
    : (last?.role === 'user' ? String(last.content ?? '').trim() : '');
  const historyMessages = last?.role === 'user' ? nonSystem.slice(0, -1) : nonSystem;

  const request = {
    session_id: options.sessionId || config.sessionId,
    ...(options.conversation ? { conversation: options.conversation } : {}),
    ...(options.turnId ? { turn_id: options.turnId } : {}),
    ...(options.speaker ? { speaker: options.speaker } : {}),
    text,
    messages: historyMessages,
    max_tokens: config.maxTokens,
  };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...(config.token ? { Authorization: `Bearer ${config.token}`, 'x-voice-hook-token': config.token } : {}),
  };
  const response = await post(config.url, JSON.stringify(request), headers, signal);
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'text/event-stream') {
    await response.body.cancel();
    throw new ProviderError('protocol');
  }
  const voiceTurnId = response.headers.get('x-voice-turn-id')?.trim() || options.turnId || '';
  const memoryStatus = response.headers.get('x-voice-memory-status')?.trim() || 'skipped';
  const rawMemoryMs = Number(response.headers.get('x-voice-memory-ms'));
  const rawContextMs = Number(response.headers.get('x-voice-context-ms'));
  options.onMeta?.({
    turnId: voiceTurnId,
    memoryStatus,
    ...(Number.isFinite(rawMemoryMs) ? { memoryMs: Math.round(rawMemoryMs) } : {}),
    ...(Number.isFinite(rawContextMs) ? { contextMs: Math.round(rawContextMs) } : {}),
  });
  yield* consumeOpenAiSse(response.body, signal);
}

export async function commitVoiceTurnWebhook(hookConfig, payload) {
  if (!hookConfig?.commitUrl) return { ok: true, skipped: true };
  const maxRetries = Math.max(
    0,
    Math.min(5, Number.isFinite(Number(hookConfig.commitMaxRetries)) ? Math.round(Number(hookConfig.commitMaxRetries)) : 2),
  );
  const baseDelayMs = Math.max(
    10,
    Number.isFinite(Number(hookConfig.commitRetryBaseMs)) ? Math.round(Number(hookConfig.commitRetryBaseMs)) : 200,
  );
  const timeoutMs = Math.max(
    100,
    Number.isFinite(Number(hookConfig.commitTimeoutMs)) ? Math.round(Number(hookConfig.commitTimeoutMs)) : 2000,
  );
  const body = JSON.stringify({
    session_id: payload.session_id || hookConfig.sessionId,
    ...(payload.conversation ? { conversation: payload.conversation } : {}),
    turn_id: payload.turn_id,
    user_text: payload.user_text,
    played_text: payload.played_text,
    interrupted: Boolean(payload.interrupted),
    ...(payload.reason ? { reason: payload.reason } : {}),
    ...(payload.speaker ? { speaker: payload.speaker } : {}),
    spoken_ratio: payload.spoken_ratio,
    ...(Number.isFinite(Number(payload.at)) ? { at: Math.round(Number(payload.at)) } : {}),
  });
  const headers = {
    'Content-Type': 'application/json',
    ...(hookConfig.token ? { Authorization: `Bearer ${hookConfig.token}`, 'x-voice-hook-token': hookConfig.token } : {}),
  };

  let lastStatus = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const response = await fetch(hookConfig.commitUrl, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (response.ok) {
        const data = await response.json().catch(() => null);
        const commitStatus = String(data?.status ?? '').trim().toLowerCase();
        if (data && typeof data === 'object' && data.ok === true && commitStatus === 'committed') {
          return { ok: true, status: response.status, commitStatus, filtered: data.filtered === true, attempts: attempt };
        }
        lastStatus = response.status;
        lastError = commitStatus === 'pending' ? 'commit_pending' : 'unconfirmed_commit_response';
        if (attempt > maxRetries) {
          console.warn('[voice-hook] commit not confirmed:', lastError, `(attempts=${attempt})`);
          return { ok: false, status: response.status, retryable: true, attempts: attempt, error: lastError };
        }
      } else {
        await response.body?.cancel().catch(() => {});
        lastStatus = response.status;
        lastError = `HTTP ${response.status}`;
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        if (!retryable || attempt > maxRetries) {
          console.warn('[voice-hook] commit HTTP', response.status, `(attempts=${attempt})`);
          return { ok: false, status: response.status, retryable, attempts: attempt, error: lastError };
        }
      }
    } catch (error) {
      lastStatus = 0;
      lastError = String(error?.message ?? error);
      if (attempt > maxRetries) {
        console.warn('[voice-hook] commit failed:', lastError, `(attempts=${attempt})`);
        return { ok: false, status: 0, retryable: true, attempts: attempt, error: lastError };
      }
    }
    const waitMs = baseDelayMs * 2 ** (attempt - 1);
    await new Promise((resolve) => {
      const t = setTimeout(resolve, waitMs);
      t.unref?.();
    });
  }
  return { ok: false, status: lastStatus, retryable: true, attempts: maxRetries + 1, error: lastError || 'commit_failed' };
}

export function createLlmProvider(config, withDeadline) {
  const commitHook = config.hook?.commitUrl
    ? (payload) => commitVoiceTurnWebhook(config.hook, payload)
    : undefined;

  if (customProviders.has(config.provider)) {
    const custom = customProviders.get(config.provider)(config, { withDeadline, commitVoiceTurnWebhook });
    if (!custom || typeof custom.generate !== 'function') {
      throw new Error(`Custom LLM provider "${config.provider}" must return an object with a generate() function`);
    }
    return {
      generate: custom.generate,
      commitTurn: custom.commitTurn ?? commitHook,
    };
  }

  if (config.mode === 'custom') {
    throw new Error(`Custom LLM provider "${config.provider}" is not registered`);
  }

  if (config.mode === 'mock' || config.provider === 'mock') {
    return {
      generate: (messages, signal) => mockGenerate(messages, signal),
      commitTurn: commitHook,
    };
  }

  if (config.provider === 'webhook') {
    return {
      generate: (messages, signal, options) =>
        withDeadline(config, signal, (limited) => webhookTurnStream(config, messages, limited, options)),
      commitTurn: commitHook,
    };
  }

  return {
    generate: (messages, signal) =>
      withDeadline(config, signal, (limited) => openaiChatStream(config, messages, limited)),
    commitTurn: commitHook,
  };
}
