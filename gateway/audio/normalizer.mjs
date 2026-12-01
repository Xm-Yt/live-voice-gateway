import { Biquad } from './dsp.mjs';
import { OUTPUT_RATE } from './vad.mjs';

const RIFF = Buffer.from('RIFF');
const PCM_GUID = Buffer.from('0100000000001000800000aa00389b71', 'hex');
const FLOAT_GUID = Buffer.from('0300000000001000800000aa00389b71', 'hex');

export class AudioFormatError extends Error {}

function invalid(message) {
  throw new AudioFormatError(message);
}

class AudioBytes {
  constructor(source) {
    this.iterator = source[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
  }

  async next(max = 65536) {
    while (!this.buffer.length) {
      const { done, value } = await this.iterator.next();
      if (done) return null;
      this.buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
    }
    const bytes = this.buffer.subarray(0, max);
    this.buffer = this.buffer.subarray(bytes.length);
    return bytes;
  }

  async read(size, optional = false) {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const part = await this.next(size - offset);
      if (!part) {
        if (!offset && optional) return null;
        invalid('Truncated WAV header');
      }
      part.copy(bytes, offset);
      offset += part.length;
    }
    return bytes;
  }

  async *consume(size) {
    while (size > 0) {
      const part = await this.next(Math.min(size, 65536));
      if (!part) {
        if (size !== Infinity) invalid('Truncated WAV chunk');
        return;
      }
      size -= part.length;
      yield part;
    }
  }
}

function mediaFormat(sampleRate, channels, bits = 16, float = false) {
  if (
    !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000
    || !Number.isInteger(channels) || channels < 1 || channels > 8
    || !(float ? [32, 64] : [8, 16, 24, 32]).includes(bits)
  ) {
    invalid('Unsupported audio rate, channels or bit depth');
  }
  return { sampleRate, channels, bits, float, frameBytes: (channels * bits) / 8 };
}

function waveFormat(data) {
  let encoding = data.readUInt16LE(0);
  const bits = data.readUInt16LE(14);
  if (encoding === 0xfffe) {
    if (data.length < 40 || data.readUInt16LE(16) < 22 || 18 + data.readUInt16LE(16) > data.length) {
      invalid('Malformed extensible WAV format');
    }
    const subtype = data.subarray(24, 40);
    if (subtype.equals(PCM_GUID)) encoding = 1;
    else if (subtype.equals(FLOAT_GUID)) encoding = 3;
  }
  if (encoding !== 1 && encoding !== 3) invalid('Unsupported WAV encoding');
  const format = mediaFormat(data.readUInt32LE(4), data.readUInt16LE(2), bits, encoding === 3);
  if (data.readUInt16LE(12) !== format.frameBytes) invalid('WAV block alignment mismatch');
  return format;
}

async function* readWave(reader) {
  const header = await reader.read(8);
  if (header.toString('ascii', 4) !== 'WAVE') invalid('Missing WAVE signature');
  const size = header.readUInt32LE(0);
  if (size !== 0 && size !== 0xffffffff && size < 4) invalid('Invalid RIFF length');
  let remaining = size === 0 || size === 0xffffffff ? Infinity : size - 4;
  let format;
  let foundData = false;

  while (remaining > 0) {
    if (remaining < 8) invalid('Incomplete WAV chunk header');
    const chunk = await reader.read(8, remaining === Infinity);
    if (!chunk) break;
    remaining -= 8;
    const tag = chunk.toString('ascii', 0, 4);
    const length = chunk.readUInt32LE(4);
    const openData = tag === 'data' && (
      (length === 0 && (remaining === 0 || remaining === Infinity))
      || (length === 0xffffffff && remaining === Infinity)
    );
    const paddedLength = length + (length % 2);
    if (!openData && paddedLength > remaining) invalid('WAV chunk exceeds RIFF length');

    if (tag === 'fmt ') {
      if (format || length < 16 || length > 65536) invalid('Invalid WAV fmt chunk');
      format = waveFormat(await reader.read(length));
    } else if (tag === 'data') {
      if (!format) invalid('WAV data precedes fmt');
      if (!openData && length % format.frameBytes) invalid('WAV data contains a partial frame');
      foundData = true;
      for await (const bytes of reader.consume(openData ? Infinity : length)) yield { bytes, format };
      if (openData) break;
    } else {
      for await (const _ of reader.consume(length)) { /* Skip metadata. */ }
    }
    if (length % 2) await reader.read(1);
    remaining -= paddedLength;
  }
  if (!foundData) invalid('Missing WAV data chunk');
  for await (const _ of reader.consume(Infinity)) { /* Ignore bytes past RIFF. */ }
}

function sampleAt(bytes, offset, { bits, float }) {
  if (float) {
    const sample = bits === 32 ? bytes.readFloatLE(offset) : bytes.readDoubleLE(offset);
    return Number.isFinite(sample) ? Math.min(1, Math.max(-1, sample)) * 32768 : 0;
  }
  if (bits === 8) return (bytes[offset] - 128) * 256;
  if (bits === 16) return bytes.readInt16LE(offset);
  if (bits === 24) return bytes.readIntLE(offset, 3) / 256;
  return bytes.readInt32LE(offset) / 65536;
}

class PcmStream {
  constructor(format) {
    this.format = format;
    this.remainder = Buffer.alloc(0);
    this.previous = 0;
    this.inputSamples = 0;
    this.nextOutput = 0;
    this.passthrough = format.sampleRate === OUTPUT_RATE && format.channels === 1
      && format.bits === 16 && !format.float;
  }

  write(fragment) {
    const bytes = this.remainder.length ? Buffer.concat([this.remainder, fragment]) : fragment;
    const { channels, frameBytes, sampleRate } = this.format;
    const frames = Math.floor(bytes.length / frameBytes);
    this.remainder = bytes.subarray(frames * frameBytes);
    if (this.passthrough) return bytes.subarray(0, frames * frameBytes);
    const output = Buffer.allocUnsafe(2 * (Math.ceil((frames * OUTPUT_RATE) / sampleRate) + 2));
    let length = 0;
    for (let frame = 0; frame < frames; frame += 1) {
      let sample = 0;
      for (let ch = 0; ch < channels; ch += 1) {
        sample += sampleAt(bytes, frame * frameBytes + (ch * frameBytes) / channels, this.format);
      }
      sample /= channels;
      if (sampleRate > OUTPUT_RATE) {
        this.lowpass ??= new Biquad('lowpass', sampleRate, OUTPUT_RATE * 0.4, sample);
        sample = this.lowpass.push(sample);
      }
      const position = this.inputSamples++ * OUTPUT_RATE;
      while (this.nextOutput <= position) {
        const weight = 1 - (position - this.nextOutput) / OUTPUT_RATE;
        const value = this.inputSamples === 1 ? sample : this.previous + (sample - this.previous) * weight;
        length = output.writeInt16LE(Math.min(32767, Math.max(-32768, Math.round(value))), length);
        this.nextOutput += sampleRate;
      }
      this.previous = sample;
    }
    return output.subarray(0, length);
  }

  finish() {
    if (this.remainder.length) invalid('PCM contains a partial frame');
    if (this.passthrough) return Buffer.alloc(0);
    const remaining = Math.max(0, Math.ceil((this.inputSamples * OUTPUT_RATE - this.nextOutput) / this.format.sampleRate));
    const output = Buffer.alloc(remaining * 2);
    const sample = Math.min(32767, Math.max(-32768, Math.round(this.previous)));
    for (let offset = 0; offset < output.length; offset += 2) output.writeInt16LE(sample, offset);
    return output;
  }
}

async function* rawPcm(reader, first, metadata) {
  const format = mediaFormat(metadata.sampleRate ?? OUTPUT_RATE, metadata.channels ?? 1);
  yield { bytes: first, format };
  for await (const bytes of reader.consume(Infinity)) yield { bytes, format };
}

export async function* normalizeAudio(source, metadata = {}) {
  const reader = new AudioBytes(source);
  try {
    let prefix = await reader.next(4);
    if (!prefix) return;
    while (
      metadata.format !== 'pcm'
      && prefix.length < RIFF.length
      && RIFF.subarray(0, prefix.length).equals(prefix)
    ) {
      const part = await reader.next(RIFF.length - prefix.length);
      if (!part) break;
      prefix = Buffer.concat([prefix, part]);
    }
    const wav = metadata.format !== 'pcm' && prefix.equals(RIFF);
    if (metadata.format === 'wav' && !wav) invalid('Expected RIFF/WAVE audio');
    let pcm;
    for await (const { bytes, format } of wav ? readWave(reader) : rawPcm(reader, prefix, metadata)) {
      if (!pcm) {
        metadata.onFormat?.({ container: wav ? 'WAV' : 'PCM16LE', ...format });
        pcm = new PcmStream(format);
      }
      const normalized = pcm.write(bytes);
      if (normalized.length) yield normalized;
    }
    const tail = pcm?.finish();
    if (tail?.length) yield tail;
  } finally {
    await reader.iterator.return?.();
  }
}
