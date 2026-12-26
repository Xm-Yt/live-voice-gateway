import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import vm from 'node:vm';
import WebSocket from 'ws';
import { ConfigError, readConfig, readProviderConfig } from '../gateway/config.mjs';
import {
  ConversationHistory,
  heardSpokenParts,
  INCOMPLETE_MARK,
  INTERRUPTION_MARK,
  TTS_FALLBACK_MARK,
} from '../gateway/history.mjs';
import * as breezeMod from '../gateway/providers/breeze.mjs';
import {
  loadLlmPlugin,
  makeAdapters,
  ProviderError,
  registerLlmProvider,
  unregisterLlmProvider,
  wavFromPcm,
} from '../gateway/providers/index.mjs';
import { SenseVoiceStt } from '../gateway/providers/sensevoice-stdio.mjs';
import { startServer, verifyVoiceWsTicket } from '../gateway/server.mjs';
import { attachSession } from '../gateway/session.mjs';

function makeTicket(payload, secret) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function makeMicPacket({ frame, seq = 1, loud = false, active = false }) {
  const buf = Buffer.alloc(648);
  buf[0] = active ? 1 : 0;
  buf[1] = 1;
  buf.writeUInt32LE(frame, 2);
  buf.writeUInt16LE(seq, 6);
  if (loud) {
    for (let k = 8; k < buf.length; k += 2) {
      buf.writeInt16LE(Math.round(6000 * Math.sin(k / 12)), k);
    }
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Phase 1: CSP / app.js, LLM_PROVIDER vs LLM_MODE precedence, preview:start
// ---------------------------------------------------------------------------

test('Phase 1.1: index.html has no inline script, /app.js is served under strict script-src self CSP', async (t) => {
  const html = readFileSync(new URL('../web-client/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.match(html, /<script\s+src="\.\/app\.js"><\/script>/i);

  const server = await startServer(readConfig({ PORT: '0' }, true));
  t.after(() => server.close());

  const rootRes = await fetch(`${server.url}/`);
  assert.equal(rootRes.status, 200);
  const csp = rootRes.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/i);

  const appRes = await fetch(`${server.url}/app.js`);
  assert.equal(appRes.status, 200);
  assert.match(appRes.headers.get('content-type') || '', /text\/javascript/i);
  const appJs = await appRes.text();
  assert.match(appJs, /createVoiceCallEngine/);
});

test('Phase 1.2: LLM_PROVIDER overrides LLM_MODE, generic delegates to LLM_MODE, .env.example matches', () => {
  // Explicit LLM_PROVIDER=webhook overrides LLM_MODE=mock
  const webhookCfg = readProviderConfig('llm', { LLM_MODE: 'mock', LLM_PROVIDER: 'webhook' }, false);
  assert.equal(webhookCfg.provider, 'webhook');
  assert.equal(webhookCfg.mode, 'webhook');

  // Explicit LLM_PROVIDER=openai overrides LLM_MODE=mock
  const openaiCfg = readProviderConfig('llm', {
    LLM_MODE: 'mock',
    LLM_PROVIDER: 'openai',
    LLM_API_KEY: 'test-key-123',
  }, false);
  assert.equal(openaiCfg.provider, 'openai');
  assert.equal(openaiCfg.mode, 'openai');

  // Explicit LLM_PROVIDER=mock overrides LLM_MODE=openai
  const mockOverride = readProviderConfig('llm', { LLM_MODE: 'openai', LLM_PROVIDER: 'mock' }, false);
  assert.equal(mockOverride.provider, 'mock');
  assert.equal(mockOverride.mode, 'mock');

  // LLM_PROVIDER=generic delegates to LLM_MODE
  const genericMock = readProviderConfig('llm', { LLM_PROVIDER: 'generic', LLM_MODE: 'mock' }, false);
  assert.equal(genericMock.mode, 'mock');
  const genericOpenai = readProviderConfig('llm', {
    LLM_PROVIDER: 'generic',
    LLM_MODE: 'openai',
    LLM_API_KEY: 'test-key-456',
  }, false);
  assert.equal(genericOpenai.mode, 'openai');

  // .env.example parses cleanly into mock mode without contradictory LLM_PROVIDER=openai + LLM_MODE=mock
  const envText = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const parsedEnv = {};
  for (const line of envText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) parsedEnv[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  const exampleCfg = readConfig(parsedEnv, false);
  assert.equal(exampleCfg.llm.mode, 'mock');
  assert.equal(exampleCfg.stt.mode, 'mock');
  assert.equal(exampleCfg.tts.mode, 'mock');
});

test('Phase 1.3: preview:start is isolated and resets in finally so v3 capabilities and mic audio still work', async () => {
  const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
  const events = [];
  const packets = [];
  socket.send = (val) => {
    if (Buffer.isBuffer(val)) packets.push(val);
    else events.push(JSON.parse(val));
  };

  let failPreviewOnce = true;
  const config = { ...readConfig({ PORT: '0' }, true), features: ['recover'] };
  attachSession(socket, config, {
    transcribe: async () => 'Hello after preview',
    async *generate() { yield 'Reply after preview.'; },
    async *synthesize() {
      if (failPreviewOnce) {
        failPreviewOnce = false;
        throw new ProviderError('network');
      }
      yield Buffer.alloc(480);
    },
    close: async () => {},
  });

  // First preview fails -> must emit turn:error and still reset cleanly
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'preview:start' })), false);
  await wait(20);
  assert.ok(events.some((e) => e.type === 'preview:begin'));
  assert.ok(events.some((e) => e.type === 'turn:error' && e.stage === 'TTS'));

  // Second preview succeeds -> emits audio:end and resets cleanly
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'preview:start' })), false);
  await wait(20);
  assert.equal(events.filter((e) => e.type === 'preview:begin').length, 2);
  assert.ok(events.some((e) => e.type === 'audio:end'));
  assert.ok(packets.length > 0);

  // v3 capability negotiation MUST still succeed after preview:start!
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'capabilities', version: 3, features: ['recover'] })), false);
  const activeCap = events.find((e) => e.type === 'capabilities:active');
  assert.deepEqual(activeCap, { type: 'capabilities:active', features: ['recover'] });

  // Mic audio MUST still be processed after preview:start!
  let frame = 0;
  for (let i = 0; i < 16; i += 1) socket.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: true }), true);
  for (let i = 0; i < 22; i += 1) socket.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: false }), true);
  await wait(30);
  assert.ok(events.some((e) => e.type === 'transcript' && e.text === 'Hello after preview'));
  socket.emit('close');
});

test('Phase 1.3 / P2 #4: speaking during active preview:start cancels preview synthesis and captures user turn', async () => {
  const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
  const events = [];
  socket.send = (val) => {
    if (!Buffer.isBuffer(val)) events.push(JSON.parse(val));
  };

  let previewAborted = false;
  let synthCalls = 0;
  const config = readConfig({ PORT: '0' }, true);
  attachSession(socket, config, {
    transcribe: async () => 'Interrupt preview now',
    async *generate() { yield 'Real reply.'; },
    async *synthesize(_text, signal) {
      synthCalls += 1;
      if (synthCalls === 1) {
        signal.addEventListener('abort', () => { previewAborted = true; }, { once: true });
        yield Buffer.alloc(480);
        await wait(500, undefined, { signal });
        yield Buffer.alloc(480);
        return;
      }
      yield Buffer.alloc(480);
    },
    close: async () => {},
  });

  // Start slow preview
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'preview:start' })), false);
  await wait(15);
  const previewBegin = events.find((e) => e.type === 'preview:begin');
  assert.ok(previewBegin);

  // User speaks while preview is still synthesizing -> preview must abort & emit turn:cancel
  let frame = 0;
  for (let i = 0; i < 16; i += 1) {
    socket.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: true, active: true }), true);
  }
  for (let i = 0; i < 22; i += 1) {
    socket.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: false, active: false }), true);
  }
  await wait(40);

  assert.equal(previewAborted, true);
  assert.ok(events.some((e) => e.type === 'turn:cancel' && e.turn === previewBegin.turn));
  assert.ok(events.some((e) => e.type === 'vad:start'));
  assert.ok(events.some((e) => e.type === 'transcript' && e.text === 'Interrupt preview now'));
  assert.equal(events.some((e) => e.type === 'turn:error'), false);
  socket.emit('close');
});

// ---------------------------------------------------------------------------
// Phase 2: Reverse proxy, fail-closed remote bind, ticket subprotocol, max sessions
// ---------------------------------------------------------------------------

test('Phase 2.1 & 2.2: VOICE_ALLOWED_HOSTS, VOICE_PUBLIC_ORIGIN, and fail-closed non-loopback binding', async (t) => {
  // Non-loopback without secret fails closed
  assert.throws(() => readConfig({ HOST: '0.0.0.0' }, true), ConfigError);
  assert.throws(() => readConfig({ HOST: '::' }, false), ConfigError);

  // Allowed with VOICE_WS_SECRET or VOICE_ALLOW_INSECURE_REMOTE=1
  const withSecret = readConfig({ HOST: '0.0.0.0', VOICE_WS_SECRET: 's3cr3t' }, true);
  assert.equal(withSecret.host, '0.0.0.0');
  const withOverride = readConfig({ HOST: '0.0.0.0', VOICE_ALLOW_INSECURE_REMOTE: '1' }, true);
  assert.equal(withOverride.allowInsecureRemote, true);

  // Reverse proxy Host & Origin checks
  const cfg = readConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    VOICE_ALLOWED_HOSTS: 'proxy.example.test',
    VOICE_PUBLIC_ORIGIN: 'https://voice.example.test',
  }, true);
  const server = await startServer(cfg);
  t.after(() => server.close());

  const port = new URL(server.url).port;
  const httpReq = (hostHeader) => new Promise((resolve, reject) => {
    const req = createServer; // unused
    void req;
    import('node:http').then(({ request }) => {
      const r = request({ hostname: '127.0.0.1', port, path: '/health', headers: { Host: hostHeader } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      r.on('error', reject);
      r.end();
    });
  });

  assert.equal(await httpReq('proxy.example.test'), 200);
  assert.equal(await httpReq('voice.example.test'), 200);
  assert.equal(await httpReq('evil.example.test'), 403);

  // WS upgrade with allowed proxy Host + public Origin (including mixed-case Origin) succeeds
  const ws = new WebSocket(`ws://127.0.0.1:${port}/voice`, {
    headers: { Host: 'voice.example.test', Origin: 'https://voice.example.test' },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.close();

  const wsUpperOrigin = new WebSocket(`ws://127.0.0.1:${port}/voice`, {
    headers: { Host: 'proxy.example.test', Origin: 'HTTPS://VOICE.EXAMPLE.TEST' },
  });
  await new Promise((resolve, reject) => {
    wsUpperOrigin.once('open', resolve);
    wsUpperOrigin.once('error', reject);
  });
  wsUpperOrigin.close();

  // WS upgrade with disallowed Origin is rejected with 403
  const status = await new Promise((resolve) => {
    const bad = new WebSocket(`ws://127.0.0.1:${port}/voice`, {
      headers: { Host: 'voice.example.test', Origin: 'https://evil.example.test' },
    });
    bad.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    bad.once('error', () => {});
  });
  assert.equal(status, 403);
});

test('Phase 2.3 & 2.4: conversation validated before nonce consumed, lvgticket subprotocol + query fallback, VOICE_MAX_SESSIONS 503', async (t) => {
  const secret = 'phase2-secret';
  const now = 1_700_000_000_000;
  const usedNonces = new Map();

  // Bad conversation MUST NOT consume nonce
  const badConvTicket = makeTicket({ exp: now + 60_000, nonce: 'shared-nonce', conversation: 'bad/conv spaces!' }, secret);
  assert.deepEqual(verifyVoiceWsTicket(badConvTicket, secret, { usedNonces, nowMs: now }), {
    ok: false,
    reason: 'invalid_conversation',
  });
  assert.equal(usedNonces.has('shared-nonce'), false);

  // Same nonce with valid conversation still succeeds once
  const goodTicket = makeTicket({ exp: now + 60_000, nonce: 'shared-nonce', conversation: 'room:1' }, secret);
  assert.equal(verifyVoiceWsTicket(goodTicket, secret, { usedNonces, nowMs: now }).ok, true);
  assert.equal(usedNonces.has('shared-nonce'), true);

  // Server test: subprotocol lvgticket.<ticket>, query fallback, and maxSessions = 2 -> 3rd gets 503
  const cfg = readConfig({ PORT: '0', VOICE_WS_SECRET: secret, VOICE_MAX_SESSIONS: '2' }, true);
  const server = await startServer(cfg);
  t.after(() => server.close());
  const wsBase = server.url.replace(/^http/, 'ws');

  const t1 = makeTicket({ exp: Date.now() + 60_000, nonce: 'n1', conversation: 'room:sub' }, secret);
  const ws1 = new WebSocket(`${wsBase}/voice`, [`lvgticket.${t1}`]);
  const ready1 = await new Promise((resolve, reject) => {
    ws1.once('error', reject);
    ws1.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'ready') resolve(m);
    });
  });
  assert.equal(ws1.protocol, `lvgticket.${t1}`);
  assert.equal(ready1.conversation, 'room:sub');

  const t2 = makeTicket({ exp: Date.now() + 60_000, nonce: 'n2', conversation: 'room:query' }, secret);
  const ws2 = new WebSocket(`${wsBase}/voice?ticket=${encodeURIComponent(t2)}`);
  const ready2 = await new Promise((resolve, reject) => {
    ws2.once('error', reject);
    ws2.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'ready') resolve(m);
    });
  });
  assert.equal(ready2.conversation, 'room:query');

  // 3rd connection exceeds VOICE_MAX_SESSIONS=2 -> 503 Service Unavailable
  const t3 = makeTicket({ exp: Date.now() + 60_000, nonce: 'n3', conversation: 'room:overflow' }, secret);
  const overflowStatus = await new Promise((resolve) => {
    const ws3 = new WebSocket(`${wsBase}/voice`, [`lvgticket.${t3}`]);
    ws3.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws3.once('error', () => {});
  });
  assert.equal(overflowStatus, 503);

  ws1.close();
  ws2.close();
  await wait(30);

  // Because 503 happened before nonce consumption, t3 is still valid once a slot frees up!
  const ws3Retry = new WebSocket(`${wsBase}/voice`, [`lvgticket.${t3}`]);
  await new Promise((resolve, reject) => {
    ws3Retry.once('open', resolve);
    ws3Retry.once('error', reject);
  });
  ws3Retry.close();
});

// ---------------------------------------------------------------------------
// Phase 3: Muted zero frames, congestion silent drop, uplink:gap, 44.1kHz worklet, history
// ---------------------------------------------------------------------------

test('Phase 3.1 & 3.3: worklet sends continuous all-zero frames when muted and supports 44.1 kHz resampling', () => {
  function makeWorklet(rate) {
    let Processor;
    const events = [];
    const context = {
      sampleRate: rate,
      currentFrame: 0,
      AudioWorkletProcessor: class { port = { postMessage: (e) => events.push(e) }; },
      registerProcessor: (_, p) => { Processor = p; },
    };
    vm.runInNewContext(readFileSync(new URL('../web-client/voice-call-worklet.js', import.meta.url), 'utf8'), context);
    const p = new Processor();
    const send = (data) => p.port.onmessage({ data });
    send({ type: 'configure', vad: { startDb: -42, silenceMs: 200, bargeMs: 200 } });
    return { p, send, events, context };
  }

  // 48 kHz muted zero-frame continuity
  {
    const { p, send, events, context } = makeWorklet(48000);
    assert.equal(p.fast48k, true);
    const loud = Float32Array.from({ length: 960 }, (_, i) => 0.25 * Math.sin(i * 0.08));
    for (let i = 0; i < 8; i += 1) {
      p.process([[loud]], [[new Float32Array(960)]]);
      context.currentFrame += 960;
    }
    send({ type: 'mute', muted: true });
    // Even if mic input still carries noise while muted, processor must output all-zero frames & end VAD cleanly
    for (let i = 0; i < 15; i += 1) {
      p.process([[loud]], [[new Float32Array(960)]]);
      context.currentFrame += 960;
    }
    const micEvents = events.filter((e) => e.type === 'mic');
    assert.equal(micEvents.length, 23);
    // Sequence numbers are strictly continuous 1..23
    assert.deepEqual(micEvents.map((e) => e.frame), Array.from({ length: 23 }, (_, i) => i + 1));
    // All muted packets have all-zero PCM payload
    const mutedFrames = micEvents.slice(8);
    assert.ok(mutedFrames.every((e) => e.muted === true && e.silent === true));
    for (const e of mutedFrames) {
      const pcm = new Int16Array(e.packet, 8);
      assert.ok(pcm.every((s) => s === 0));
    }
    // VAD ended cleanly because of continuous silence frames
    assert.ok(mutedFrames.some((e) => e.event?.type === 'end' && e.event.accepted === true));
  }

  // 44.1 kHz dynamic capture + playback resampling
  {
    const { p, send, events, context } = makeWorklet(44100);
    assert.equal(p.fast48k, false);
    assert.equal(p.audioRate, 44100);
    // Feed 1.0 second (44100 samples) in 128-sample render quanta (~345 quanta)
    const quantum = new Float32Array(128);
    let idx = 0;
    while (idx < 44100) {
      const len = Math.min(128, 44100 - idx);
      const inp = new Float32Array(len);
      for (let i = 0; i < len; i += 1) inp[i] = 0.2 * Math.sin((2 * Math.PI * 440 * (idx + i)) / 44100);
      p.process([[inp]], [[quantum.subarray(0, len)]]);
      idx += len;
      context.currentFrame += len;
    }
    const micEvents = events.filter((e) => e.type === 'mic');
    // 1.0s at 16 kHz / 20 ms = 50 frames (allow +-1 rounding)
    assert.ok(micEvents.length >= 49 && micEvents.length <= 51, `Expected ~50 frames at 44.1kHz, got ${micEvents.length}`);

    // Playback: feed 0.5s of 24 kHz audio (12000 samples) and verify 44.1 kHz upsampling drains cleanly
    send({ type: 'play', turn: 1 });
    const audioBuf = new ArrayBuffer(4 + 12000 * 2);
    const samples = new Int16Array(audioBuf, 4);
    for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(12000 * Math.sin((2 * Math.PI * 300 * i) / 24000));
    send({ type: 'audio', turn: 1, buffer: audioBuf });
    send({ type: 'end', turn: 1 });

    let renderedOutSamples = 0;
    let nonZeroOut = 0;
    for (let q = 0; q < 300 && !events.some((e) => e.type === 'drained'); q += 1) {
      const out = new Float32Array(128);
      p.play(out);
      renderedOutSamples += out.length;
      for (const v of out) if (Math.abs(v) > 1e-4) nonZeroOut += 1;
      context.currentFrame += 128;
    }
    const drained = events.find((e) => e.type === 'drained');
    assert.ok(drained, '44.1 kHz playback should drain');
    assert.equal(drained.samples, 12000);
    assert.ok(nonZeroOut > 10000);
    // 0.5s @ 44.1 kHz is ~22050 output samples
    assert.ok(renderedOutSamples >= 21500 && renderedOutSamples <= 23000, `Expected ~22050 out samples, got ${renderedOutSamples}`);
  }
});

test('Phase 3.2: uplink congestion prefers dropping silent frames and server emits uplink:gap on sequence jump', async () => {
  // Client congestion shedding
  let ws;
  let sink;
  const binarySent = [];
  class MockWs extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    constructor() { super(); ws = this; }
    addEventListener(...args) { this.on(...args); }
    send(data) { if (typeof data !== 'string') binarySent.push(data); }
    close() {}
  }
  const context = { URL, setTimeout, clearTimeout, AbortController, console };
  vm.runInNewContext(readFileSync(new URL('../web-client/voice-call.js', import.meta.url), 'utf8'), context);
  const engine = context.LiveVoiceCall.createVoiceCallEngine({
    WebSocketImpl: MockWs,
    getGatewayUrl: () => 'ws://127.0.0.1:18765/voice',
    uplinkHighWaterBytes: 1000,
    startAudio: async ({ onWorkletMessage }) => { sink = onWorkletMessage; return { setMuted() {} }; },
  });
  await engine.start();
  ws.emit('message', { data: JSON.stringify({ type: 'ready' }) });

  // Under moderate congestion (1000 < buffered <= 2000), silent frames drop while voiced frames pass
  ws.bufferedAmount = 1500;
  sink({ type: 'mic', frame: 1, silent: true, packet: new ArrayBuffer(648) });
  sink({ type: 'mic', frame: 2, silent: false, packet: new ArrayBuffer(648) });
  assert.equal(binarySent.length, 1);
  assert.deepEqual({ ...engine.getStats() }, { droppedUplinkFrames: 1, droppedSilentUplinkFrames: 1 });

  // Muted zero frames ARE forwarded when uncongested
  ws.bufferedAmount = 0;
  engine.setMuted(true);
  sink({ type: 'mic', frame: 3, muted: true, silent: true, packet: new ArrayBuffer(648) });
  assert.equal(binarySent.length, 2);
  engine.stop();

  // Server uplink:gap detection
  const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
  const events = [];
  socket.send = (val) => { if (!Buffer.isBuffer(val)) events.push(JSON.parse(val)); };
  attachSession(socket, readConfig({ PORT: '0' }, true), {
    transcribe: async () => '',
    async *generate() {},
    async *synthesize() {},
    close: async () => {},
  });
  socket.emit('message', makeMicPacket({ frame: 1 }), true);
  socket.emit('message', makeMicPacket({ frame: 5 }), true);
  const gap = events.find((e) => e.type === 'uplink:gap');
  assert.deepEqual(gap, { type: 'uplink:gap', expected: 2, received: 5, missed: 3 });
  socket.emit('close');
});

test('Phase 3.4: history distinguishes real interruption from timeout/degraded/tts_fallback and unifies part.complete filtering', () => {
  const turn = {
    id: 1,
    user: 'Question',
    assistant: 'A. B. C.',
    playedSamples: 5000,
    spoken: [
      { text: 'A.', endSample: 1000, complete: true },
      { text: 'B.', endSample: 2000, complete: false },
      { text: 'C.', endSample: 3000, complete: true },
    ],
  };
  // Unified helper stops at the first incomplete part (B)
  assert.deepEqual(heardSpokenParts(turn).map((p) => p.text), ['A.']);

  const history = new ConversationHistory('sys', 6);
  history.record(turn, true, 'interrupted');
  history.record({ ...turn, id: 2 }, false, 'timeout');
  history.record({ ...turn, id: 3 }, false, 'degraded');
  history.record({ ...turn, id: 4 }, false, 'tts_fallback');

  assert.equal(history.entries[0].interrupted, true);
  assert.equal(history.entries[0].reason, 'interrupted');
  assert.equal(history.entries[0].assistant, `A.\n${INTERRUPTION_MARK}`);

  assert.equal(history.entries[1].interrupted, false);
  assert.equal(history.entries[1].reason, 'timeout');
  assert.equal(history.entries[1].assistant, `A.\n${INCOMPLETE_MARK}`);

  assert.equal(history.entries[2].interrupted, false);
  assert.equal(history.entries[2].reason, 'degraded');
  assert.equal(history.entries[2].assistant, `A.\n${INCOMPLETE_MARK}`);

  assert.equal(history.entries[3].interrupted, false);
  assert.equal(history.entries[3].reason, 'tts_fallback');
  assert.equal(history.entries[3].assistant, `A. B. C.\n${TTS_FALLBACK_MARK}`);
});

// ---------------------------------------------------------------------------
// Phase 4: Memory hook reason & session_id isolation, custom LLM / plugin,
//          SenseVoice hardening, Breeze total timeout, version & bench
// ---------------------------------------------------------------------------

test('Phase 4.1: emits tts_fallback reason, documents error, and isolates session_id per conversation/connection', async () => {
  const hookDoc = readFileSync(new URL('../docs/voice-memory-hook.md', import.meta.url), 'utf8');
  assert.match(hookDoc, /`tts_fallback`/);
  assert.match(hookDoc, /`error`/);

  // Two connections with same configured VOICE_HOOK_SESSION_ID get distinct isolated session_ids
  const makeSock = () => {
    const s = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
    s.events = [];
    s.send = (val) => { if (!Buffer.isBuffer(val)) s.events.push(JSON.parse(val)); };
    return s;
  };
  const cfg = {
    ...readConfig({ PORT: '0', VOICE_HOOK_SESSION_ID: 'shared-prefix' }, true),
    tts: { mode: 'http', provider: 'breeze', prefetch: 1 },
  };
  const commits = [];
  const llmMessageBatches = [];
  const s1 = makeSock();
  const s2 = makeSock();
  let sttTurn = 0;
  const adapters = {
    transcribe: async () => (++sttTurn === 1 ? 'Trigger fallback' : 'Follow up question'),
    async *generate(messages) {
      llmMessageBatches.push(messages);
      yield sttTurn === 1 ? 'Subtitle only reply.' : 'Second reply.';
    },
    async *synthesize() { throw new ProviderError('unreachable'); },
    commitTurn: async (p) => { commits.push(p); return { ok: true, commitStatus: 'committed' }; },
    close: async () => {},
  };
  attachSession(s1, cfg, adapters, { conversation: 'room:a' });
  attachSession(s2, cfg, adapters, { conversation: 'room:a' });

  const id1 = s1.events.find((e) => e.type === 'ready')?.sessionId;
  const id2 = s2.events.find((e) => e.type === 'ready')?.sessionId;
  assert.ok(id1 && id2 && id1 !== id2, `Expected distinct session IDs, got ${id1} and ${id2}`);

  // Run a turn that triggers Breeze TTS fallback -> commit reason MUST be 'tts_fallback'
  let frame = 0;
  for (let i = 0; i < 16; i += 1) s1.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: true }), true);
  for (let i = 0; i < 22; i += 1) s1.emit('message', makeMicPacket({ frame: ++frame, seq: 1, loud: false }), true);
  await wait(30);
  s1.emit('message', JSON.stringify({ type: 'playback:done', turn: 1, samples: 0 }), false);
  await wait(10);

  assert.ok(s1.events.some((e) => e.type === 'tts:fallback'));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].reason, 'tts_fallback');
  assert.equal(commits[0].session_id, id1);

  // Pure tts_fallback MUST preserve displayed text in history and next turn's LLM context (P1 #2)
  const historyEvents = s1.events.filter((e) => e.type === 'history');
  const latestHistory = historyEvents.at(-1);
  assert.equal(latestHistory.entries.length, 1);
  assert.equal(latestHistory.entries[0].reason, 'tts_fallback');
  assert.equal(latestHistory.entries[0].interrupted, false);
  assert.equal(latestHistory.entries[0].assistant, `Subtitle only reply.\n${TTS_FALLBACK_MARK}`);

  for (let i = 0; i < 16; i += 1) s1.emit('message', makeMicPacket({ frame: ++frame, seq: 2, loud: true }), true);
  for (let i = 0; i < 22; i += 1) s1.emit('message', makeMicPacket({ frame: ++frame, seq: 2, loud: false }), true);
  await wait(30);
  assert.equal(llmMessageBatches.length, 2);
  assert.equal(
    llmMessageBatches[1].find((m) => m.role === 'assistant')?.content,
    `Subtitle only reply.\n${TTS_FALLBACK_MARK}`,
  );

  s1.emit('close');
  s2.emit('close');
});

test('Phase 4.2: supports registered custom LLM provider and VOICE_LLM_PLUGIN', async (t) => {
  registerLlmProvider('custom-inline-test', () => ({
    async *generate() { yield 'from custom registered llm'; },
  }));
  t.after(() => unregisterLlmProvider('custom-inline-test'));

  const cfg1 = readConfig({ LLM_PROVIDER: 'custom-inline-test', STT_MODE: 'mock', TTS_MODE: 'mock' }, false);
  assert.equal(cfg1.llm.mode, 'custom');
  assert.equal(cfg1.llm.provider, 'custom-inline-test');
  const adapters1 = makeAdapters(cfg1);
  let out1 = '';
  for await (const delta of adapters1.generate([], new AbortController().signal)) out1 += delta;
  assert.equal(out1, 'from custom registered llm');
  await adapters1.close();

  // Dynamic VOICE_LLM_PLUGIN loading via startServer
  const tmpDir = mkdtempSync(join(tmpdir(), 'lvg-plugin-'));
  t.after(() => {
    unregisterLlmProvider('plugin-llm-test');
    rmSync(tmpDir, { recursive: true, force: true });
  });
  const pluginFile = join(tmpDir, 'my-llm-plugin.mjs');
  writeFileSync(pluginFile, `
    export const name = 'plugin-llm-test';
    export function createProvider() {
      return {
        async *generate() { yield 'hello from plugin'; },
      };
    }
  `, 'utf8');

  const cfg2 = readConfig({
    PORT: '0',
    STT_MODE: 'mock',
    TTS_MODE: 'mock',
    LLM_PROVIDER: 'plugin-llm-test',
    VOICE_LLM_PLUGIN: pluginFile,
  }, false);
  assert.equal(cfg2.llm.provider, 'plugin-llm-test');
  await loadLlmPlugin(cfg2.llm.plugin, cfg2.llm.provider);
  const adapters2 = makeAdapters(cfg2);
  let out2 = '';
  for await (const delta of adapters2.generate([], new AbortController().signal)) out2 += delta;
  assert.equal(out2, 'hello from plugin');
  await adapters2.close();
});

test('Phase 4.3: SenseVoice buffers stderr in bounded ring, kills/respawns on timeout, cleans temp WAV after exit, enforces SENSEVOICE_MAX_QUEUE', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'lvg-sv-test-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  let spawnCount = 0;
  let behavior = 'ok';
  const wavExistedAtExit = [];

  function fakeLaunch() {
    spawnCount += 1;
    const mySpawn = spawnCount;
    const child = new EventEmitter();
    child.pid = 90000 + mySpawn;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let lastWavPath = '';

    child.kill = () => {
      if (child.exitCode !== null) return;
      // Delay exit slightly so we verify temp WAV is deleted AFTER exit!
      setTimeout(() => {
        if (lastWavPath) wavExistedAtExit.push(existsSync(lastWavPath));
        child.exitCode = 1;
        child.emit('close', 1, 'SIGKILL');
      }, 25);
    };

    // Emit > 40 stderr lines to test ring bound (32)
    queueMicrotask(() => {
      if (mySpawn === 1) {
        for (let i = 0; i < 40; i += 1) child.stderr.write(`diag-line-${i}\n`);
      }
      child.stdout.write(JSON.stringify({ event: 'ready' }) + '\n');
    });

    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.exit) {
          child.exitCode = 0;
          child.emit('close', 0, null);
          return;
        }
        lastWavPath = msg.wav_path;
        if (behavior === 'hang') {
          // Never respond -> forces timeout kill & respawn
          return;
        }
        if (behavior === 'slow') {
          setTimeout(() => {
            if (child.exitCode === null) {
              child.stdout.write(JSON.stringify({ id: msg.id, text: 'secret-raw-transcript' }) + '\n');
            }
          }, 80);
          return;
        }
        child.stdout.write(JSON.stringify({ id: msg.id, text: 'secret-raw-transcript' }) + '\n');
      }
    });
    return child;
  }

  const sv = new SenseVoiceStt(
    { python: 'python', script: 'asr.py', modelDir: '', readyTimeoutMs: 500, timeoutMs: 70, maxQueue: 2 },
    wavFromPcm,
    { launch: fakeLaunch, tempRoot },
  );
  t.after(() => sv.close());

  const pcm = Buffer.alloc(640);
  const text = await sv.transcribe(pcm, new AbortController().signal);
  assert.equal(text, 'secret-raw-transcript');

  // Bounded stderr ring buffer (max 32 lines) and never contains transcript
  const ring = sv.getRecentStderr();
  assert.equal(ring.length, 32);
  assert.equal(ring[0], 'diag-line-8');
  assert.equal(ring[31], 'diag-line-39');
  assert.ok(!ring.some((l) => l.includes('secret-raw-transcript')));

  // Timeout kills worker, deletes temp WAV AFTER worker exit, and respawns a new worker
  behavior = 'hang';
  await assert.rejects(
    () => sv.transcribe(pcm, new AbortController().signal),
    (err) => err instanceof ProviderError && err.kind === 'timeout',
  );
  await wait(60);
  // Temp WAV was still present at exit moment (deleted AFTER exit) and is now gone from tempRoot
  assert.equal(wavExistedAtExit[0], true);
  assert.deepEqual(readdirSync(tempRoot), []);
  // Worker respawned automatically
  assert.ok(spawnCount >= 2);

  // Bounded queue SENSEVOICE_MAX_QUEUE=2 rejects 3rd concurrent request with 'busy'
  behavior = 'slow';
  const p1 = sv.transcribe(pcm, new AbortController().signal);
  const p2 = sv.transcribe(pcm, new AbortController().signal);
  await assert.rejects(
    () => sv.transcribe(pcm, new AbortController().signal),
    (err) => err instanceof ProviderError && err.kind === 'busy',
  );
  await Promise.allSettled([p1, p2]);
});

test('Phase 4.4 & 4.5: Breeze enforces BREEZE_TOTAL_TIMEOUT_MS, removes probeBreezePort, version is 0.3.0-rc.2 with bench script', async (t) => {
  // probeBreezePort removed
  assert.equal('probeBreezePort' in breezeMod, false);

  // Version & bench script
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.3.0-rc.2');
  assert.equal(pkg.scripts.bench, 'node scripts/voice-benchmark.mjs');

  // Breeze total timeout bounds repeated 409 retries
  const mockBreeze = createServer((_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'busy' }));
  });
  await new Promise((resolve) => mockBreeze.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => mockBreeze.close(resolve)));

  const port = mockBreeze.address().port;
  const cfg = readProviderConfig('tts', {
    TTS_PROVIDER: 'breeze',
    BREEZE_URL: `http://127.0.0.1:${port}`,
    BREEZE_VOICE: 'v1',
    BREEZE_TIMEOUT_MS: '5000',
    BREEZE_TOTAL_TIMEOUT_MS: '180',
  }, false);
  assert.equal(cfg.totalTimeoutMs, 180);

  const started = performance.now();
  await assert.rejects(async () => {
    for await (const _ of breezeMod.breezeCloneSpeech(cfg, 'Hello world', new AbortController().signal, {})) {
      // drain
    }
  }, (err) => err instanceof ProviderError && err.kind === 'timeout');
  assert.ok(performance.now() - started < 1000);
});
