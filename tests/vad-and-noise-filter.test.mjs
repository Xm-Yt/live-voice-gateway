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

// ---- Review fixes for 3aa6f81 ----

test('burst of frames with a slow scorer falls back to energy once more than 3 frames are pending', async () => {
  let calls = 0;
  const slow = {
    score: async (_session, pcm) => {
      calls += 1;
      await wait(60);
      return pcm.readInt16LE(0) === 0 && pcm.readInt16LE(2) === 0 ? 0.05 : 0.9;
    },
    reset: async () => true,
    release: async () => true,
  };
  const config = {
    ...readConfig({ PORT: '0' }, true),
    vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 150 },
  };
  const x = session(config, { vadScorer: slow });
  const started = performance.now();
  for (let i = 1; i <= 12; i += 1) x.socket.emit('message', micPacket(i, 6000), true);
  // A trailing control message is only handled after every earlier frame was processed.
  x.socket.emit('message', Buffer.from(JSON.stringify({
    type: 'vad:configure', revision: 3, vad: { startDb: -40, silenceMs: 440, bargeMs: 250 },
  })), false);
  const drained = () => x.events.some((e) => e.type === 'vad:configured' && e.revision === 3);
  for (let i = 0; i < 400 && !drained(); i += 1) await wait(5);
  const elapsedMs = performance.now() - started;
  assert.ok(drained(), 'burst is fully processed');
  assert.ok(x.events.some((e) => e.type === 'vad:start'), 'speech detected');
  assert.ok(calls < 12, 'some frames bypassed the slow scorer, got ' + calls + ' score calls');
  assert.ok(calls <= 4, 'only the frames within the pending limit are scored, got ' + calls);
  // Serial scoring of 12 frames would take >= 720 ms; the backlog must drain much faster.
  assert.ok(elapsedMs < 500, 'queue drained promptly, took ' + Math.round(elapsedMs) + ' ms');
  x.socket.emit('close');
});

test('control messages run promptly while a neural score is stalled and keep arrival order', async () => {
  let releaseScore;
  const stalled = {
    score: () => new Promise((resolve) => { releaseScore = resolve; }),
    reset: async () => true,
    release: async () => true,
  };
  const config = {
    ...readConfig({ PORT: '0' }, true),
    vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 150 },
  };
  const x = session(config, { vadScorer: stalled });
  for (let i = 1; i <= 6; i += 1) x.socket.emit('message', micPacket(i, 6000), true);
  x.socket.emit('message', Buffer.from(JSON.stringify({ type: 'history:clear' })), false);
  x.socket.emit('message', Buffer.from(JSON.stringify({
    type: 'vad:configure', revision: 7, vad: { startDb: -40, silenceMs: 440, bargeMs: 250 },
  })), false);
  await wait(30);
  assert.ok(x.events.some((e) => e.type === 'vad:configured' && e.revision === 7), 'vad:configure not blocked');
  const clearedAt = x.events.findIndex((e) => e.type === 'history' && e.cleared === true);
  assert.ok(clearedAt >= 0, 'history:clear not blocked');
  // Frames that arrived before history:clear are applied before it (energy fallback),
  // so the speech start they produced is wiped by the clear and never reappears after it.
  const startAt = x.events.findIndex((e) => e.type === 'vad:start');
  assert.ok(startAt >= 0 && startAt < clearedAt, 'earlier audio is processed before the control message');
  assert.equal(x.events.slice(clearedAt + 1).some((e) => e.type === 'vad:start'), false);
  releaseScore?.(0.9);
  await wait(10);
  x.socket.emit('close');
});

test('malformed packet headers are rejected without a neural scoring call', async () => {
  for (const [length, b0, b1] of [[648, 0, 2], [648, 5, 1], [642, 0, 1], [642, 3, 0]]) {
    let calls = 0;
    const scorer = { score: async () => { calls += 1; return 0.9; }, reset: async () => true, release: async () => true };
    const config = {
      ...readConfig({ PORT: '0' }, true),
      vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 150 },
    };
    const x = session(config, { vadScorer: scorer });
    const closes = [];
    x.socket.close = (code) => { closes.push(code); };
    const bad = micPacket(1, 6000).subarray(0, length);
    bad[0] = b0; bad[1] = b1;
    x.socket.emit('message', Buffer.from(bad), true);
    await wait(20);
    assert.deepEqual(closes, [1003], length + '/' + b0 + '/' + b1);
    assert.equal(calls, 0, 'no scoring for malformed header ' + length + '/' + b0 + '/' + b1);
    x.socket.emit('close');
  }

  // Well-formed headers (legacy 2-byte and extended 8-byte) are still scored.
  let calls = 0;
  const scorer = { score: async () => { calls += 1; return 0.9; }, reset: async () => true, release: async () => true };
  const config = {
    ...readConfig({ PORT: '0' }, true),
    vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 150 },
  };
  const x = session(config, { vadScorer: scorer });
  x.socket.emit('message', micPacket(1, 6000), true);
  const legacy = Buffer.alloc(642);
  legacy[0] = 1; legacy[1] = 0;
  frame(6000).copy(legacy, 2);
  x.socket.emit('message', legacy, true);
  x.socket.emit('message', frame(6000), true);
  await wait(30);
  assert.equal(calls, 3);
  x.socket.emit('close');
});

test('endpoint probe timing uses the cleaned transcript without SenseVoice tags', async () => {
  async function silenceFramesUntilEnd(probeText) {
    const x = session({ ...readConfig({ PORT: '0' }, true), features: ['endpoint'] }, {
      transcribe: async () => probeText,
    });
    x.socket.emit('message', Buffer.from(JSON.stringify({ type: 'capabilities', version: 3, features: ['endpoint'] })), false);
    let n = 0;
    for (let i = 0; i < 15; i += 1) x.socket.emit('message', micPacket(++n, 6000), true);
    for (let i = 0; i < 10; i += 1) x.socket.emit('message', micPacket(++n, 0), true);
    await wait(20);
    let silence = 10;
    while (silence < 40 && !x.events.some((e) => e.type === 'vad:end')) {
      x.socket.emit('message', micPacket(++n, 0), true);
      silence += 1;
      await wait(2);
    }
    x.socket.emit('close');
    return silence;
  }
  const plain = await silenceFramesUntilEnd('几点了？');
  const tagged = await silenceFramesUntilEnd('<|zh|><|NEUTRAL|><|Speech|>几点了？');
  assert.equal(plain, 16);
  assert.equal(tagged, plain);
});

test('vad scorer is released once when error and close both fire', async () => {
  let releases = 0;
  const scorer = { score: async () => 0.1, reset: async () => true, release: async () => { releases += 1; return true; } };
  const config = {
    ...readConfig({ PORT: '0' }, true),
    vadProvider: { provider: 'silero-stdio', threshold: 0.5, timeoutMs: 150 },
  };
  const x = session(config, { vadScorer: scorer });
  x.socket.emit('error', new Error('boom'));
  x.socket.emit('close');
  x.socket.emit('close');
  await wait(5);
  assert.equal(releases, 1);
});

test('timed-out Silero worker is not respawned while the old process is still exiting', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-silero-overlap-'));
  const script = fakeWorkerScript(dir);
  // Rewrite the fake worker so every scoring request hangs.
  writeFileSync(script, readFileSync(script, 'utf8').replace(
    'const pcm = Buffer.from(req.pcm || "", "base64");',
    'if (!req.cmd) continue;\n  const pcm = Buffer.from(req.pcm || "", "base64");',
  ));
  const children = [];
  let spawns = 0;
  const launch = (_bin, args, opts) => {
    spawns += 1;
    const child = spawn(process.execPath, args.filter((a) => a !== '-B'), opts);
    // Simulate a slow process exit on both POSIX and Windows (where taskkill bypasses child.kill).
    const realEmit = child.emit.bind(child);
    child.emit = (event, ...rest) => {
      if (event === 'exit' || event === 'close') {
        setTimeout(() => realEmit(event, ...rest), 400);
        return true;
      }
      return realEmit(event, ...rest);
    };
    children.push(child);
    return child;
  };
  const provider = new SileroVadStdioProvider({
    python: process.execPath,
    script,
    model: join(dir, 'model.onnx'),
    timeoutMs: 100,
    readyTimeoutMs: 5000,
    retryDelayMs: 0,
  }, { warn: () => {}, launch });
  t.after(async () => {
    for (const child of children) { try { child.kill('SIGKILL'); } catch {} }
    await provider.close();
  });
  assert.equal(await provider.warmup(), true);
  assert.equal(spawns, 1);

  assert.equal(await provider.score('s1', frame(6000)), null);
  // Repeated frames right after the timeout, while the killed worker is still exiting.
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await provider.score('s1', frame(6000)), null);
    await wait(30);
  }
  assert.equal(spawns, 1, 'no overlapping spawn while the timed-out worker is exiting');
  const alive = children.filter((child) => child.exitCode === null && child.signalCode === null).length;
  assert.ok(alive <= 1, 'at most one live worker');

  // Once the old worker has exited, a fresh one is spawned lazily.
  let recoveredSpawn = false;
  for (let i = 0; i < 60 && !recoveredSpawn; i += 1) {
    await provider.score('s1', frame(6000));
    recoveredSpawn = spawns >= 2;
    if (!recoveredSpawn) await wait(25);
  }
  assert.equal(spawns, 2);
});
