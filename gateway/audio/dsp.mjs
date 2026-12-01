// Second-order Butterworth stage at the supplied -3 dB corner.
export class Biquad {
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
