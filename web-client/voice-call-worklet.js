/* Self-contained AudioWorklet for Live Voice Gateway:
 * - Dynamic sampleRate -> 16 kHz PCM16LE 20 ms mic capture with 8-byte header (48 kHz fast path + 44.1 kHz / general resampling)
 * - Continuous all-zero frames while muted so server VAD ends cleanly
 * - Local VAD for low-latency barge-in & playback sample tracking
 * - 24 kHz -> dynamic sampleRate PCM16LE playback with periodic playback:progress reporting
 */
const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;
const DEFAULT_AUDIO_RATE = 48000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (INPUT_RATE * FRAME_MS) / 1000;
const FRAME_BYTES = FRAME_SAMPLES * 2;
const MIC_HEADER_BYTES = 8; // [replyActive(u8), version=1(u8), frameSeq(u32LE), utteranceSeq(u16LE)]
const MIC_HEADER_VERSION = 1;
const PRE_ROLL_FRAMES = 6;
const START_FRAMES = 2;
const MIN_VOICED_FRAMES = 6;
const MAX_SPEECH_FRAMES = 750;
const RETAIN_SILENCE_FRAMES = 5;
const START_BUFFER_SAMPLES = 2880; // 120 ms at 24 kHz to absorb TTS/network jitter
const PROGRESS_INTERVAL_SAMPLES = 4800; // ~200 ms at 24 kHz

class Biquad {
  constructor(type, rate, corner, initial = 0) {
    const omega = (2 * Math.PI * corner) / rate;
    const cos = Math.cos(omega);
    const alpha = Math.sin(omega) / Math.SQRT2;
    const a0 = 1 + alpha;
    const high = type === 'highpass';
    this.b0 = (high ? 1 + cos : 1 - cos) / (2 * a0);
    this.b1 = (high ? -2 : 2) * this.b0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
    this.x1 = this.x2 = initial;
    this.y1 = this.y2 = high ? 0 : initial;
  }

  push(x) {
    const y = this.b0 * (x + this.x2) + this.b1 * this.x1 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class VoiceDetector {
  constructor(settings) {
    this.configure(settings || { startDb: -42, silenceMs: 440, bargeMs: 250, bandpass: false });
    this.frame = 0;
    this.silence = 0;
    this.voiced = 0;
    this.speechStart = 0;
    this.waitForSilence = false;
    this.power = 0;
  }

  configure({ startDb = -42, silenceMs = 440, bargeMs = 250, bandpass = false } = {}) {
    this.startPower = 10 ** (startDb / 10);
    this.endPower = 10 ** ((startDb - 5) / 10);
    this.endFrames = Math.ceil(silenceMs / FRAME_MS);
    this.bargeFrames = Math.max(START_FRAMES, Math.ceil(bargeMs / FRAME_MS));
    if (bandpass !== Boolean(this.bandpass)) {
      this.bandpass = bandpass
        ? [
            new Biquad('highpass', INPUT_RATE, 300),
            new Biquad('lowpass', INPUT_RATE, 3400),
          ]
        : null;
    }
    this.onset = 0;
  }

  push(pcm, replyActive = false, muted = false) {
    this.frame += 1;
    let sum = 0;
    for (let offset = 0; offset < FRAME_BYTES; offset += 2) {
      let sample = pcm.getInt16(offset, true) / 32768;
      if (this.bandpass) sample = this.bandpass[1].push(this.bandpass[0].push(sample));
      sum += sample * sample;
    }
    const power = (this.power = sum / FRAME_SAMPLES);

    if (this.waitForSilence) {
      this.silence = power < this.endPower ? this.silence + 1 : 0;
      if (this.silence >= this.endFrames) this.waitForSilence = false;
      return null;
    }

    if (!this.speechStart) {
      if (this.adaptive && !replyActive && !muted && !this.onset && power < this.startPower) {
        this.floor = .96*(this.floor ?? power)+.04*power;
      }
      // Manual onset is a lower bound. Limit noise compensation to +8 dB.
      this.gatePower = this.adaptive
        ? Math.min(this.startPower*6.31, Math.max(this.startPower,(this.floor || 0)*6.31))
        : this.startPower;
      const threshold = replyActive && this.onset ? this.endPower
        : this.gatePower * (replyActive && this.adaptive ? 1.58 : 1);
      this.onset = power >= threshold ? this.onset + 1 : 0;
      const required = replyActive ? this.bargeFrames : START_FRAMES;
      if (this.onset < required) return null;
      this.speechStart = this.frame - this.onset + 1;
      this.voiced = this.onset;
      this.silence = 0;
      return {
        type: 'start',
        frame: this.frame,
        onsetFrame: this.speechStart,
        from: Math.max(1, this.speechStart - PRE_ROLL_FRAMES),
      };
    }

    if (power >= this.endPower) {
      this.voiced += 1;
      this.silence = 0;
    } else {
      this.silence += 1;
    }
    const forced = this.frame - this.speechStart + 1 >= MAX_SPEECH_FRAMES;
    const endedBySilence = this.silence >= this.endFrames;
    if (!endedBySilence && !forced) return null;

    const event = {
      type: 'end',
      frame: this.frame,
      trimFrames: Math.max(0, this.silence - RETAIN_SILENCE_FRAMES),
      accepted: this.voiced >= MIN_VOICED_FRAMES,
      forced: forced && !endedBySilence,
    };
    this.waitForSilence = event.forced;
    this.speechStart = 0;
    this.onset = 0;
    return event;
  }
}

class VoiceDuplexProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const detectedRate = typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0
      ? sampleRate
      : DEFAULT_AUDIO_RATE;
    this.audioRate = detectedRate;
    this.fast48k = Math.abs(this.audioRate - DEFAULT_AUDIO_RATE) < 1e-3;
    this.fadeSamples = Math.max(1, Math.round(this.audioRate * 0.005));
    this.rampSamples = Math.max(1, Math.round(this.audioRate * 0.03));
    this.captureStep = this.audioRate / INPUT_RATE;
    this.captureFrac = 0;
    this.capturePrev = 0;
    this.captureHasPrev = false;
    this.captureLowpass = !this.fast48k && this.audioRate > INPUT_RATE
      ? new Biquad('lowpass', this.audioRate, INPUT_RATE * 0.45)
      : null;
    this.playStep = OUTPUT_RATE / this.audioRate;
    this.playPhase = 0;
    this.cuePhase = 0;

    this.micPacket = new ArrayBuffer(MIC_HEADER_BYTES + FRAME_BYTES);
    this.mic = new Int16Array(this.micPacket, MIC_HEADER_BYTES);
    this.micIndex = 0;
    this.micSum = 0;
    this.micCount = 0;
    this.muted = false;
    this.pendingFrame = 0;
    this.utteranceSeq = 0;
    this.lastAcceptedTurn = 0;
    this.startBufferSamples = START_BUFFER_SAMPLES;
    this.vad = null;
    this.lastOutput = 0;
    this.fadeInRemaining = 0;
    this.fadeOutRemaining = 0;
    this.fadeOutStart = 0;
    this.resetPlayback();

    this.port.onmessage = ({ data }) => {
      if (!data) return;
      if (data.type === 'cue' && this.features?.has('backchannel')) {
        this.cues ??= [];
        if (this.cues.length < 2) this.cues.push(new Int16Array(data.buffer,4));
      } else if (data.type === 'features') {
        this.features = new Set(data.features);
        if (this.vad) this.vad.adaptive = this.features.has('noise');
      } else if (data.type === 'pause' && this.turn === data.turn && !this.paused) {
        this.paused = data.candidateId;
        this.pauseStart = currentFrame;
      } else if (data.type === 'resume' && this.paused && this.turn === data.turn && data.candidateId === this.paused) {
        this.paused = 0;
        this.pendingFrame = 0;
        this.resumeFrame = currentFrame;
        this.ramp = this.rampSamples;
      } else if (data.type === 'configure') {
        if (this.vad) this.vad.configure(data.vad);
        else this.vad = new VoiceDetector(data.vad);
        const requestedBuf = Number(data.playback?.startBufferSamples);
        if (Number.isFinite(requestedBuf) && requestedBuf > 0) {
          this.startBufferSamples = Math.max(960, Math.min(7200, Math.round(requestedBuf)));
        }
      } else if (data.type === 'mute') {
        this.muted = Boolean(data.muted);
        this.cue = null;
      } else if (data.type === 'play') {
        const hasUtteranceSeq = typeof data.utteranceSeq === 'number' && data.utteranceSeq > 0;
        if (hasUtteranceSeq && data.utteranceSeq < this.utteranceSeq) {
          this.port.postMessage({ type: 'rejected', turn: data.turn, reason: 'stale_utterance' });
          return;
        }
        if (typeof data.turn === 'number' && data.turn <= this.lastAcceptedTurn) {
          this.port.postMessage({ type: 'rejected', turn: data.turn, reason: 'stale_turn' });
          return;
        }
        this.pendingFrame = 0;
        this.resetPlayback();
        this.turn = data.turn;
        if (typeof data.turn === 'number') this.lastAcceptedTurn = data.turn;
      } else if (data.type === 'discard') {
        const hasUtteranceSeq = typeof data.utteranceSeq === 'number' && data.utteranceSeq > 0;
        if (hasUtteranceSeq && data.utteranceSeq < this.utteranceSeq) return;
        if (data.turn && this.turn && data.turn !== this.turn) return;
        this.pendingFrame = 0;
        this.resetPlayback();
      } else if (data.turn && data.turn === this.turn) {
        if (data.type === 'audio') {
          const samples = new Int16Array(data.buffer, 4);
          this.queue.push(samples);
          this.buffered += samples.length;
        } else if (data.type === 'end') {
          this.ended = true;
        }
      }
    };
  }

  resetPlayback() {
    if (Math.abs(this.lastOutput) > 1e-4) {
      this.fadeOutStart = this.lastOutput;
      this.fadeOutRemaining = this.fadeSamples;
    }
    this.paused = 0;
    this.ramp = 0;
    this.resumeFrame = null;
    this.turn = 0;
    this.queue = [];
    this.buffered = 0;
    this.readIndex = 0;
    this.midpoint = false;
    this.playPhase = 0;
    this.started = false;
    this.playing = false;
    this.ended = false;
    this.underruns = 0;
    this.renderedSamples = 0;
    this.lastReportedSamples = 0;
    this.fadeInRemaining = 0;
  }

  emitMicFrame() {
    const packet = this.micPacket;
    const replyActive = Boolean(this.pendingFrame || this.turn);
    const event = this.vad.push(new DataView(packet, MIC_HEADER_BYTES), replyActive, this.muted);
    if (this.cues?.length) {
      if (event?.type === 'start') this.cueUsed = false;
      if (this.muted || replyActive || !this.vad.speechStart || !this.vad.silence) this.cue = null;
      else if (!this.cueUsed && this.vad.voiced >= 250 && this.vad.silence === 6 &&
               currentFrame - (this.lastCue ?? -Infinity) >= this.audioRate * 15) {
        this.cue = this.cues[this.utteranceSeq % this.cues.length];
        this.cueIndex = 0;
        this.cuePhase = 0;
        this.lastCue = currentFrame;
        this.cueUsed = true;
      }
    }
    let playback;
    if (event?.type === 'start') {
      this.utteranceSeq = (this.utteranceSeq + 1) & 0xffff;
      if (this.utteranceSeq === 0) this.utteranceSeq = 1;
      if (this.turn) playback = { turn: this.turn, samples: this.renderedSamples };
      this.pendingFrame = 0;
      if (this.turn && this.features?.has('recover')) {
        this.paused = this.utteranceSeq;
        this.pauseStart = currentFrame;
      } else this.resetPlayback();
    } else if (event?.type === 'end') {
      this.pendingFrame = event.accepted ? event.frame : 0;
    }
    const frame = this.vad.frame;
    const header = new DataView(packet, 0, MIC_HEADER_BYTES);
    header.setUint8(0, Number(replyActive));
    header.setUint8(1, MIC_HEADER_VERSION);
    header.setUint32(2, frame >>> 0, true);
    header.setUint16(6, this.utteranceSeq & 0xffff, true);
    const level = frame % 4 === 0 ? 10 * Math.log10(Math.max(1e-9, this.vad.power)) : undefined;
    const silent = Boolean(
      this.muted || (!this.vad.speechStart && this.vad.onset === 0 && this.vad.power < this.vad.endPower),
    );
    this.port.postMessage(
      {
        type: 'mic',
        noiseDb: this.vad.floor ? Math.round(10 * Math.log10(this.vad.floor)) : undefined,
        audioTime: currentFrame / this.audioRate,
        packet,
        frame,
        utteranceSeq: this.utteranceSeq,
        event,
        level,
        playback,
        muted: this.muted,
        silent,
      },
      [packet],
    );
    this.micPacket = new ArrayBuffer(MIC_HEADER_BYTES + FRAME_BYTES);
    this.mic = new Int16Array(this.micPacket, MIC_HEADER_BYTES);
    this.micIndex = 0;
  }

  capture(input, quantumLength) {
    if (!this.vad) return;
    if (this.fast48k) {
      for (let i = 0; i < quantumLength; i += 1) {
        this.micSum += this.muted ? 0 : (input?.[i] || 0);
        this.micCount += 1;
        if (this.micCount < 3) continue;
        const value = this.muted ? 0 : Math.max(-1, Math.min(1, this.micSum / 3));
        this.mic[this.micIndex++] = this.muted ? 0 : Math.round(value * 32767);
        this.micSum = 0;
        this.micCount = 0;
        if (this.micIndex >= FRAME_SAMPLES) this.emitMicFrame();
      }
      return;
    }

    for (let i = 0; i < quantumLength; i += 1) {
      const raw = this.muted ? 0 : (input?.[i] || 0);
      const filtered = this.captureLowpass ? this.captureLowpass.push(raw) : raw;
      if (!this.captureHasPrev) {
        this.capturePrev = filtered;
        this.captureHasPrev = true;
      }
      while (this.captureFrac <= 1) {
        const interp = this.capturePrev + (filtered - this.capturePrev) * this.captureFrac;
        const clamped = Math.max(-1, Math.min(1, interp));
        this.mic[this.micIndex++] = this.muted ? 0 : Math.round(clamped * 32767);
        if (this.micIndex >= FRAME_SAMPLES) this.emitMicFrame();
        this.captureFrac += this.captureStep;
      }
      this.captureFrac -= 1;
      this.capturePrev = filtered;
    }
  }

  play(output) {
    if (this.cue && !this.turn && !this.muted && !this.pendingFrame) {
      if (this.fast48k) {
        for (let j = 0; j < output.length && this.cueIndex < this.cue.length * 2; j += 1) {
          output[j] = this.cue[this.cueIndex++ >> 1] / 65536;
        }
        if (this.cueIndex >= this.cue.length * 2) this.cue = null;
      } else {
        for (let j = 0; j < output.length; j += 1) {
          const idx = Math.floor(this.cuePhase);
          if (idx >= this.cue.length) break;
          const frac = this.cuePhase - idx;
          const cur = this.cue[idx];
          const nxt = this.cue[idx + 1] ?? cur;
          output[j] = (cur + (nxt - cur) * frac) / 65536;
          this.cuePhase += this.playStep;
        }
        if (Math.floor(this.cuePhase) >= this.cue.length) this.cue = null;
      }
      return;
    }
    if (this.paused) {
      if (currentFrame - this.pauseStart > this.audioRate * 2) {
        this.port.postMessage({ type: 'pauseExpired', turn: this.turn });
        this.resetPlayback();
      }
      return;
    }
    let i = 0;
    if (!this.turn || !this.playing) {
      if (this.fadeOutRemaining > 0) {
        while (i < output.length && this.fadeOutRemaining > 0) {
          this.fadeOutRemaining -= 1;
          const val = this.fadeOutStart * (this.fadeOutRemaining / this.fadeSamples);
          output[i++] = val;
          this.lastOutput = val;
        }
        if (this.fadeOutRemaining === 0) this.lastOutput = 0;
      }
      if (!this.turn) return;
      if (!this.playing && (this.buffered >= this.startBufferSamples || this.ended)) {
        this.playing = true;
        this.fadeInRemaining = this.fadeSamples;
        this.fadeOutRemaining = 0;
      }
      if (!this.playing) return;
    }

    for (; i < output.length; i += 1) {
      const time = (currentFrame + i) / this.audioRate;
      if (!this.buffered) {
        if (!this.ended && this.playing && this.started) this.underruns++;
        this.playing = false;
        if (Math.abs(this.lastOutput) > 1e-4) {
          this.fadeOutStart = this.lastOutput;
          this.fadeOutRemaining = this.fadeSamples;
          while (i < output.length && this.fadeOutRemaining > 0) {
            this.fadeOutRemaining -= 1;
            const val = this.fadeOutStart * (this.fadeOutRemaining / this.fadeSamples);
            output[i++] = val;
            this.lastOutput = val;
          }
          if (this.fadeOutRemaining === 0) this.lastOutput = 0;
        }
        if (this.ended) {
          if (this.features?.has('buffer') && this.started) {
            this.stable = this.underruns ? 0 : (this.stable || 0) + 1;
            const delta = this.underruns ? 960 : this.stable >= 3 ? -480 : 0;
            if (delta) this.stable = 0;
            this.startBufferSamples = Math.min(5760, Math.max(1920, this.startBufferSamples + delta));
          }
          this.port.postMessage({ type: 'drained', turn: this.turn, samples: this.renderedSamples, underruns: this.underruns, queuedMs: 0, audioTime: time });
          this.pendingFrame = 0;
          this.resetPlayback();
        }
        break;
      }
      if (!this.started) {
        this.started = true;
        this.port.postMessage({ type: 'first', turn: this.turn, audioTime: time });
      }

      const head = this.queue[0];
      const sample = head[this.readIndex];
      let val;
      if (this.fast48k) {
        if (this.midpoint) {
          const next = head[this.readIndex + 1] ?? this.queue[1]?.[0] ?? sample;
          val = (sample + next) / 65536;
          this.renderedSamples += 1;
          this.buffered -= 1;
          this.readIndex += 1;
          if (this.readIndex === head.length) {
            this.queue.shift();
            this.readIndex = 0;
          }
          if (this.renderedSamples - this.lastReportedSamples >= PROGRESS_INTERVAL_SAMPLES) {
            this.lastReportedSamples = this.renderedSamples;
            this.port.postMessage({ type: 'progress', underruns: this.underruns, queuedMs: this.buffered / 24, turn: this.turn, samples: this.renderedSamples });
          }
        } else {
          val = sample / 32768;
        }
        this.midpoint = !this.midpoint;
      } else {
        const next = head[this.readIndex + 1] ?? this.queue[1]?.[0] ?? sample;
        val = (sample + (next - sample) * this.playPhase) / 32768;
        this.playPhase += this.playStep;
        while (this.playPhase >= 1 && this.buffered > 0) {
          this.playPhase -= 1;
          this.renderedSamples += 1;
          this.buffered -= 1;
          this.readIndex += 1;
          if (this.readIndex === this.queue[0].length) {
            this.queue.shift();
            this.readIndex = 0;
          }
          if (this.renderedSamples - this.lastReportedSamples >= PROGRESS_INTERVAL_SAMPLES) {
            this.lastReportedSamples = this.renderedSamples;
            this.port.postMessage({ type: 'progress', underruns: this.underruns, queuedMs: this.buffered / 24, turn: this.turn, samples: this.renderedSamples });
          }
        }
      }
      if (this.fadeInRemaining > 0) {
        val *= 1 - this.fadeInRemaining / this.fadeSamples;
        this.fadeInRemaining -= 1;
      }
      if (this.resumeFrame != null) {
        this.port.postMessage({ type: 'resumed', turn: this.turn, ms: (currentFrame + i - this.resumeFrame) * 1000 / this.audioRate });
        this.resumeFrame = null;
      }
      if (this.ramp > 0) val *= 1 - this.ramp-- / this.rampSamples;
      output[i] = val;
      this.lastOutput = val;
    }
  }

  process(inputs, outputs) {
    const output = outputs[0]?.[0];
    if (!output) return true;
    this.capture(inputs[0]?.[0], output.length);
    this.play(output);
    return true;
  }
}

registerProcessor('voice-duplex-processor', VoiceDuplexProcessor);
