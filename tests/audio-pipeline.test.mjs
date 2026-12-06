import test from 'node:test';
import assert from 'node:assert/strict';
import { Biquad } from '../gateway/audio/dsp.mjs';
import { AudioFormatError, normalizeAudio } from '../gateway/audio/normalizer.mjs';
import { Segmenter } from '../gateway/audio/segmenter.mjs';
import {
  FRAME_BYTES,
  FRAME_SAMPLES,
  OUTPUT_RATE,
  VAD_SETTINGS,
  VoiceDetector,
  validVadSettings,
} from '../gateway/audio/vad.mjs';

function makeWavBuffer({ sampleRate = 48000, channels = 2, bits = 16, frames = 480 } = {}) {
  const frameBytes = (channels * bits) / 8;
  const dataSize = frames * frameBytes;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * frameBytes, 28);
  buf.writeUInt16LE(frameBytes, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(val, 44 + i * frameBytes + ch * 2);
    }
  }
  return buf;
}

async function* toAsync(chunks) {
  for (const chunk of chunks) yield chunk;
}

function makePcmFrame(amplitude) {
  const buf = Buffer.alloc(FRAME_BYTES);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < FRAME_SAMPLES; i += 1) {
    view.setInt16(i * 2, amplitude, true);
  }
  return view;
}

test('Biquad filters DC on highpass and preserves DC on lowpass', () => {
  const hp = new Biquad('highpass', 16000, 300, 0);
  const lp = new Biquad('lowpass', 16000, 3400, 1);

  let hpOut = 0;
  let lpOut = 0;
  for (let i = 0; i < 400; i += 1) {
    hpOut = hp.push(1);
    lpOut = lp.push(1);
  }
  assert.ok(Math.abs(hpOut) < 0.01);
  assert.ok(Math.abs(lpOut - 1) < 0.01);
});

test('normalizeAudio passes through 24kHz mono PCM16LE', async () => {
  const input = Buffer.alloc(480);
  input.writeInt16LE(1234, 0);
  input.writeInt16LE(-4321, 478);

  let seenFormat = null;
  const chunks = [];
  for await (const chunk of normalizeAudio(toAsync([input]), {
    format: 'pcm',
    sampleRate: OUTPUT_RATE,
    channels: 1,
    onFormat: (f) => { seenFormat = f; },
  })) {
    chunks.push(chunk);
  }

  assert.equal(seenFormat?.container, 'PCM16LE');
  assert.equal(seenFormat?.sampleRate, OUTPUT_RATE);
  const out = Buffer.concat(chunks);
  assert.deepEqual(out, input);
});

test('normalizeAudio downsamples stereo 48kHz WAV to 24kHz mono PCM16LE', async () => {
  const wav = makeWavBuffer({ sampleRate: 48000, channels: 2, frames: 480 });
  let seenFormat = null;
  const chunks = [];
  // Split into small fragments to verify streaming chunk assembly
  const fragments = [wav.subarray(0, 20), wav.subarray(20, 90), wav.subarray(90)];
  for await (const chunk of normalizeAudio(toAsync(fragments), {
    format: 'auto',
    onFormat: (f) => { seenFormat = f; },
  })) {
    chunks.push(chunk);
  }

  assert.equal(seenFormat?.container, 'WAV');
  assert.equal(seenFormat?.sampleRate, 48000);
  assert.equal(seenFormat?.channels, 2);
  const out = Buffer.concat(chunks);
  assert.equal(out.length % 2, 0);
  // 480 frames @ 48kHz => ~240 samples @ 24kHz => ~480 bytes
  assert.ok(out.length >= 470 && out.length <= 490);
});

test('normalizeAudio rejects invalid WAV input with AudioFormatError', async () => {
  await assert.rejects(async () => {
    for await (const _ of normalizeAudio(toAsync([Buffer.from('NOT_WAV_DATA')]), { format: 'wav' })) {
      // consume
    }
  }, AudioFormatError);
});

test('Segmenter strips Markdown/emojis, respects minFirstLetters, and flushes cleanly', () => {
  const seg = new Segmenter({ minFirstLetters: 6, firstLimit: 40 });
  // Too short for first pause to split before 6 letters
  assert.deepEqual(seg.push('Hi, '), []);
  // Markdown link, bold, emoji, and code fence should be cleaned
  const firstBatch = seg.push('**welcome** to [Live](https://example.com) 🎉! Next sentence.');
  assert.ok(firstBatch.length >= 1);
  assert.ok(!firstBatch[0].includes('**'));
  assert.ok(!firstBatch[0].includes('https://example.com'));
  assert.ok(!firstBatch[0].includes('🎉'));

  const tail = seg.push('```js\nconst x = 1;\n```\nDr. Smith paid 1,000 dollars.', true);
  const combined = [...firstBatch, ...tail].join(' ');
  assert.ok(!combined.includes('const x = 1'));
  assert.ok(combined.includes('Dr. Smith paid 1,000 dollars.'));
});

test('validVadSettings validates bounds and types', () => {
  assert.equal(validVadSettings({
    startDb: VAD_SETTINGS.startDb.initial,
    silenceMs: VAD_SETTINGS.silenceMs.initial,
    bargeMs: VAD_SETTINGS.bargeMs.initial,
    bandpass: false,
  }), true);
  assert.equal(validVadSettings({ startDb: -99, silenceMs: 440, bargeMs: 250 }), false);
  assert.equal(validVadSettings({ startDb: -42.5, silenceMs: 440, bargeMs: 250 }), false);
  assert.equal(validVadSettings({ startDb: -42, silenceMs: 440, bargeMs: 250, bandpass: '1' }), false);
});

test('VoiceDetector detects speech start/end, rejects short blips, and enforces bargeMs', () => {
  const vad = new VoiceDetector({ startDb: -40, silenceMs: 160, bargeMs: 200, bandpass: false });
  const loud = makePcmFrame(8000);
  const silent = makePcmFrame(0);

  // Short 2-frame blip -> starts on frame 2, ends after 8 silent frames with accepted=false
  assert.equal(vad.push(loud, false), null);
  const blipStart = vad.push(loud, false);
  assert.equal(blipStart?.type, 'start');
  let blipEnd = null;
  for (let i = 0; i < 10; i += 1) {
    blipEnd = vad.push(silent, false) ?? blipEnd;
  }
  assert.equal(blipEnd?.type, 'end');
  assert.equal(blipEnd?.accepted, false);

  // Valid utterance (>= 6 voiced frames) -> accepted=true
  vad.reset();
  let startEvt = null;
  for (let i = 0; i < 8; i += 1) {
    startEvt = vad.push(loud, false) ?? startEvt;
  }
  assert.equal(startEvt?.type, 'start');
  let endEvt = null;
  for (let i = 0; i < 10; i += 1) {
    endEvt = vad.push(silent, false) ?? endEvt;
  }
  assert.equal(endEvt?.type, 'end');
  assert.equal(endEvt?.accepted, true);

  // Barge-in requires ceil(200 / 20) = 10 frames when replyActive=true
  vad.reset();
  for (let i = 0; i < 9; i += 1) {
    assert.equal(vad.push(loud, true), null);
  }
  const bargeStart = vad.push(loud, true);
  assert.equal(bargeStart?.type, 'start');
});
