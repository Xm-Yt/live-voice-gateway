import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { readConfig } from '../gateway/config.mjs';
import { ConversationHistory } from '../gateway/history.mjs';
import { createSpeakerProvider, extractMockEmbedding, StdioSpeakerExtractor } from '../gateway/providers/speaker.mjs';
import { wavFromPcm } from '../gateway/providers/wav.mjs';
import { startServer } from '../gateway/server.mjs';
import { attachSession } from '../gateway/session.mjs';
import { cosineSimilarity, l2Normalize, SpeakerStore } from '../gateway/speaker/store.mjs';
import { ProviderError } from '../gateway/provider-error.mjs';

function makeWavWithFormat({ sampleRate = 16000, channels = 1, bits = 16, frames = 1600 } = {}) {
  const blockAlign = (channels * bits) / 8;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i += 1) {
    const val = Math.round(10000 * Math.sin((2 * Math.PI * 300 * i) / sampleRate));
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(val, 44 + i * blockAlign + ch * 2);
    }
  }
  return buf;
}

function makeTonePcm(freqHz, durationMs = 1500, sampleRate = 16000) {
  const samples = Math.round((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(12000 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeMicFramesFromPcm(pcm, { startFrame = 1, seq = 1 } = {}) {
  const frames = [];
  let frame = startFrame;
  for (let off = 0; off + 640 <= pcm.length; off += 640) {
    const pkt = Buffer.alloc(648);
    pkt[0] = 0;
    pkt[1] = 1;
    pkt.writeUInt32LE(frame++, 2);
    pkt.writeUInt16LE(seq, 6);
    pcm.copy(pkt, 8, off, off + 640);
    frames.push(pkt);
  }
  // Append 22 silent frames to trigger VAD end cleanly
  for (let i = 0; i < 22; i += 1) {
    const pkt = Buffer.alloc(648);
    pkt[0] = 0;
    pkt[1] = 1;
    pkt.writeUInt32LE(frame++, 2);
    pkt.writeUInt16LE(seq, 6);
    frames.push(pkt);
  }
  return frames;
}

test('Phase 5.1 & 5.5: default SPEAKER_MODE=off, SpeakerStore saves L2-normalized centroids atomically with no raw audio', (t) => {
  const defaultCfg = readConfig({}, false);
  assert.equal(defaultCfg.speaker.mode, 'off');
  assert.equal(defaultCfg.speaker.policy, 'label');
  assert.equal(defaultCfg.speaker.minDurationMs, 1200);

  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'speakers.json');

  const store = new SpeakerStore(storePath);
  const rawVec1 = [3, 4, 0, 0, 0, 0, 0, 0];
  const enroll1 = store.enroll({ id: 'owner-1', name: 'Alice', role: 'owner', embedding: rawVec1 });
  assert.equal(enroll1.created, true);
  assert.equal(enroll1.speaker.samples, 1);

  // Update centroid with a second sample
  const rawVec2 = [0, 5, 0, 0, 0, 0, 0, 0];
  const enroll2 = store.enroll({ id: 'owner-1', name: 'Alice', role: 'owner', embedding: rawVec2 });
  assert.equal(enroll2.created, false);
  assert.equal(enroll2.speaker.samples, 2);

  // Verify atomic write left no .tmp files and stored ONLY L2-normalized centroid (no raw audio)
  assert.deepEqual(readdirSync(dir), ['speakers.json']);
  const disk = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(disk.speakers.length, 1);
  const stored = disk.speakers[0];
  const norm = Math.sqrt(stored.centroid.reduce((acc, v) => acc + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, `Expected unit L2 norm, got ${norm}`);
  assert.equal('audio' in stored, false);
  assert.equal('audioBase64' in stored, false);
  assert.equal('wav' in stored, false);

  // Reload from disk and match
  const reloaded = new SpeakerStore(storePath);
  const match = reloaded.match(l2Normalize([3, 8, 0, 0, 0, 0, 0, 0]), 0.9);
  assert.equal(match.matched, true);
  assert.equal(match.speakerId, 'owner-1');
  assert.equal(match.isOwner, true);
  assert.ok(cosineSimilarity(stored.centroid, stored.centroid) > 0.9999);

  // Delete removes speaker cleanly
  assert.deepEqual(reloaded.delete('owner-1'), { deleted: true, id: 'owner-1' });
  assert.equal(reloaded.list().length, 0);
});

test('Phase 5.2, 5.3 & 5.4: parallel STT + speaker ID, label policy, owner-only rejection, and short-audio fallback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'speakers.json');

  const ownerPcm = makeTonePcm(300, 1500);
  const guestPcm = makeTonePcm(1500, 1500);
  const shortPcm = makeTonePcm(1500, 500); // < 1200ms

  const store = new SpeakerStore(storePath);
  store.enroll({ id: 'alice', name: 'Alice', role: 'owner', embedding: extractMockEmbedding(ownerPcm) });
  store.enroll({ id: 'bob', name: 'Bob', role: 'guest', embedding: extractMockEmbedding(guestPcm) });

  // 1) Parallel execution + label policy
  {
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
    const events = [];
    const commits = [];
    const llmCalls = [];
    socket.send = (val) => { if (!Buffer.isBuffer(val)) events.push(JSON.parse(val)); };

    const cfg = readConfig({
      PORT: '0',
      SPEAKER_MODE: 'mock',
      SPEAKER_POLICY: 'label',
      SPEAKER_MIN_DURATION_MS: '1200',
      SPEAKER_STORE_PATH: storePath,
    }, true);
    const spkProvider = createSpeakerProvider(cfg.speaker, store);

    let sttCount = 0;
    const started = performance.now();
    attachSession(socket, cfg, {
      transcribe: async () => { await wait(60); return ++sttCount === 1 ? 'Check my schedule' : 'What about mine'; },
      identifySpeaker: async (pcm, signal) => { await wait(60); return spkProvider.identify(pcm, signal); },
      async *generate(messages, _signal, options) {
        llmCalls.push({ messages, options });
        yield sttCount === 1 ? 'Sure Alice.' : 'Sure Bob.';
      },
      async *synthesize() { yield Buffer.alloc(480); },
      commitTurn: async (payload) => { commits.push(payload); return { ok: true, commitStatus: 'committed' }; },
      close: async () => {},
    });

    // Turn 1: Alice
    for (const pkt of makeMicFramesFromPcm(ownerPcm, { startFrame: 1, seq: 1 })) socket.emit('message', pkt, true);
    await wait(110);
    const elapsed = performance.now() - started;
    // Sequential would be >= 120ms + overhead; parallel settles well under 200ms and both ran concurrently
    const identified = events.find((e) => e.type === 'speaker:identified');
    assert.ok(identified, `Expected speaker:identified event (elapsed=${Math.round(elapsed)}ms)`);
    assert.equal(identified.speakerId, 'alice');
    assert.equal(identified.speakerName, 'Alice');
    assert.equal(identified.isOwner, true);

    const transcriptEvt = events.find((e) => e.type === 'transcript');
    assert.equal(transcriptEvt.speaker.speakerId, 'alice');
    assert.equal(llmCalls[0].options.speaker.speakerId, 'alice');
    assert.equal(llmCalls[0].messages.at(-1).content, '[Speaker: Alice] Check my schedule');

    socket.emit('message', JSON.stringify({ type: 'playback:done', turn: 1, samples: 240 }), false);
    await wait(15);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].speaker.speakerId, 'alice');

    // Turn 2: Bob -> history MUST preserve Alice's speaker label and NOT duplicate prefixes (P1 #3)
    for (const pkt of makeMicFramesFromPcm(guestPcm, { startFrame: 200, seq: 2 })) socket.emit('message', pkt, true);
    await wait(110);
    assert.equal(llmCalls.length, 2);
    const turn2Messages = llmCalls[1].messages;
    assert.equal(turn2Messages[1].role, 'user');
    assert.equal(turn2Messages[1].content, '[Speaker: Alice] Check my schedule');
    assert.equal(turn2Messages[2].role, 'assistant');
    assert.equal(turn2Messages[2].content, 'Sure Alice.');
    assert.equal(turn2Messages[3].role, 'user');
    assert.equal(turn2Messages[3].content, '[Speaker: Bob] What about mine');

    // Unit check: ConversationHistory never duplicates [Speaker: ...] prefix
    const hist = new ConversationHistory('sys', 4);
    hist.record({
      id: 1,
      user: '[Speaker: Alice] Already tagged',
      assistant: 'Ok',
      speaker: { matched: true, speakerId: 'alice', speakerName: 'Alice', role: 'owner', isOwner: true },
    }, false, 'completed');
    const msgs = hist.messages('[Speaker: Bob] Next', { matched: true, speakerName: 'Bob' });
    assert.equal(msgs[1].content, '[Speaker: Alice] Already tagged');
    assert.equal(msgs[3].content, '[Speaker: Bob] Next');

    socket.emit('close');
  }

  // 2) owner-only rejects non-owner with speaker:rejected (no LLM / TTS / commit)
  {
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0 });
    const events = [];
    let llmInvoked = false;
    let ttsInvoked = false;
    let commitInvoked = false;
    socket.send = (val) => { if (!Buffer.isBuffer(val)) events.push(JSON.parse(val)); };

    const cfg = readConfig({
      PORT: '0',
      SPEAKER_MODE: 'mock',
      SPEAKER_POLICY: 'owner-only',
      SPEAKER_MIN_DURATION_MS: '1200',
      SPEAKER_STORE_PATH: storePath,
    }, true);
    const spkProvider = createSpeakerProvider(cfg.speaker, store);

    attachSession(socket, cfg, {
      transcribe: async () => 'Open the door',
      identifySpeaker: (pcm, signal) => spkProvider.identify(pcm, signal),
      async *generate() { llmInvoked = true; yield 'Should not run'; },
      async *synthesize() { ttsInvoked = true; yield Buffer.alloc(480); },
      commitTurn: async () => { commitInvoked = true; return { ok: true, commitStatus: 'committed' }; },
      close: async () => {},
    });

    for (const pkt of makeMicFramesFromPcm(guestPcm)) socket.emit('message', pkt, true);
    await wait(40);
    const rejected = events.find((e) => e.type === 'speaker:rejected');
    assert.ok(rejected);
    assert.equal(rejected.speakerId, 'bob');
    assert.equal(rejected.reason, 'not_owner');
    assert.equal(llmInvoked, false);
    assert.equal(ttsInvoked, false);
    assert.equal(commitInvoked, false);

    // 3) Short speech (< 1200ms) triggers short-audio fallback without rejecting
    for (const pkt of makeMicFramesFromPcm(shortPcm, { startFrame: 200, seq: 2 })) socket.emit('message', pkt, true);
    await wait(40);
    const shortEvt = events.find((e) => e.type === 'speaker:identified' && e.status === 'short_audio');
    assert.ok(shortEvt);
    assert.equal(shortEvt.fallback, true);
    assert.equal(llmInvoked, true);
    socket.emit('close');
  }
});

test('Phase 5.1: stdio and webhook speaker providers and speaker-worker.py dual backends', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-providers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'speakers.json');
  const store = new SpeakerStore(storePath);
  const vec = l2Normalize([1, 0, 0, 0, 0, 0, 0, 0]);
  store.enroll({ id: 'owner', name: 'Owner', role: 'owner', embedding: vec });

  // Verify scripts/speaker-worker.py implements both sherpa-onnx (CAM++) and wespeaker (CUDA)
  const workerPy = readFileSync(new URL('../scripts/speaker-worker.py', import.meta.url), 'utf8');
  assert.match(workerPy, /SherpaOnnxCamppBackend/);
  assert.match(workerPy, /WeSpeakerBackend/);
  assert.match(workerPy, /sherpa_onnx/);
  assert.match(workerPy, /wespeaker/);
  assert.match(workerPy, /cuda/i);

  // Test stdio speaker provider with mock child process
  const tempRoot = join(dir, 'tmp');
  const stdioProvider = createSpeakerProvider(
    {
      mode: 'stdio',
      policy: 'label',
      minDurationMs: 1200,
      threshold: 0.65,
      python: 'python',
      script: 'speaker-worker.py',
      backend: 'sherpa-onnx',
      device: 'cpu',
      readyTimeoutMs: 500,
      timeoutMs: 1000,
      maxQueue: 2,
    },
    store,
    {
      tempRoot: dir,
      launch() {
        const child = new EventEmitter();
        child.pid = 77777;
        child.exitCode = null;
        child.signalCode = null;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => { child.exitCode = 0; child.emit('close', 0, null); };
        queueMicrotask(() => child.stdout.write(JSON.stringify({ event: 'ready', backend: 'sherpa-onnx', dim: 8 }) + '\n'));
        child.stdin.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.exit) {
              child.exitCode = 0;
              child.emit('close', 0, null);
              return;
            }
            assert.ok(existsSync(msg.wav_path));
            child.stdout.write(JSON.stringify({ id: msg.id, embedding: vec, dim: 8 }) + '\n');
          }
        });
        return child;
      },
    },
  );
  t.after(() => stdioProvider.close());

  const pcm = makeTonePcm(300, 1400);
  const stdioRes = await stdioProvider.identify(pcm, new AbortController().signal);
  assert.equal(stdioRes.matched, true);
  assert.equal(stdioRes.speakerId, 'owner');
  assert.equal(stdioRes.isOwner, true);
  void tempRoot;

  // Test webhook speaker provider (embedding response + direct response threshold enforcement P2 #5)
  let webhookReply = { embedding: vec };
  const hookServer = createServer(async (req, res) => {
    for await (const _ of req) { /* drain multipart */ }
    assert.equal(req.headers.authorization, 'Bearer hook-tok');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(webhookReply));
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => hookServer.close(resolve)));

  const webhookProvider = createSpeakerProvider({
    mode: 'webhook',
    policy: 'label',
    minDurationMs: 1200,
    threshold: 0.65,
    webhookUrl: new URL(`http://127.0.0.1:${hookServer.address().port}/verify`),
    webhookToken: 'hook-tok',
    timeoutMs: 2000,
  }, store);
  const hookRes = await webhookProvider.identify(pcm, new AbortController().signal);
  assert.equal(hookRes.matched, true);
  assert.equal(hookRes.speakerId, 'owner');

  // Direct speaker_id + low score (< threshold) MUST be treated as unknown / unmatched
  webhookReply = { speaker_id: 'owner', speaker_name: 'Owner', role: 'owner', is_owner: true, matched: true, score: 0.42 };
  const lowScoreRes = await webhookProvider.identify(pcm, new AbortController().signal);
  assert.equal(lowScoreRes.matched, false);
  assert.equal(lowScoreRes.status, 'unknown');
  assert.equal(lowScoreRes.speakerId, 'unknown');
  assert.equal(lowScoreRes.isOwner, false);
  assert.equal(lowScoreRes.score, 0.42);

  // Direct speaker_id + score >= threshold succeeds
  webhookReply = { speaker_id: 'owner', speaker_name: 'Owner', role: 'owner', is_owner: true, score: 0.85 };
  const highScoreRes = await webhookProvider.identify(pcm, new AbortController().signal);
  assert.equal(highScoreRes.matched, true);
  assert.equal(highScoreRes.status, 'identified');
  assert.equal(highScoreRes.speakerId, 'owner');
  assert.equal(highScoreRes.isOwner, true);
  await webhookProvider.close();
});

test('Phase 5.6: authenticated /speakers list, enroll (embedding + audioBase64), and delete endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'speakers.json');

  // 1) Fail closed when no SPEAKER_API_TOKEN or VOICE_WS_SECRET is configured
  const unauthServer = await startServer(readConfig({
    PORT: '0',
    SPEAKER_MODE: 'mock',
    SPEAKER_STORE_PATH: storePath,
  }, true));
  t.after(() => unauthServer.close());
  const blockedRes = await fetch(`${unauthServer.url}/speakers`);
  assert.equal(blockedRes.status, 401);

  // 1b) Fallback to VOICE_WS_SECRET when SPEAKER_API_TOKEN is NOT set (P1 #1)
  const wsSecretOnly = 'ws-fallback-secret-999';
  const wsFallbackServer = await startServer(readConfig({
    PORT: '0',
    SPEAKER_MODE: 'mock',
    SPEAKER_STORE_PATH: storePath,
    VOICE_WS_SECRET: wsSecretOnly,
  }, true));
  t.after(() => wsFallbackServer.close());
  assert.equal((await fetch(`${wsFallbackServer.url}/speakers`)).status, 401);
  const wsFallbackRes = await fetch(`${wsFallbackServer.url}/speakers`, {
    headers: { Authorization: `Bearer ${wsSecretOnly}` },
  });
  assert.equal(wsFallbackRes.status, 200);
  assert.equal((await wsFallbackRes.json()).ok, true);

  // 2) Authenticated server
  const token = 'speaker-admin-token-123';
  const server = await startServer(readConfig({
    PORT: '0',
    SPEAKER_MODE: 'mock',
    SPEAKER_POLICY: 'owner-only',
    SPEAKER_STORE_PATH: storePath,
    SPEAKER_API_TOKEN: token,
  }, true));
  t.after(() => server.close());

  // Missing or wrong token -> 401
  assert.equal((await fetch(`${server.url}/speakers`)).status, 401);
  assert.equal((await fetch(`${server.url}/speakers`, {
    headers: { Authorization: 'Bearer wrong-token' },
  })).status, 401);

  // List initially empty
  const list0 = await fetch(`${server.url}/speakers`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(list0.status, 200);
  assert.deepEqual((await list0.json()).speakers, []);

  // Enroll with direct vector
  const enrollVecRes = await fetch(`${server.url}/speakers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'owner',
      name: 'Alice',
      role: 'owner',
      embedding: [1, 2, 3, 4, 5, 6, 7, 8],
    }),
  });
  assert.equal(enrollVecRes.status, 201);
  const enrollVecJson = await enrollVecRes.json();
  assert.equal(enrollVecJson.speaker.id, 'owner');
  assert.equal(enrollVecJson.speaker.dim, 8);

  // Enroll with audioBase64 (x-speaker-token header) -> computes centroid, never saves raw audio
  const pcmB64 = makeTonePcm(440, 1300).toString('base64');
  const enrollAudioRes = await fetch(`${server.url}/speakers`, {
    method: 'POST',
    headers: { 'x-speaker-token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'guest-1',
      name: 'Bob',
      role: 'guest',
      audioBase64: pcmB64,
    }),
  });
  assert.equal(enrollAudioRes.status, 201);
  const diskText = readFileSync(storePath, 'utf8');
  assert.ok(!diskText.includes(pcmB64.slice(0, 32)), 'Raw audio must never be persisted to speakers.json');

  // WAV format validation on /speakers/enroll (P2 #6): reject 44.1kHz and stereo, accept 16kHz mono
  const badRateWav = makeWavWithFormat({ sampleRate: 44100, channels: 1 }).toString('base64');
  const badRateRes = await fetch(`${server.url}/speakers/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bad-rate', name: 'BadRate', audioBase64: badRateWav }),
  });
  assert.equal(badRateRes.status, 400);

  const stereoWav = makeWavWithFormat({ sampleRate: 16000, channels: 2 }).toString('base64');
  const stereoRes = await fetch(`${server.url}/speakers/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bad-stereo', name: 'BadStereo', audioBase64: stereoWav }),
  });
  assert.equal(stereoRes.status, 400);

  const validWav = wavFromPcm(makeTonePcm(520, 1300), 16000).toString('base64');
  const validWavRes = await fetch(`${server.url}/speakers/enroll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'wav-user', name: 'Carol', role: 'member', audioBase64: validWav }),
  });
  assert.equal(validWavRes.status, 201);

  // List shows all three enrolled speakers
  const list1 = await (await fetch(`${server.url}/speakers`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  assert.equal(list1.speakers.length, 3);

  // Delete guest-1
  const delRes = await fetch(`${server.url}/speakers/guest-1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deleted, true);

  // Deleting again returns 404
  const delMissing = await fetch(`${server.url}/speakers/guest-1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(delMissing.status, 404);
});

test('review fix: corrupted speakers.json fails loudly and is never overwritten by a later enroll/delete', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'speakers.json');
  const corrupt = '{ "version": 1, "speakers": [ { "id": "owner"';
  writeFileSync(storePath, corrupt, 'utf8');

  assert.throws(
    () => new SpeakerStore(storePath),
    (err) => err instanceof Error && err.message.includes(storePath) && /not valid JSON/.test(err.message),
  );
  assert.equal(readFileSync(storePath, 'utf8'), corrupt);
  assert.deepEqual(readdirSync(dir), ['speakers.json']);

  // A missing file is still treated as an empty store.
  const fresh = new SpeakerStore(join(dir, 'missing.json'));
  assert.deepEqual(fresh.list(), []);
});

test('review fix: stdio speaker worker timeout fires and rejects with timeout (referenced timer)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lvg-spk-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let spawnCount = 0;
  const extractor = new StdioSpeakerExtractor(
    { python: 'python', script: 'speaker-worker.py', backend: 'sherpa-onnx', readyTimeoutMs: 500, timeoutMs: 80, maxQueue: 2 },
    {
      tempRoot: dir,
      launch() {
        spawnCount += 1;
        const child = new EventEmitter();
        child.pid = 88000 + spawnCount;
        child.exitCode = null;
        child.signalCode = null;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {
          if (child.exitCode !== null) return;
          child.exitCode = 1;
          queueMicrotask(() => child.emit('close', 1, 'SIGKILL'));
        };
        queueMicrotask(() => child.stdout.write(JSON.stringify({ event: 'ready', backend: 'sherpa-onnx', dim: 8 }) + '\n'));
        child.stdin.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.exit) {
              child.exitCode = 0;
              child.emit('close', 0, null);
            }
            // Otherwise never respond -> forces the extraction timeout.
          }
        });
        return child;
      },
    },
  );
  t.after(() => extractor.close());

  const started = Date.now();
  await assert.rejects(
    () => extractor.extractEmbedding(makeTonePcm(300, 1400), new AbortController().signal),
    (err) => err instanceof ProviderError && err.kind === 'timeout',
  );
  assert.ok(Date.now() - started < 5000);
  await wait(60);
  assert.ok(spawnCount >= 2, 'worker should respawn after a timeout');
  assert.deepEqual(readdirSync(dir), []);
});
