import { existsSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProviderError } from './provider-error.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const BUILTIN_LLM_PROVIDERS = new Set(['generic', 'openai', 'webhook', 'mock']);
export const BUILTIN_STT_PROVIDERS = new Set(['generic', 'sensevoice-stdio', 'openai']);
export const BUILTIN_TTS_PROVIDERS = new Set(['generic', 'breeze', 'openai']);

const customLlmProviders = new Map();
const customTtsProviders = new Map();
const customSttProviders = new Map();
const registeredSessionHooks = new Set();
const loadedPlugins = new Set();

function normalizeKey(name, label) {
  const key = String(name ?? '').trim();
  if (!key) {
    throw new TypeError(`${label} requires a non-empty provider name`);
  }
  return key;
}

function assertNotBuiltinProvider(name, builtins, kind) {
  if (builtins.has(name)) {
    throw new TypeError(
      `Cannot register custom ${kind} provider "${name}": that name is reserved for a built-in provider`,
    );
  }
}

function logPluginHookError(label, error) {
  console.warn(`[voice-plugin] ${label}:`, error?.message || error);
}

/**
 * Register a custom pluggable LLM provider.
 * @param {string} name
 * @param {(config: object, helpers: object) => { generate: Function, commitTurn?: Function }} factory
 */
export function registerLlmProvider(name, factory) {
  const key = String(name ?? '').trim();
  if (!key || typeof factory !== 'function') {
    throw new TypeError('registerLlmProvider requires a provider name and factory function');
  }
  assertNotBuiltinProvider(key, BUILTIN_LLM_PROVIDERS, 'LLM');
  customLlmProviders.set(key, factory);
}

export function hasLlmProvider(name) {
  const key = String(name ?? '').trim();
  return Boolean(key && customLlmProviders.has(key));
}

export function getLlmProvider(name) {
  const key = String(name ?? '').trim();
  return key ? customLlmProviders.get(key) : undefined;
}

export function unregisterLlmProvider(name) {
  const key = String(name ?? '').trim();
  return customLlmProviders.delete(key);
}

export function listLlmProviders() {
  return [...customLlmProviders.keys()];
}

/**
 * Register a custom pluggable TTS provider.
 * @param {string} name
 * @param {(config: object, helpers: object) => Function | { stream?: Function, synthesize?: Function, capabilities?: object, close?: Function }} factory
 */
export function registerTtsProvider(name, factory) {
  const key = normalizeKey(name, 'registerTtsProvider');
  if (typeof factory !== 'function') {
    throw new TypeError('registerTtsProvider requires a factory function');
  }
  assertNotBuiltinProvider(key, BUILTIN_TTS_PROVIDERS, 'TTS');
  customTtsProviders.set(key, factory);
}

export function hasTtsProvider(name) {
  const key = String(name ?? '').trim();
  return Boolean(key && customTtsProviders.has(key));
}

export function getTtsProvider(name) {
  const key = String(name ?? '').trim();
  return key ? customTtsProviders.get(key) : undefined;
}

export function unregisterTtsProvider(name) {
  const key = String(name ?? '').trim();
  return customTtsProviders.delete(key);
}

export function listTtsProviders() {
  return [...customTtsProviders.keys()];
}

/**
 * Register a custom pluggable STT provider.
 * @param {string} name
 * @param {(config: object, helpers: object) => Function | { transcribe: Function, warmup?: Function, close?: Function }} factory
 */
export function registerSttProvider(name, factory) {
  const key = normalizeKey(name, 'registerSttProvider');
  if (typeof factory !== 'function') {
    throw new TypeError('registerSttProvider requires a factory function');
  }
  assertNotBuiltinProvider(key, BUILTIN_STT_PROVIDERS, 'STT');
  customSttProviders.set(key, factory);
}

export function hasSttProvider(name) {
  const key = String(name ?? '').trim();
  return Boolean(key && customSttProviders.has(key));
}

export function getSttProvider(name) {
  const key = String(name ?? '').trim();
  return key ? customSttProviders.get(key) : undefined;
}

export function unregisterSttProvider(name) {
  const key = String(name ?? '').trim();
  return customSttProviders.delete(key);
}

export function listSttProviders() {
  return [...customSttProviders.keys()];
}

/**
 * Register session lifecycle and capability hooks.
 * @param {{ onSessionOpen?: Function, onSessionClose?: Function, resolveCapabilities?: Function, formatTurnError?: Function }} hooks
 * @returns {() => boolean} unregister callback
 */
export function registerSessionHooks(hooks) {
  if (!hooks || typeof hooks !== 'object') {
    throw new TypeError('registerSessionHooks requires a hooks object');
  }
  registeredSessionHooks.add(hooks);
  return () => registeredSessionHooks.delete(hooks);
}

export function unregisterSessionHooks(hooks) {
  return registeredSessionHooks.delete(hooks);
}

export function clearSessionHooks() {
  registeredSessionHooks.clear();
}

export function listSessionHooks() {
  return [...registeredSessionHooks];
}

export function composeSessionHooks(...extraHooks) {
  const entries = [
    ...registeredSessionHooks,
    ...extraHooks.flat().filter((item) => item && typeof item === 'object'),
  ];
  if (entries.length === 0) return null;

  const openHandlers = entries.filter((h) => typeof h.onSessionOpen === 'function');
  const closeHandlers = entries.filter((h) => typeof h.onSessionClose === 'function');
  const capHandlers = entries.filter((h) => typeof h.resolveCapabilities === 'function');
  const errHandlers = entries.filter((h) => typeof h.formatTurnError === 'function');

  if (!openHandlers.length && !closeHandlers.length && !capHandlers.length && !errHandlers.length) {
    return null;
  }

  return {
    onSessionOpen: openHandlers.length
      ? async (ctx) => {
          const cleanups = [];
          try {
            for (const handler of openHandlers) {
              const res = await handler.onSessionOpen(ctx);
              if (typeof res === 'function') {
                cleanups.push(res);
              } else if (res && typeof res.close === 'function') {
                cleanups.push(() => res.close());
              }
            }
          } catch (error) {
            for (let i = cleanups.length - 1; i >= 0; i -= 1) {
              try { await cleanups[i](); } catch (cleanupError) {
                logPluginHookError('onSessionOpen rollback cleanup failed', cleanupError);
              }
            }
            throw error;
          }
          if (!cleanups.length) return null;
          return async () => {
            for (let i = cleanups.length - 1; i >= 0; i -= 1) {
              try { await cleanups[i](); } catch (cleanupError) {
                logPluginHookError('onSessionOpen cleanup failed', cleanupError);
              }
            }
          };
        }
      : null,
    onSessionClose: closeHandlers.length
      ? async (ctx) => {
          for (const handler of closeHandlers) {
            try { await handler.onSessionClose(ctx); } catch (error) {
              logPluginHookError('onSessionClose failed', error);
            }
          }
        }
      : null,
    resolveCapabilities: capHandlers.length
      ? (ctx) => {
          const extra = [];
          for (const handler of capHandlers) {
            try {
              const res = handler.resolveCapabilities(ctx);
              if (Array.isArray(res)) extra.push(...res);
            } catch (error) {
              logPluginHookError('resolveCapabilities failed', error);
            }
          }
          return extra;
        }
      : null,
    formatTurnError: errHandlers.length
      ? (ctx) => {
          for (const handler of errHandlers) {
            try {
              const hint = handler.formatTurnError(ctx);
              if (typeof hint === 'string' && hint.trim()) return hint.trim();
            } catch (error) {
              logPluginHookError('formatTurnError failed', error);
            }
          }
          return '';
        }
      : null,
  };
}

function createPluginApi() {
  // Callable as registerLlmProvider(name, factory) for 100% backward compatibility
  // with legacy VOICE_LLM_PLUGIN modules, while exposing the full v0.4 plugin API as properties.
  return Object.assign(
    (name, factory) => registerLlmProvider(name, factory),
    {
      registerLlmProvider,
      hasLlmProvider,
      unregisterLlmProvider,
      listLlmProviders,
      registerTtsProvider,
      hasTtsProvider,
      unregisterTtsProvider,
      listTtsProviders,
      registerSttProvider,
      hasSttProvider,
      unregisterSttProvider,
      listSttProviders,
      registerSessionHooks,
      unregisterSessionHooks,
      clearSessionHooks,
      listSessionHooks,
      ProviderError,
    },
  );
}

export async function loadVoicePlugin(pluginSpec, { expectedLlmProvider = '', baseDir = ROOT } = {}) {
  const raw = String(pluginSpec ?? '').trim();
  if (!raw) return;
  const resolved = resolve(baseDir, raw);
  const ext = extname(resolved).toLowerCase();
  if (!['.mjs', '.js'].includes(ext) || !existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`VOICE_PLUGIN must point to an existing .mjs or .js file: ${raw}`);
  }
  if (loadedPlugins.has(resolved)) return;
  const url = pathToFileURL(resolved).href;
  const mod = await import(url);
  const api = createPluginApi();
  if (typeof mod.register === 'function') {
    await mod.register(api, api);
  } else if (mod.default && typeof mod.default === 'object' && typeof mod.default.register === 'function') {
    await mod.default.register(api, api);
  } else if (mod.default && typeof mod.default === 'object' && typeof mod.default.name === 'string' && typeof mod.default.create === 'function') {
    registerLlmProvider(mod.default.name, mod.default.create);
  } else if (typeof mod.name === 'string' && typeof mod.createProvider === 'function') {
    registerLlmProvider(mod.name, mod.createProvider);
  } else if (typeof mod.name === 'string' && typeof mod.default === 'function') {
    registerLlmProvider(mod.name, mod.default);
  } else if (typeof mod.default === 'function' && expectedLlmProvider && !BUILTIN_LLM_PROVIDERS.has(expectedLlmProvider)) {
    registerLlmProvider(expectedLlmProvider, mod.default);
  }
  loadedPlugins.add(resolved);
}

export async function loadVoicePlugins(pluginSpecs = [], options = {}) {
  const list = Array.isArray(pluginSpecs)
    ? pluginSpecs
    : String(pluginSpecs ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  for (const spec of list) {
    const key = String(spec ?? '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    await loadVoicePlugin(spec, options);
  }
}

export async function loadLlmPlugin(pluginSpec, expectedProvider = '', baseDir = ROOT) {
  await loadVoicePlugin(pluginSpec, { expectedLlmProvider: expectedProvider, baseDir });
}
