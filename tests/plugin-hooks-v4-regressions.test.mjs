import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { ConfigError, readConfig, readProviderConfig } from '../gateway/config.mjs';
import * as providers from '../gateway/providers/index.mjs';
import { wavFromPcm } from '../gateway/providers/wav.mjs';
import { startServer } from '../gateway/server.mjs';
import { attachSession } from '../gateway/session.mjs';

function mockSocket() {
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    sent: [],
    closedWith: null,
    terminated: false,
  });
  socket.send = (payload) => {
    socket.sent.push(Buffer.isBuffer(payload) ? payload : JSON.parse(payload));
  };
  socket.close = (code, reason) => {
    socket.readyState = WebSocket.CLOSED;
    socket.closedWith = { code, reason };
    socket.emit('close');
  };
  socket.terminate = () => {
    socket.terminated = true;
    socket.readyState = WebSocket.CLOSED;
    socket.emit('close');
  };
  return socket;
}

function dummyAdapters(overrides = {}) {
  return {
    transcribe: async () => 'hello there',
    async *generate() { yield 'Hi.'; },
    async *synthesize() { yield Buffer.alloc(480); },
    ...overrides,
  };
}

function eventsOf(socket) {
  return socket.sent.filter((item) => !Buffer.isBuffer(item));
}

async function collectSynth(adapters, text = 'hello') {
  const chunks = [];
  for await (const chunk of adapters.synthesize(text, new AbortController().signal)) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function upgradeStatus(url) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Host: parsed.host,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitFor(predicate, attempts = 50, delayMs = 15) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true;
    await wait(delayMs);
  }
  return predicate();
}

test('P1: VOICE_LLM_PLUGIN loads once even when config.plugins and llm.plugin overlap', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-dup-plugin-'));
  const pluginPath = join(dir, 'dup-plugin.mjs');
  writeFileSync(pluginPath, `
    let registers = 0;
    export function register(api) {
      registers += 1;
      globalThis.__lvgDupRegisters = registers;
      api.registerLlmProvider('dup-llm-once', () => ({
        async *generate() { yield 'once.'; },
      }));
      api.registerSessionHooks({
        async onSessionOpen() {
          globalThis.__lvgDupOpens = (globalThis.__lvgDupOpens || 0) + 1;
        },
        onSessionClose() {
          globalThis.__lvgDupCloses = (globalThis.__lvgDupCloses || 0) + 1;
        },
      });
    }
  `, 'utf8');
  t.after(() => {
    providers.unregisterLlmProvider('dup-llm-once');
    providers.clearSessionHooks();
    delete globalThis.__lvgDupRegisters;
    delete globalThis.__lvgDupOpens;
    delete globalThis.__lvgDupCloses;
    rmSync(dir, { recursive: true, force: true });
  });

  const cfg = readConfig({
    PORT: '0',
    STT_MODE: 'mock',
    TTS_MODE: 'mock',
    LLM_PROVIDER: 'dup-llm-once',
    VOICE_PLUGIN: pluginPath,
    VOICE_LLM_PLUGIN: pluginPath,
  }, false);
  assert.deepEqual(cfg.plugins, [pluginPath]);
  assert.equal(cfg.llm.plugin, pluginPath);

  const srv = await startServer(cfg);
  t.after(() => srv.close());
  const ws = new WebSocket(`${srv.url.replace(/^http:/, 'ws:')}/voice`);
  const messages = [];
  ws.on('message', (data, binary) => {
    if (!binary) messages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  assert.equal(await waitFor(() => messages.some((m) => m.type === 'ready')), true);
  ws.close();
  assert.equal(await waitFor(() => globalThis.__lvgDupCloses === 1), true);
  assert.equal(globalThis.__lvgDupRegisters, 1);
  assert.equal(globalThis.__lvgDupOpens, 1);
  assert.equal(globalThis.__lvgDupCloses, 1);

  await providers.loadVoicePlugins([pluginPath, pluginPath]);
  assert.equal(globalThis.__lvgDupRegisters, 1);
});

test('P1: invalid onSessionOpen wsCode falls back to 1011 and releases the session slot', async (t) => {
  const cfg = {
    ...readConfig({ PORT: '0', VOICE_MAX_SESSIONS: '1' }, true),
    sessionHooks: {
      async onSessionOpen() {
        const err = new Error('backend unavailable');
        err.wsCode = 1006;
        throw err;
      },
    },
  };
  const srv = await startServer(cfg);
  t.after(() => srv.close());
  const wsBase = `${srv.url.replace(/^http:/, 'ws:')}/voice`;

  for (const code of [1006, 1005, 999, 1016]) {
    cfg.sessionHooks.onSessionOpen = async () => {
      const err = new Error(`bad close ${code}`);
      err.wsCode = code;
      throw err;
    };
    const ws = new WebSocket(wsBase);
    const ready = [];
    ws.on('message', (data, binary) => {
      if (!binary) ready.push(JSON.parse(data.toString()));
    });
    const closeCode = await new Promise((resolve, reject) => {
      ws.once('close', (got) => resolve(got));
      ws.once('error', reject);
    });
    assert.equal(closeCode, 1011);
    assert.equal(ready.some((m) => m.type === 'ready'), false);
    assert.equal(await waitFor(() => srv.getActiveSessionCount() === 0), true);
  }

  cfg.sessionHooks.onSessionOpen = async () => {};
  const wsOk = new WebSocket(wsBase);
  const okMessages = [];
  wsOk.on('message', (data, binary) => {
    if (!binary) okMessages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve, reject) => {
    wsOk.once('open', resolve);
    wsOk.once('error', reject);
  });
  assert.equal(await waitFor(() => okMessages.some((m) => m.type === 'ready')), true);
  wsOk.close();
});

test('P1: invalid wsCode still terminates a socket whose close() throws', async () => {
  const socket = mockSocket();
  socket.close = (code) => {
    if (code === 1006 || code === 1011) {
      throw new RangeError(`Invalid WebSocket frame: invalid status code ${code}`);
    }
    socket.readyState = WebSocket.CLOSED;
    socket.emit('close');
  };
  const cfg = {
    ...readConfig({ PORT: '0' }, true),
    sessionHooks: {
      async onSessionOpen() {
        const err = new Error('nope');
        err.wsCode = 1006;
        throw err;
      },
    },
  };
  attachSession(socket, cfg, dummyAdapters());
  assert.equal(await waitFor(() => socket.terminated || socket.readyState !== WebSocket.OPEN), true);
  assert.equal(socket.terminated, true);
  assert.notEqual(socket.readyState, WebSocket.OPEN);
});

test('P1: resolveCapabilities cannot re-enable features the server did not offer', async () => {
  const socket = mockSocket();
  const cfg = {
    ...readConfig({ PORT: '0' }, true),
    features: [],
    sessionHooks: {
      resolveCapabilities() { return ['recover']; },
    },
  };
  attachSession(socket, cfg, dummyAdapters());
  socket.emit('message', Buffer.from(JSON.stringify({
    type: 'capabilities', version: 3, features: ['recover'],
  })), false);
  assert.equal(await waitFor(() => eventsOf(socket).some((e) => e.type === 'capabilities:active')), true);
  const active = eventsOf(socket).find((e) => e.type === 'capabilities:active');
  assert.deepEqual(active.features, []);
  socket.emit('close');

  const offeredSocket = mockSocket();
  const offeredCfg = {
    ...readConfig({ PORT: '0', VOICE_RECOVERABLE_BARGE_IN: '1' }, true),
    sessionHooks: {
      resolveCapabilities({ requested, offered }) {
        assert.deepEqual(offered, ['recover']);
        return requested.includes('recover') ? ['recover'] : [];
      },
    },
  };
  attachSession(offeredSocket, offeredCfg, dummyAdapters());
  offeredSocket.emit('message', Buffer.from(JSON.stringify({
    type: 'capabilities', version: 3, features: ['recover'],
  })), false);
  assert.equal(await waitFor(() => eventsOf(offeredSocket).some((e) => e.type === 'capabilities:active')), true);
  assert.deepEqual(eventsOf(offeredSocket).find((e) => e.type === 'capabilities:active').features, ['recover']);
  offeredSocket.emit('close');
});

test('P2: disconnect during onSessionOpen runs cleanup before onSessionClose', async () => {
  const lifecycle = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const socket = mockSocket();
  const cfg = {
    ...readConfig({ PORT: '0' }, true),
    sessionHooks: {
      async onSessionOpen() {
        lifecycle.push('open-start');
        await gate;
        lifecycle.push('open-end');
        return () => { lifecycle.push('cleanup'); };
      },
      onSessionClose() { lifecycle.push('close'); },
    },
  };
  attachSession(socket, cfg, dummyAdapters());
  assert.equal(await waitFor(() => lifecycle.includes('open-start')), true);
  socket.emit('close');
  await wait(20);
  assert.deepEqual(lifecycle, ['open-start']);
  release();
  assert.equal(await waitFor(() => lifecycle.includes('close')), true);
  assert.deepEqual(lifecycle, ['open-start', 'open-end', 'cleanup', 'close']);
});

test('P2: hung onSessionOpen times out, closes with 1011, and releases the session slot', async (t) => {
  const cfg = {
    ...readConfig({ PORT: '0', VOICE_MAX_SESSIONS: '1' }, true),
    sessionOpenTimeoutMs: 80,
    sessionHooks: {
      async onSessionOpen() {
        await new Promise(() => {});
      },
    },
  };
  const srv = await startServer(cfg);
  t.after(() => srv.close());
  const ws = new WebSocket(`${srv.url.replace(/^http:/, 'ws:')}/voice`);
  const closeCode = await new Promise((resolve, reject) => {
    ws.once('close', (code) => resolve(code));
    ws.once('error', reject);
  });
  assert.equal(closeCode, 1011);
  assert.equal(await waitFor(() => srv.getActiveSessionCount() === 0), true);

  const cfgOk = readConfig({ PORT: '0', VOICE_MAX_SESSIONS: '1' }, true);
  assert.equal(cfgOk.sessionOpenTimeoutMs, 10000);
  assert.throws(
    () => readConfig({ VOICE_SESSION_OPEN_TIMEOUT_MS: '50' }, true),
    ConfigError,
  );
});

test('P2: pre-open buffer overflow logs once and does not silently accept unbounded frames', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const socket = mockSocket();
  const cfg = {
    ...readConfig({ PORT: '0' }, true),
    sessionHooks: {
      async onSessionOpen() { await gate; },
    },
  };
  try {
    attachSession(socket, cfg, dummyAdapters());
    for (let i = 0; i < 140; i += 1) {
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'history:clear' })), false);
    }
    assert.equal(warnings.some((line) => /pre-open message buffer exceeded 128/.test(line)), true);
    const overflowLogs = warnings.filter((line) => /pre-open message buffer exceeded 128/.test(line));
    assert.equal(overflowLogs.length, 1);
    release();
    assert.equal(await waitFor(() => eventsOf(socket).some((e) => e.type === 'ready')), true);
    const historyEvents = eventsOf(socket).filter((e) => e.type === 'history' && e.cleared);
    assert.equal(historyEvents.length, 128);
  } finally {
    console.warn = originalWarn;
    socket.emit('close');
  }
});

test('P2: custom STT/TTS providers honor STT_TIMEOUT_MS / TTS_TIMEOUT_MS and abort their signal', async (t) => {
  let sttAborted = false;
  let ttsAborted = false;
  providers.registerSttProvider('slow-custom-stt', () => ({
    async transcribe(_pcm, signal) {
      try {
        await wait(400, undefined, { signal });
      } catch (error) {
        sttAborted = Boolean(signal?.aborted);
        throw error;
      }
      return 'late transcript';
    },
  }));
  providers.registerTtsProvider('slow-custom-tts', () => ({
    async *synthesize(_text, signal) {
      try {
        await wait(400, undefined, { signal });
      } catch (error) {
        ttsAborted = Boolean(signal?.aborted);
        throw error;
      }
      yield Buffer.alloc(480);
    },
  }));
  t.after(() => {
    providers.unregisterSttProvider('slow-custom-stt');
    providers.unregisterTtsProvider('slow-custom-tts');
  });

  const cfg = readConfig({
    PORT: '0',
    STT_PROVIDER: 'slow-custom-stt',
    STT_TIMEOUT_MS: '100',
    LLM_MODE: 'mock',
    TTS_PROVIDER: 'slow-custom-tts',
    TTS_TIMEOUT_MS: '100',
  }, false);
  const adapters = providers.makeAdapters(cfg);
  t.after(() => adapters.close());

  const sttStarted = Date.now();
  await assert.rejects(
    () => adapters.transcribe(Buffer.alloc(320), new AbortController().signal),
    (error) => error?.kind === 'timeout',
  );
  assert.ok(Date.now() - sttStarted < 350);
  assert.equal(await waitFor(() => sttAborted), true);

  const ttsStarted = Date.now();
  await assert.rejects(
    async () => {
      for await (const _chunk of adapters.synthesize('hello', new AbortController().signal)) {
        /* drain */
      }
    },
    (error) => error?.kind === 'timeout',
  );
  assert.ok(Date.now() - ttsStarted < 350);
  assert.equal(await waitFor(() => ttsAborted), true);
});

test('P2: custom TTS synthesize functions and stream providers both normalize WAV to PCM', async (t) => {
  const pcm = Buffer.alloc(480);
  for (let i = 0; i < 240; i += 1) pcm.writeInt16LE(1200, i * 2);
  const wav = wavFromPcm(pcm, 24000);

  providers.registerTtsProvider('wav-fn-tts', () => async function* synthesize() {
    yield wav;
  });
  providers.registerTtsProvider('wav-obj-tts', () => ({
    async *synthesize() { yield wav; },
  }));
  providers.registerTtsProvider('wav-stream-tts', () => ({
    async *stream() { yield wav; },
  }));
  t.after(() => {
    providers.unregisterTtsProvider('wav-fn-tts');
    providers.unregisterTtsProvider('wav-obj-tts');
    providers.unregisterTtsProvider('wav-stream-tts');
  });

  for (const provider of ['wav-fn-tts', 'wav-obj-tts', 'wav-stream-tts']) {
    const cfg = readConfig({
      PORT: '0',
      STT_MODE: 'mock',
      LLM_MODE: 'mock',
      TTS_PROVIDER: provider,
    }, false);
    const adapters = providers.makeAdapters(cfg);
    const out = await collectSynth(adapters);
    await adapters.close();
    assert.equal(out.subarray(0, 4).toString('ascii') === 'RIFF', false);
    assert.equal(out.length, pcm.length);
    assert.equal(out.readInt16LE(0), 1200);
  }
});

test('P2: plugins cannot override built-in provider names and invalid TTS capabilities are ignored', async (t) => {
  assert.throws(() => providers.registerLlmProvider('openai', () => ({})), TypeError);
  assert.throws(() => providers.registerSttProvider('sensevoice-stdio', () => ({})), TypeError);
  assert.throws(() => providers.registerTtsProvider('breeze', () => ({})), TypeError);
  assert.equal(providers.hasTtsProvider('breeze'), false);

  providers.registerTtsProvider('bad-caps-tts', () => ({
    capabilities: {
      utteranceFade: 'yes',
      interSentencePauseMs: -5,
      firstMinLetters: 1,
      allowTextFallback: 'yes',
    },
    async *synthesize() { yield Buffer.alloc(480); },
  }));
  t.after(() => providers.unregisterTtsProvider('bad-caps-tts'));
  const cfg = readConfig({
    PORT: '0',
    STT_MODE: 'mock',
    LLM_MODE: 'mock',
    TTS_PROVIDER: 'bad-caps-tts',
  }, false);
  const adapters = providers.makeAdapters(cfg);
  t.after(() => adapters.close());
  assert.equal(adapters.ttsCapabilities.utteranceFade, false);
  assert.equal(adapters.ttsCapabilities.interSentencePauseMs, 0);
  assert.equal(adapters.ttsCapabilities.firstMinLetters, null);
  assert.equal(adapters.ttsCapabilities.allowTextFallback, false);
});

test('P2: query conversation IDs that fail VOICE_CONVERSATION_PATTERN are rejected with 403', async (t) => {
  const cfg = readConfig({
    PORT: '0',
    VOICE_DEFAULT_CONVERSATION: 'desktop:main',
    VOICE_CONVERSATION_PATTERN: '^(?:desktop|private):[A-Za-z0-9._-]+$',
  }, true);
  const srv = await startServer(cfg);
  t.after(() => srv.close());

  assert.equal(await upgradeStatus(`${srv.url}/voice?conversation=evil:hack`), 403);
  assert.equal(await upgradeStatus(`${srv.url}/voice?conversation=desktop:ok`), 101);

  const ws = new WebSocket(`${srv.url.replace(/^http:/, 'ws:')}/voice?conversation=desktop:ok`);
  const messages = [];
  ws.on('message', (data, binary) => {
    if (!binary) messages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  assert.equal(await waitFor(() => messages.some((m) => m.type === 'ready')), true);
  assert.equal(messages.find((m) => m.type === 'ready').conversation, 'desktop:ok');
  ws.close();

  const fallback = new WebSocket(`${srv.url.replace(/^http:/, 'ws:')}/voice`);
  const fallbackMessages = [];
  fallback.on('message', (data, binary) => {
    if (!binary) fallbackMessages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve, reject) => {
    fallback.once('open', resolve);
    fallback.once('error', reject);
  });
  assert.equal(await waitFor(() => fallbackMessages.some((m) => m.type === 'ready')), true);
  assert.equal(fallbackMessages.find((m) => m.type === 'ready').conversation, 'desktop:main');
  fallback.close();
});

test('P2: plugin hooks receive a frozen config view and hook errors are logged', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  const liveConfig = {
    ...readConfig({ PORT: '0' }, true),
    sessionHooks: {
      async onSessionOpen(ctx) {
        assert.equal(Object.isFrozen(ctx.config), true);
        assert.throws(() => {
          ctx.config.port = 1;
        }, TypeError);
        return () => { throw new Error('cleanup boom'); };
      },
      onSessionClose() { throw new Error('close boom'); },
      resolveCapabilities() { throw new Error('caps boom'); },
      formatTurnError() { throw new Error('hint boom'); },
    },
  };
  const socket = mockSocket();
  try {
    attachSession(socket, liveConfig, dummyAdapters({
      async *generate() { throw Object.assign(new Error('LLM'), { stage: 'LLM', status: 500 }); },
    }));
    assert.equal(await waitFor(() => eventsOf(socket).some((e) => e.type === 'ready')), true);
    assert.equal(liveConfig.port, 0);
    socket.emit('message', Buffer.from(JSON.stringify({
      type: 'capabilities', version: 3, features: ['recover'],
    })), false);
    assert.equal(await waitFor(() => warnings.some((line) => /resolveCapabilities failed/.test(line))), true);

    let seq = 0;
    const micPacket = (n, amplitude) => {
      const pkt = Buffer.alloc(648);
      pkt[0] = 0;
      pkt[1] = 1;
      pkt.writeUInt32LE(n, 2);
      pkt.writeUInt16LE(1, 6);
      const frame = Buffer.alloc(640);
      if (amplitude !== 0) {
        for (let i = 0; i < 320; i += 1) frame.writeInt16LE(amplitude, i * 2);
      }
      frame.copy(pkt, 8);
      return pkt;
    };
    for (let i = 0; i < 16; i += 1) socket.emit('message', micPacket(++seq, 6000), true);
    for (let i = 0; i < 25; i += 1) socket.emit('message', micPacket(++seq, 0), true);
    assert.equal(await waitFor(() => warnings.some((line) => /formatTurnError failed/.test(line))), true);

    socket.emit('close');
    assert.equal(await waitFor(() => warnings.some((line) => /cleanup failed/.test(line))), true);
    assert.equal(await waitFor(() => warnings.some((line) => /onSessionClose failed/.test(line))), true);
  } finally {
    console.warn = originalWarn;
  }
});

test('P2: reserved auth headers, critical STT_MODEL_ENV names, and remaining TTS backchannel cues', async (t) => {
  for (const header of ['Content-Type', 'Authorization', 'Host', 'Content-Length']) {
    assert.throws(() => readConfig({ VOICE_HOOK_AUTH_HEADER: header }, true), ConfigError);
  }
  assert.equal(readConfig({ VOICE_HOOK_AUTH_HEADER: 'X-Custom-Auth' }, true).llm.hook.authHeader, 'X-Custom-Auth');

  assert.throws(
    () => readProviderConfig('stt', {
      STT_PROVIDER: 'sensevoice-stdio',
      STT_PYTHON: process.execPath,
      STT_SCRIPT: process.execPath,
      STT_MODEL_ENV: 'PATH',
    }, false),
    ConfigError,
  );
  assert.equal(
    readProviderConfig('stt', {
      STT_PROVIDER: 'sensevoice-stdio',
      STT_PYTHON: process.execPath,
      STT_SCRIPT: process.execPath,
      STT_MODEL_ENV: 'CUSTOM_ASR_MODEL',
    }, false).modelEnv,
    'CUSTOM_ASR_MODEL',
  );

  const synthCalls = [];
  const socket = mockSocket();
  const cfg = {
    ...readConfig({ PORT: '0', VOICE_BACKCHANNEL: '1' }, true),
    features: ['backchannel'],
    backchannel: { source: 'tts', cues: ['嗯。', '嗯？'] },
  };
  attachSession(socket, cfg, dummyAdapters({
    async *synthesize(text) {
      synthCalls.push(text);
      if (text === '嗯。') throw new Error('first cue failed');
      yield Buffer.alloc(960);
    },
  }));
  socket.emit('message', Buffer.from(JSON.stringify({
    type: 'capabilities', version: 3, features: ['backchannel'],
  })), false);
  assert.equal(await waitFor(() => synthCalls.length >= 2), true);
  assert.deepEqual(synthCalls.slice(0, 2), ['嗯。', '嗯？']);
  assert.equal(socket.sent.some((item) => Buffer.isBuffer(item) && item.readUInt32LE(0) === 0), true);
  socket.emit('close');
});
