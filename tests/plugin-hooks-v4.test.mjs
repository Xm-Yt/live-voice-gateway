import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { ConfigError, readConfig, readProviderConfig } from '../gateway/config.mjs';
import { ConversationHistory } from '../gateway/history.mjs';
import { signVoiceWsTicket } from '../gateway/manager.mjs';
import { ProviderError } from '../gateway/provider-error.mjs';
import * as providers from '../gateway/providers/index.mjs';
import { SenseVoiceStt } from '../gateway/providers/sensevoice-stdio.mjs';
import { wavFromPcm } from '../gateway/providers/wav.mjs';
import { startServer, TICKET_SUBPROTOCOL_PREFIX } from '../gateway/server.mjs';
import { attachSession } from '../gateway/session.mjs';

function makeSpeechPcm(ms = 400, amplitude = 7000, rate = 16000) {
  const samples = Math.floor((rate * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 240 * i) / rate));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function micPacket(seq, amplitude, active = false) {
  const pkt = Buffer.alloc(648);
  pkt[0] = active ? 1 : 0;
  pkt[1] = 1;
  pkt.writeUInt32LE(seq, 2);
  pkt.writeUInt16LE(1, 6);
  const frame = Buffer.alloc(640);
  if (amplitude !== 0) {
    for (let i = 0; i < 320; i += 1) {
      frame.writeInt16LE(amplitude, i * 2);
    }
  }
  frame.copy(pkt, 8);
  return pkt;
}

test('v0.4 plugin API: registerTtsProvider & registerSttProvider work with VOICE_PLUGIN and backward-compatible register()', async (t) => {
  assert.equal(typeof providers.registerTtsProvider, 'function');
  assert.equal(typeof providers.registerSttProvider, 'function');
  assert.equal(typeof providers.loadVoicePlugin, 'function');

  const dir = mkdtempSync(join(tmpdir(), 'lvg-plugin-v4-'));
  t.after(() => {
    providers.unregisterTtsProvider?.('custom-clone');
    providers.unregisterSttProvider?.('custom-asr');
    providers.unregisterLlmProvider?.('legacy-llm');
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) Unified plugin registering both STT and TTS providers (with capabilities)
  const unifiedPluginPath = join(dir, 'unified-plugin.mjs');
  writeFileSync(
    unifiedPluginPath,
    [
      'export function register(api) {',
      '  api.registerSttProvider("custom-asr", () => ({',
      '    async transcribe(pcm) { return pcm.length > 0 ? "custom transcript" : ""; },',
      '  }));',
      '  api.registerTtsProvider("custom-clone", () => ({',
      '    capabilities: { utteranceFade: true, interSentencePauseMs: 60, firstMinLetters: 8, allowTextFallback: true },',
      '    async *stream(_cfg, text, _signal, metadata) {',
      '      metadata.format = "pcm";',
      '      metadata.sampleRate = 24000;',
      '      metadata.channels = 1;',
      '      const buf = Buffer.alloc(4800);',
      '      for (let i = 0; i < 2400; i += 1) buf.writeInt16LE(text.length * 100, i * 2);',
      '      yield buf;',
      '    },',
      '  }));',
      '}',
    ].join('\n'),
    'utf8',
  );

  // 2) Legacy plugin calling register(registerLlmProvider) as a function
  const legacyPluginPath = join(dir, 'legacy-llm-plugin.mjs');
  writeFileSync(
    legacyPluginPath,
    [
      'export function register(registerLlm) {',
      '  registerLlm("legacy-llm", () => ({',
      '    async *generate() { yield "First sentence here. Second sentence here."; },',
      '  }));',
      '}',
    ].join('\n'),
    'utf8',
  );

  const cfg = readConfig({
    PORT: '0',
    VOICE_PLUGIN: `${unifiedPluginPath},${legacyPluginPath}`,
    STT_PROVIDER: 'custom-asr',
    LLM_PROVIDER: 'legacy-llm',
    TTS_PROVIDER: 'custom-clone',
  }, false);

  await providers.loadVoicePlugins(cfg.plugins);
  assert.equal(providers.hasSttProvider('custom-asr'), true);
  assert.equal(providers.hasTtsProvider('custom-clone'), true);
  assert.equal(providers.hasLlmProvider('legacy-llm'), true);

  const adapters = providers.makeAdapters(cfg);
  t.after(() => adapters.close());
  assert.equal(adapters.ttsCapabilities?.utteranceFade, true);
  assert.equal(adapters.ttsCapabilities?.interSentencePauseMs, 60);
  assert.equal(adapters.ttsCapabilities?.allowTextFallback, true);

  const text = await adapters.transcribe(makeSpeechPcm(200), new AbortController().signal);
  assert.equal(text, 'custom transcript');

  // Verify session applies utteranceFade + interSentencePauseMs for custom TTS capability
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const binaryPackets = [];
  const events = [];
  socket.send = (payload) => {
    if (Buffer.isBuffer(payload)) binaryPackets.push(payload);
    else events.push(JSON.parse(payload));
  };
  attachSession(socket, cfg, adapters);
  let seq = 0;
  for (let i = 0; i < 16; i += 1) socket.emit('message', micPacket(++seq, 6000), true);
  for (let i = 0; i < 25; i += 1) socket.emit('message', micPacket(++seq, 0), true);
  for (let i = 0; i < 50 && !events.some((e) => e.type === 'audio:end'); i += 1) await wait(15);

  assert.ok(events.some((e) => e.type === 'audio:end'));
  assert.ok(binaryPackets.length >= 2);
  // First PCM sample of faded utterance should start at 0 (gain = 0 / UTTERANCE_FADE_SAMPLES)
  assert.equal(binaryPackets[0].readInt16LE(4), 0);
  socket.emit('close');
});

test('v0.4 TTS capabilities: custom TTS with allowTextFallback degrades to tts:fallback on ProviderError', async (t) => {
  providers.registerTtsProvider('flaky-clone', () => ({
    capabilities: { allowTextFallback: true },
    async *synthesize() {
      throw new ProviderError('busy', 409);
    },
  }));
  t.after(() => providers.unregisterTtsProvider('flaky-clone'));

  const cfg = readConfig({
    PORT: '0',
    STT_MODE: 'mock',
    LLM_MODE: 'mock',
    TTS_PROVIDER: 'flaky-clone',
  }, false);
  const adapters = providers.makeAdapters(cfg);
  t.after(() => adapters.close());

  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const events = [];
  socket.send = (payload) => {
    if (!Buffer.isBuffer(payload)) events.push(JSON.parse(payload));
  };
  attachSession(socket, cfg, adapters);
  let seq = 0;
  for (let i = 0; i < 16; i += 1) socket.emit('message', micPacket(++seq, 6000), true);
  for (let i = 0; i < 25; i += 1) socket.emit('message', micPacket(++seq, 0), true);
  for (let i = 0; i < 60 && !events.some((e) => e.type === 'audio:end'); i += 1) await wait(20);

  assert.ok(events.some((e) => e.type === 'tts:fallback' && e.httpStatus === 409));
  assert.ok(events.some((e) => e.type === 'audio:end'));
  socket.emit('close');
});

test('v0.4 session hooks: onSessionOpen/onSessionClose lifecycle, rejection, trial capability hook, and error hint hook', async (t) => {
  const lifecycle = [];
  let rejectNext = false;

  const cfg = {
    ...readConfig({
      PORT: '0',
      VOICE_WS_SECRET: 'secret-for-ticket-1',
      VOICE_DEFAULT_CONVERSATION: 'desktop:main',
      VOICE_RECOVERABLE_BARGE_IN: '1',
    }, true),
    sessionHooks: {
      async onSessionOpen(ctx) {
        if (rejectNext) throw new Error('backend session unavailable');
        lifecycle.push({ event: 'open', conversation: ctx.conversation, ticketVerified: ctx.handshake.ticketVerified });
        return () => {
          lifecycle.push({ event: 'cleanup', conversation: ctx.conversation });
        };
      },
      onSessionClose(ctx) {
        lifecycle.push({ event: 'close', conversation: ctx.conversation });
      },
      resolveCapabilities({ trialFeatures, handshake }) {
        if (handshake.ticketVerified && Array.isArray(trialFeatures)) {
          return trialFeatures.filter((f) => f === 'recover' || f === 'early');
        }
        return [];
      },
      formatTurnError({ stage, status }) {
        if (stage === 'LLM' && status === 401) return 'Custom auth hint for 401';
        return '';
      },
    },
  };

  const srv = await startServer(cfg);
  t.after(() => srv.close());
  const wsBase = srv.url.replace(/^http:/, 'ws:');

  // 1) Accepted ticketed connection gets default conversation 'desktop:main' + trial capability unlock
  const ticket1 = signVoiceWsTicket('secret-for-ticket-1', { conversation: 'desktop:main' });
  const ws1 = new WebSocket(`${wsBase}/voice`, `${TICKET_SUBPROTOCOL_PREFIX}${ticket1}`);
  const ws1Messages = [];
  ws1.on('message', (data, binary) => {
    if (!binary) ws1Messages.push(JSON.parse(data.toString()));
  });
  await new Promise((resolve, reject) => {
    ws1.once('open', resolve);
    ws1.once('error', reject);
  });
  for (let i = 0; i < 40 && !ws1Messages.some((m) => m.type === 'ready'); i += 1) await wait(15);
  const readyMsg = ws1Messages.find((m) => m.type === 'ready');
  assert.equal(readyMsg.conversation, 'desktop:main');

  ws1.send(JSON.stringify({ type: 'capabilities', version: 3, features: ['recover', 'early'], trial: ['recover'] }));
  for (let i = 0; i < 40 && !ws1Messages.some((m) => m.type === 'capabilities:active'); i += 1) await wait(15);
  const activeCap = ws1Messages.find((m) => m.type === 'capabilities:active');
  assert.deepEqual(activeCap.features, ['recover']);

  ws1.close();
  for (let i = 0; i < 40 && !lifecycle.some((e) => e.event === 'close'); i += 1) await wait(15);
  assert.deepEqual(
    lifecycle.map((e) => e.event),
    ['open', 'cleanup', 'close'],
  );
  assert.equal(lifecycle[0].ticketVerified, true);

  // 2) Rejected onSessionOpen closes WebSocket with 1011 before emitting ready
  rejectNext = true;
  const ticket2 = signVoiceWsTicket('secret-for-ticket-1', { conversation: 'desktop:main' });
  const ws2 = new WebSocket(`${wsBase}/voice`, `${TICKET_SUBPROTOCOL_PREFIX}${ticket2}`);
  const ws2Ready = [];
  ws2.on('message', (data, binary) => {
    if (!binary) ws2Ready.push(JSON.parse(data.toString()));
  });
  const closeCode = await new Promise((resolve) => {
    ws2.once('close', (code) => resolve(code));
  });
  assert.equal(closeCode, 1011);
  assert.equal(ws2Ready.some((m) => m.type === 'ready'), false);

  // 3) formatTurnError overrides hint on matching LLM 401 failure
  rejectNext = false;
  const errSocket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const errEvents = [];
  errSocket.send = (payload) => {
    if (!Buffer.isBuffer(payload)) errEvents.push(JSON.parse(payload));
  };
  attachSession(errSocket, cfg, {
    transcribe: async () => 'hello there',
    // eslint-disable-next-line require-yield
    async *generate() {
      throw new ProviderError('http', 401);
    },
    async *synthesize() {
      yield Buffer.alloc(480);
    },
  });
  let seq = 0;
  for (let i = 0; i < 16; i += 1) errSocket.emit('message', micPacket(++seq, 6000), true);
  for (let i = 0; i < 25; i += 1) errSocket.emit('message', micPacket(++seq, 0), true);
  for (let i = 0; i < 40 && !errEvents.some((e) => e.type === 'turn:error'); i += 1) await wait(15);
  const turnErr = errEvents.find((e) => e.type === 'turn:error');
  assert.equal(turnErr?.hint, 'Custom auth hint for 401');
  errSocket.emit('close');
});

test('v0.4 SenseVoice stdio sends both wav_path and path fields and supports STT_MODEL_ENV', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-sv-compat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let capturedEnv = null;
  let capturedRequest = null;

  const sttCfg = readProviderConfig('stt', {
    STT_PROVIDER: 'sensevoice-stdio',
    STT_PYTHON: process.execPath,
    STT_SCRIPT: process.execPath,
    STT_MODEL_DIR: 'models/asr-small',
    STT_MODEL_ENV: 'CUSTOM_ASR_MODEL',
  }, false);
  assert.equal(sttCfg.modelEnv, 'CUSTOM_ASR_MODEL');

  const stt = new SenseVoiceStt(sttCfg, wavFromPcm, {
    tempRoot: dir,
    launch(_cmd, _args, opts) {
      capturedEnv = opts.env;
      const child = new EventEmitter();
      child.pid = 77123;
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        child.exitCode = 0;
        queueMicrotask(() => child.emit('close', 0, null));
      };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ event: 'ready' }) + '\n'));
      child.stdin.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.exit) {
            child.exitCode = 0;
            child.emit('close', 0, null);
            return;
          }
          capturedRequest = req;
          child.stdout.write(JSON.stringify({ id: req.id, text: 'dual field ok' }) + '\n');
        }
      });
      return child;
    },
  });
  t.after(() => stt.close());

  const out = await stt.transcribe(makeSpeechPcm(200), new AbortController().signal);
  assert.equal(out, 'dual field ok');
  assert.equal(typeof capturedRequest?.wav_path, 'string');
  assert.equal(capturedRequest?.path, capturedRequest?.wav_path);
  assert.equal(capturedEnv?.ASR_MODEL_DIR, 'models/asr-small');
  assert.equal(capturedEnv?.CUSTOM_ASR_MODEL, 'models/asr-small');

  assert.throws(
    () => readProviderConfig('stt', {
      STT_PROVIDER: 'sensevoice-stdio',
      STT_PYTHON: process.execPath,
      STT_SCRIPT: process.execPath,
      STT_MODEL_ENV: 'BAD-ENV-NAME',
    }, false),
    ConfigError,
  );
});

test('v0.4 webhook custom auth header, conversation pattern, backchannel TTS source, and SPEAKER_HISTORY_PREFIX=0', async (t) => {
  // 1) SPEAKER_HISTORY_PREFIX=0 omits "[Speaker: ...]" from LLM messages while keeping speaker metadata
  const histNoPrefix = new ConversationHistory('Sys', 6, { speakerPrefix: false });
  const spk = { matched: true, speakerId: 'owner', speakerName: 'Alice', role: 'owner', isOwner: true };
  const msgsNoPrefix = histNoPrefix.messages('Hello there', spk);
  assert.equal(msgsNoPrefix.at(-1).content, 'Hello there');

  const histWithPrefix = new ConversationHistory('Sys', 6);
  assert.equal(histWithPrefix.messages('Hello there', spk).at(-1).content, '[Speaker: Alice] Hello there');

  // 2) VOICE_CONVERSATION_PATTERN validation
  const strictCfg = readConfig({
    PORT: '0',
    VOICE_DEFAULT_CONVERSATION: 'desktop:main',
    VOICE_CONVERSATION_PATTERN: '^(?:desktop|private|group):[A-Za-z0-9._-]{1,64}$',
    SPEAKER_HISTORY_PREFIX: '0',
  }, true);
  assert.equal(strictCfg.defaultConversation, 'desktop:main');
  assert.equal(strictCfg.speaker.historyPrefix, false);
  assert.throws(
    () => readConfig({
      VOICE_DEFAULT_CONVERSATION: 'default:main',
      VOICE_CONVERSATION_PATTERN: '^(?:desktop|private|group):[A-Za-z0-9._-]{1,64}$',
    }, true),
    ConfigError,
  );

  // 3) VOICE_HOOK_AUTH_HEADER sends custom token header on both /voice/turn and /voice/commit
  const receivedHeaders = { turn: null, commit: null };
  const receivedTurnBodies = [];
  const hookServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (req.url === '/voice/turn') {
      receivedHeaders.turn = req.headers;
      receivedTurnBodies.push(body);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Voice-Turn-Id': body.turn_id || 'turn_custom_1',
        'X-Voice-Memory-Status': 'hit',
      });
      res.write('data: {"choices":[{"delta":{"content":"Hi back."},{"finish_reason":null}}]}\n\n'.replace(',{"finish_reason":null}', ''));
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (req.url === '/voice/commit') {
      receivedHeaders.commit = req.headers;
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'committed', filtered: false }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => hookServer.close(resolve)));
  const hookPort = hookServer.address().port;

  const hookCfg = readConfig({
    PORT: '0',
    STT_MODE: 'mock',
    LLM_PROVIDER: 'webhook',
    TTS_MODE: 'mock',
    VOICE_HOOK_BASE_URL: `http://127.0.0.1:${hookPort}`,
    VOICE_HOOK_TOKEN: 'hook-secret-1',
    VOICE_HOOK_AUTH_HEADER: 'X-Custom-Auth',
    VOICE_DEFAULT_CONVERSATION: 'desktop:room1',
    VOICE_BACKCHANNEL: '1',
    VOICE_BACKCHANNEL_SOURCE: 'tts',
    VOICE_BACKCHANNEL_CUES: '嗯。,嗯？',
    SPEAKER_HISTORY_PREFIX: '0',
  }, false);

  assert.throws(
    () => readConfig({ VOICE_HOOK_AUTH_HEADER: 'Bad Header\r\nInjected' }, true),
    ConfigError,
  );

  const synthCalls = [];
  const baseAdapters = providers.makeAdapters(hookCfg);
  t.after(() => baseAdapters.close());
  const customAdapters = {
    ...baseAdapters,
    identifySpeaker: async () => spk,
    async *synthesize(text) {
      synthCalls.push(text);
      const pcm = Buffer.alloc(960);
      for (let i = 0; i < 480; i += 1) pcm.writeInt16LE(2500, i * 2);
      yield pcm;
    },
  };

  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const binaryPackets = [];
  const events = [];
  socket.send = (payload) => {
    if (Buffer.isBuffer(payload)) binaryPackets.push(payload);
    else events.push(JSON.parse(payload));
  };
  attachSession(socket, hookCfg, customAdapters);

  // Negotiate backchannel -> should synthesize configured cues via adapters.synthesize (turn 0 packets)
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'capabilities', version: 3, features: ['backchannel'] })), false);
  for (let i = 0; i < 40 && synthCalls.length < 2; i += 1) await wait(15);
  assert.deepEqual(synthCalls.slice(0, 2), ['嗯。', '嗯？']);
  assert.ok(binaryPackets.some((pkt) => pkt.readUInt32LE(0) === 0));

  // Run two turns to confirm history messages do NOT carry "[Speaker: Alice] " when SPEAKER_HISTORY_PREFIX=0
  let seq = 0;
  for (let turnIdx = 1; turnIdx <= 2; turnIdx += 1) {
    for (let i = 0; i < 16; i += 1) socket.emit('message', micPacket(++seq, 6000), true);
    for (let i = 0; i < 25; i += 1) socket.emit('message', micPacket(++seq, 0), true);
    for (let i = 0; i < 60 && events.filter((e) => e.type === 'audio:end').length < turnIdx; i += 1) await wait(20);
    const readyTurn = events.filter((e) => e.type === 'audio:end').at(-1)?.turn;
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'playback:done', turn: readyTurn, samples: 480 })), false);
    for (let i = 0; i < 40 && events.filter((e) => e.type === 'commit:status').length < turnIdx; i += 1) await wait(15);
  }

  assert.equal(receivedHeaders.turn?.['x-custom-auth'], 'hook-secret-1');
  assert.equal(receivedHeaders.commit?.['x-custom-auth'], 'hook-secret-1');
  assert.equal(receivedTurnBodies[0]?.conversation, 'desktop:room1');
  assert.equal(receivedTurnBodies[0]?.speaker?.speakerName, 'Alice');
  assert.equal(receivedTurnBodies[1]?.messages?.[0]?.content, 'Hello, this is a live voice gateway test.');
  socket.emit('close');
});
