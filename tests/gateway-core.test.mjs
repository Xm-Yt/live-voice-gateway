import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { ConfigError, readConfig, readProviderConfig } from '../gateway/config.mjs';
import { ConversationHistory, INTERRUPTION_MARK } from '../gateway/history.mjs';
import { ProviderError, providerHint } from '../gateway/provider-error.mjs';
import { verifyVoiceWsTicket } from '../gateway/server.mjs';
import { attachSession } from '../gateway/session.mjs';

function makeTicket(payload, secret) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

class MockSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  sent = [];
  closedWith = null;

  send(data) {
    this.sent.push(Buffer.isBuffer(data) ? data : JSON.parse(data));
  }

  close(code, reason) {
    this.readyState = WebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.emit('close');
  }
}

test('readConfig supports forceMock without external credentials and validates bad values', () => {
  const mockCfg = readConfig({}, true);
  assert.equal(mockCfg.stt.mode, 'mock');
  assert.equal(mockCfg.llm.mode, 'mock');
  assert.equal(mockCfg.tts.mode, 'mock');
  assert.equal(mockCfg.port, 18765);
  assert.equal(mockCfg.historyTurns, 6);

  assert.throws(() => readConfig({ PORT: '70000' }, true), ConfigError);
  assert.throws(() => readConfig({ VAD_START_DB: '-5' }, true), ConfigError);
  assert.throws(
    () => readProviderConfig('llm', { LLM_PROVIDER: 'openai', LLM_MODE: 'openai', LLM_BASE_URL: 'https://api.openai.com/v1' }, false),
    ConfigError,
  );
});

test('ConversationHistory enforces sliding window and formats interrupted turns', () => {
  const history = new ConversationHistory('System prompt', 2);
  history.record({ id: 1, user: 'u1', assistant: 'a1', spoken: [], playedSamples: 0 }, false);
  history.record({
    id: 2,
    user: 'u2',
    assistant: 'Part one. Part two.',
    spoken: [
      { text: 'Part one.', endSample: 1000 },
      { text: 'Part two.', endSample: 5000 },
    ],
    playedSamples: 2000,
  }, true);
  history.record({ id: 3, user: 'u3', assistant: 'a3', spoken: [], playedSamples: 0 }, false);

  assert.equal(history.entries.length, 2);
  assert.equal(history.entries[0].turn, 2);
  assert.equal(history.entries[0].assistant, `Part one.\n${INTERRUPTION_MARK}`);

  const msgs = history.messages('u4');
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[msgs.length - 1].content, 'u4');
  assert.equal(msgs.length, 6);

  history.clear();
  assert.equal(history.entries.length, 0);
});

test('providerHint maps HTTP codes and error kinds', () => {
  const err = new ProviderError('http', 401);
  assert.equal(err.kind, 'http');
  assert.equal(err.httpStatus, 401);
  assert.match(providerHint('http', 401), /API key/i);
  assert.match(providerHint('http', 429), /Rate limited/i);
  assert.match(providerHint('timeout'), /timed out/i);
  assert.match(providerHint('unknown_kind'), /Check provider configuration/i);
});

test('verifyVoiceWsTicket validates signature, expiry, and nonce replay', () => {
  const secret = 'test-hmac-secret';
  const now = 1_700_000_000_000;
  const usedNonces = new Map();

  const valid = makeTicket({ exp: now + 60_000, nonce: 'n-1', conversation: 'room:alpha', leaseId: 'l-1' }, secret);
  const res1 = verifyVoiceWsTicket(valid, secret, { usedNonces, nowMs: now });
  assert.equal(res1.ok, true);
  assert.equal(res1.conversation, 'room:alpha');
  assert.equal(res1.leaseId, 'l-1');

  const replay = verifyVoiceWsTicket(valid, secret, { usedNonces, nowMs: now + 1000 });
  assert.deepEqual(replay, { ok: false, reason: 'replayed_nonce' });

  const expired = makeTicket({ exp: now - 10, nonce: 'n-2' }, secret);
  assert.deepEqual(verifyVoiceWsTicket(expired, secret, { nowMs: now }), { ok: false, reason: 'expired' });

  assert.deepEqual(verifyVoiceWsTicket(`${valid}tamper`, secret, { nowMs: now }), { ok: false, reason: 'invalid_signature' });
  assert.deepEqual(verifyVoiceWsTicket('bad-ticket', secret, { nowMs: now }), { ok: false, reason: 'malformed_ticket' });
});

test('attachSession emits ready/history and handles vad:configure & history:clear', () => {
  const socket = new MockSocket();
  const config = readConfig({}, true);
  attachSession(socket, config, {
    transcribe: async () => '',
    async *generate() {},
    async *synthesize() {},
    close: async () => {},
  }, { conversation: 'test:conv' });

  assert.equal(socket.sent[0]?.type, 'ready');
  assert.equal(socket.sent[0]?.conversation, 'test:conv');
  assert.equal(socket.sent[1]?.type, 'history');

  socket.emit('message', Buffer.from(JSON.stringify({
    type: 'vad:configure',
    revision: 7,
    vad: { startDb: -40, silenceMs: 400, bargeMs: 200, bandpass: true },
  })), false);

  const configured = socket.sent.find((m) => m.type === 'vad:configured');
  assert.deepEqual(configured, { type: 'vad:configured', revision: 7 });

  socket.emit('message', Buffer.from(JSON.stringify({ type: 'history:clear' })), false);
  const cleared = socket.sent.find((m) => m.type === 'history' && m.cleared === true);
  assert.ok(cleared);

  socket.close(1000, 'done');
  assert.equal(socket.readyState, WebSocket.CLOSED);
});
