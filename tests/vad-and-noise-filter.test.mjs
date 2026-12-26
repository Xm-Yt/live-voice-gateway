import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { filterFinalTranscript } from '../gateway/audio/transcript-filter.mjs';
import { SileroVadStdioProvider } from '../gateway/providers/silero-vad-stdio.mjs';
import { VoiceDetector } from '../gateway/audio/vad.mjs';
import { readConfig, ConfigError } from '../gateway/config.mjs';
import { attachSession } from '../gateway/session.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

test('filterFinalTranscript drops noise-only results and keeps real short replies', () => {
  for (const noise of ['', '   ', '...', '。', '?! ', '🎵', '♪♪', '<|nospeech|>', '[BLANK_AUDIO]', '(music)', '<|zh|><|NEUTRAL|>。']) {
    assert.equal(filterFinalTranscript(noise), '', JSON.stringify(noise));
  }
  for (const noise of ['ㅋㅋ', 'あ', 'ъ', 'ン', 'ыы', 'ㅋ']) {
    assert.equal(filterFinalTranscript(noise), '', JSON.stringify(noise));
  }
  for (const noise of ['a', 'm', 'A.', ' m ']) {
    assert.equal(filterFinalTranscript(noise), '', JSON.stringify(noise));
  }
  for (const keep of ['好', '嗯', '要', '不', '是', '行', '对', '走', '看', '嗯。', '好的']) {
    assert.equal(filterFinalTranscript(keep), keep, keep);
  }
  for (const keep of ['ok', 'no', 'hi', 'go', 'yes', 'OK!', 'I']) {
    assert.equal(filterFinalTranscript(keep), keep, keep);
  }
  assert.equal(filterFinalTranscript('<|zh|><|NEUTRAL|><|Speech|>你好，今天天气怎么样？'), '你好，今天天气怎么样？');
  assert.equal(filterFinalTranscript('  Hello   world.  '), 'Hello world.');
  assert.equal(filterFinalTranscript('привет как дела'), 'привет как дела');
  assert.equal(filterFinalTranscript('...'), '');
  assert.equal(filterFinalTranscript('...', { enabled: false }), '...');
  assert.equal(filterFinalTranscript(undefined), '');
});

test('VoiceDetector neural decision overrides energy while keeping onset/silence timing', () => {
  const settings = { startDb: -42, silenceMs: 440, bargeMs: 250, bandpass: false };
  const silence = new DataView(new ArrayBuffer(640));
  const loud = new DataView(new ArrayBuffer(640));
  for (let k = 0; k < 640; k += 2) loud.setInt16(k, 6000, true);

  // Loud noise that the neural model rejects never starts speech.
  const a = new VoiceDetector(settings);
  for (let i = 0; i < 20; i += 1) assert.equal(a.push(loud, false, false), null);

  // Quiet speech the neural model accepts starts after the same 2 onset frames.
  const b = new VoiceDetector(settings);
  assert.equal(b.push(silence, false, true), null);
  assert.equal(b.push(silence, false, true)?.type, 'start');
  let end = null;
  for (let i = 0; i < 22 && !end; i += 1) end = b.push(silence, false, false);
  assert.equal(end?.type, 'end');

  // undefined keeps the energy behaviour.
  const c = new VoiceDetector(settings);
  c.push(loud);
  assert.equal(c.push(loud)?.type, 'start');
});

test('VAD_PROVIDER and TRANSCRIPT_NOISE_FILTER config validation', () => {
  const base = readConfig({ PORT: '0' }, true);
  assert.deepEqual(base.vadProvider, { provider: 'energy' });
  assert.equal(base.transcriptNoiseFilter, true);
  assert.equal(readConfig({ PORT: '0', TRANSCRIPT_NOISE_FILTER: '0' }, true).transcriptNoiseFilter, false);
  assert.throws(() => readConfig({ PORT: '0', TRANSCRIPT_NOISE_FILTER: 'no' }, true), ConfigError);
  assert.throws(() => readConfig({ PORT: '0', VAD_PROVIDER: 'webrtc' }, true), ConfigError);
  assert.throws(() => readConfig({ PORT: '0', VAD_PROVIDER: 'silero-stdio' }, true), ConfigError);

  const dir = mkdtempSync(join(tmpdir(), 'lvg-silero-cfg-'));
  const model = join(dir, 'silero_vad.onnx');
  writeFileSync(model, 'fake');
  const cfg = readConfig({
    PORT: '0',
    VAD_PROVIDER: 'silero-stdio',
    SILERO_VAD_PYTHON: process.execPath,
    SILERO_VAD_MODEL: model,
    SILERO_VAD_THRESHOLD: '0.6',
  }, true);
  assert.equal(cfg.vadProvider.provider, 'silero-stdio');
  assert.equal(cfg.vadProvider.threshold, 0.6);
  assert.equal(cfg.vadProvider.timeoutMs, 150);
  assert.equal(cfg.vadProvider.script, join(ROOT, 'scripts', 'silero-vad-worker.py'));
  assert.equal(cfg.vad.provider, undefined, 'ready payload vad settings stay unchanged');
  assert.throws(() => readConfig({
    PORT: '0', VAD_PROVIDER: 'silero-stdio', SILERO_VAD_PYTHON: process.execPath,
    SILERO_VAD_MODEL: model, SILERO_VAD_THRESHOLD: '1.5',
  }, true), ConfigError);
});

// Fake stdio worker (Node .mjs so tests run cross-platform without requiring python3 in PATH):
// probability comes from frame amplitude, supports reset/drop, and hangs once on tag 1234.
function fakeWorkerScript(dir, { hangOnce = false } = {}) {
  const path = join(dir, 'fake-silero-worker.mjs');
  const marker = join(dir, 'hung.marker');
  writeFileSync(path, [
    'import fs from "node:fs";',
    'import readline from "node:readline";',
    'const sessions = new Map();',
    'const marker = ' + JSON.stringify(marker) + ';',
    'const hangOnce = ' + (hangOnce ? 'true' : 'false') + ';',
    'process.stdout.write(JSON.stringify({ event: "ready" }) + "\\n");',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'for await (const line of rl) {',
    '  if (!line.trim()) continue;',
    '  const req = JSON.parse(line);',
    '  if (req.exit) break;',
    '  if (req.cmd === "reset" || req.cmd === "drop") {',
    '    sessions.delete(req.session);',
    '    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");',
    '    continue;',
    '  }',
    '  const pcm = Buffer.from(req.pcm || "", "base64");',
    '  const first = pcm.length >= 2 ? pcm.readInt16LE(0) : 0;',
    '  if (first === 1234 && hangOnce && !fs.existsSync(marker)) {',
    '    fs.writeFileSync(marker, "1");',
    '    continue;',
    '  }',
    '  let peak = 0;',
    '  for (let i = 0; i + 1 < pcm.length; i += 2) {',
    '    const v = Math.abs(pcm.readInt16LE(i));',
    '    if (v > peak) peak = v;',
    '  }',
    '  const count = (sessions.get(req.session) || 0) + 1;',
    '  sessions.set(req.session, count);',
    '  process.stdout.write(JSON.stringify({ id: req.id, speechProb: peak > 1000 ? 0.9 : 0.05, frames: count }) + "\\n");',
    '}',
  ].join('\n'));
  return path;
}

const nodeWorkerLaunch = (_bin, args, opts) => spawn(process.execPath, args.filter((a) => a !== '-B'), opts);

function frame(amplitude, tag) {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i += 1) buf.writeInt16LE(Math.round(amplitude * Math.sin(i / 3)), i * 2);
  if (tag !== undefined) buf.writeInt16LE(tag, 0);
  return buf;
}

test('SileroVadStdioProvider scores frames, resets state, times out and respawns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-silero-'));
  const warnings = [];
  const provider = new SileroVadStdioProvider({
    python: process.execPath,
    script: fakeWorkerScript(dir, { hangOnce: true }),
    model: join(dir, 'model.onnx'),
    timeoutMs: 200,
    readyTimeoutMs: 5000,
  }, { warn: (message) => warnings.push(message), launch: nodeWorkerLaunch });
  t.after(() => provider.close());

  assert.equal(await provider.warmup(), true);
  assert.equal(provider.isWarm(), true);
  assert.equal(await provider.score('s1', frame(6000)), 0.9);
  assert.equal(await provider.score('s1', frame(0)), 0.05);
  assert.equal(await provider.reset('s1'), true);

  const before = provider.getRecentStderr();
  assert.ok(Array.isArray(before));

  // Hanging frame: bounded by timeout, returns null, worker is killed and respawned.
  const started = performance.now();
  assert.equal(await provider.score('s1', frame(6000, 1234)), null);
  assert.ok(performance.now() - started < 2000);
  assert.equal(warnings.length, 1);
  let recovered = null;
  for (let i = 0; i < 50 && recovered === null; i += 1) {
    recovered = await provider.score('s1', frame(6000));
    if (recovered === null) await wait(20);
  }
  assert.equal(recovered, 0.9);
  await provider.close();
  assert.equal(await provider.score('s1', frame(6000)), null);
});

function micPacket(n, amplitude, active = false) {
  const data = Buffer.alloc(648);
  data[0] = +active; data[1] = 1;
  data.writeUInt32LE(n, 2); data.writeUInt16LE(1, 6);
  frame(amplitude).copy(data, 8);
  return data;
}

function session(config, overrides = {}) {
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0 });
  const events = [];
  socket.send = (value) => { if (!Buffer.isBuffer(value)) events.push(JSON.parse(value)); };
  attachSession(socket, config, {
    transcribe: async () => 'Hello',
    async *generate() { yield 'Hi there!'; },
    async *synthesize() { yield Buffer.alloc(480); },
    ...overrides,
  });
  return { socket, events };
}

test('session with silero-stdio uses neural scores and falls back to energy on worker failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-silero-sess-'));
  const provider = new SileroVadStdioProvider({
    python: process.execPath,
    script: fakeWorkerScript(dir),
    model: join(dir, 'model.onnx'),
    timeoutMs: 200,
    readyTimeoutMs: 5000,
  }, { warn: () => {}, launch: nodeWorkerLaunch });
  t.after(() => provider.close());
  await provider.warmup();

  const config = {
    ...readConfig({ PORT: '0' }, true),
    vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 200 },
  };
  // Loud frames scored as speech by the fake model -> vad:start.
  const x = session(config, { vadScorer: provider });
  for (let i = 1; i <= 6; i += 1) x.socket.emit('message', micPacket(i, 6000), true);
  for (let i = 0; i < 50 && !x.events.some((e) => e.type === 'vad:start'); i += 1) await wait(10);
  assert.ok(x.events.some((e) => e.type === 'vad:start'));
  x.socket.emit('close');

  // Silent frames scored as non-speech -> no start.
  const y = session(config, { vadScorer: provider });
  for (let i = 1; i <= 6; i += 1) y.socket.emit('message', micPacket(i, 0), true);
  await wait(80);
  assert.equal(y.events.some((e) => e.type === 'vad:start'), false);
  y.socket.emit('close');

  // Broken scorer (always null) -> energy decision still detects loud speech.
  const broken = { score: async () => null, reset: async () => false, release: async () => false };
  const z = session(config, { vadScorer: broken });
  for (let i = 1; i <= 6; i += 1) z.socket.emit('message', micPacket(i, 6000), true);
  for (let i = 0; i < 50 && !z.events.some((e) => e.type === 'vad:start'); i += 1) await wait(10);
  assert.ok(z.events.some((e) => e.type === 'vad:start'));
  z.socket.emit('close');
});

test('noise-only final transcript is dropped without LLM or history', async () => {
  for (const [text, filtered] of [['。。。', true], ['ㅋㅋ', true], ['m', true], ['好', false], ['ok', false]]) {
    let generated = 0;
    const x = session({ ...readConfig({ PORT: '0' }, true) }, {
      transcribe: async () => text,
      async *generate() { generated += 1; yield 'Reply.'; },
    });
    let n = 0;
    for (let i = 0; i < 18; i += 1) x.socket.emit('message', micPacket(++n, 6000), true);
    for (let i = 0; i < 24; i += 1) x.socket.emit('message', micPacket(++n, 0), true);
    await wait(40);
    if (filtered) {
      assert.ok(x.events.some((e) => e.type === 'turn:empty'), text);
      assert.equal(x.events.some((e) => e.type === 'transcript'), false, text);
      assert.equal(generated, 0, text);
      const history = x.events.filter((e) => e.type === 'history').at(-1);
      assert.equal(history.entries.length, 0, text);
    } else {
      assert.ok(x.events.some((e) => e.type === 'transcript' && e.text === text), text);
      assert.equal(generated, 1, text);
    }
    x.socket.emit('close');
  }

  // Disabled filter keeps the previous behaviour.
  let generated = 0;
  const x = session({ ...readConfig({ PORT: '0' }, true), transcriptNoiseFilter: false }, {
    transcribe: async () => '。。。',
    async *generate() { generated += 1; yield 'Reply.'; },
  });
  let n = 0;
  for (let i = 0; i < 18; i += 1) x.socket.emit('message', micPacket(++n, 6000), true);
  for (let i = 0; i < 24; i += 1) x.socket.emit('message', micPacket(++n, 0), true);
  await wait(40);
  assert.equal(generated, 1);
  x.socket.emit('close');
});

test('python silero worker reports a clear error when the model is missing', async () => {
  const source = readFileSync(join(ROOT, 'scripts', 'silero-vad-worker.py'), 'utf8');
  assert.match(source, /Silero VAD model file not found/);
  assert.match(source, /onnxruntime/);
});
