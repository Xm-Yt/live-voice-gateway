import { Biquad } from './dsp.mjs';

export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (INPUT_RATE * FRAME_MS) / 1000;
export const FRAME_BYTES = FRAME_SAMPLES * 2;
export const MIC_HEADER_BYTES = 2;
export const PRE_ROLL_FRAMES = 6;
export const VAD_SETTINGS = {
  startDb: { initial: -42, min: -75, max: -10 },
  silenceMs: { initial: 440, min: 160, max: 2000 },
  bargeMs: { initial: 250, min: 40, max: 1000 },
};
const START_FRAMES = 2;
export const MAX_ONSET_FRAMES = Math.ceil(VAD_SETTINGS.bargeMs.max / FRAME_MS);
const MIN_VOICED_FRAMES = 6;
const MAX_SPEECH_FRAMES = 750;
const RETAIN_SILENCE_FRAMES = 5;

export function validVadSettings(settings) {
  return Boolean(
    settings
    && (settings.bandpass === undefined || typeof settings.bandpass === 'boolean')
    && Object.entries(VAD_SETTINGS).every(
      ([key, limits]) => Number.isInteger(settings[key]) && settings[key] >= limits.min && settings[key] <= limits.max,
    ),
  );
}

export class VoiceDetector {
  constructor(settings) {
    this.configure(settings);
    this.frame = 0;
    this.silence = 0;
    this.voiced = 0;
    this.speechStart = 0;
    this.waitForSilence = false;
  }

  configure({ startDb, silenceMs, bargeMs, bandpass = false }) {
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

  reset() {
    this.silence = 0;
    this.voiced = 0;
    this.speechStart = 0;
    this.onset = 0;
    this.waitForSilence = false;
  }

  // neuralVoiced (optional boolean) replaces the energy decision when a neural VAD scored the frame.
  push(pcm, replyActive = false, neuralVoiced = undefined) {
    this.frame += 1;
    let sum = 0;
    for (let offset = 0; offset < FRAME_BYTES; offset += 2) {
      let sample = pcm.getInt16(offset, true) / 32768;
      if (this.bandpass) sample = this.bandpass[1].push(this.bandpass[0].push(sample));
      sum += sample * sample;
    }
    const power = (this.power = sum / FRAME_SAMPLES);

    const neural = typeof neuralVoiced === 'boolean';

    if (this.waitForSilence) {
      const quiet = neural ? !neuralVoiced : power < this.endPower;
      this.silence = quiet ? this.silence + 1 : 0;
      if (this.silence >= this.endFrames) this.waitForSilence = false;
      return null;
    }

    if (!this.speechStart) {
      if (this.adaptive && !replyActive && !this.onset && power < this.startPower) {
        this.floor = .96*(this.floor ?? power)+.04*power;
      }
      // Manual onset is a lower bound. Limit noise compensation to +8 dB.
      this.gatePower = this.adaptive
        ? Math.min(this.startPower*6.31, Math.max(this.startPower,(this.floor || 0)*6.31))
        : this.startPower;
      const threshold = replyActive && this.onset ? this.endPower
        : this.gatePower * (replyActive && this.adaptive ? 1.58 : 1);
      const voiced = neural ? neuralVoiced : power >= threshold;
      this.onset = voiced ? this.onset + 1 : 0;
      const required = replyActive ? this.bargeFrames : START_FRAMES;
      if (this.onset < required) return null;
      this.speechStart = this.frame - this.onset + 1;
      this.voiced = this.onset;
      this.silence = 0;
      return {
        type: 'start',
        frame: this.frame,
        from: Math.max(1, this.speechStart - PRE_ROLL_FRAMES),
      };
    }

    const voiced = neural ? neuralVoiced : power >= this.endPower;
    if (voiced) {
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
