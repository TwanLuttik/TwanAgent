const clamp = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0);

/**
 * Turns decibels into a 0–1 loudness. The floor follows the room's background
 * noise and the ceiling follows the speaker, so quiet and loud voices both fill the bars.
 */
export class LevelMeter {
  private floor: number;
  private ceil: number;
  private low: number;
  private high: number;

  constructor(low = -50, high = -12) {
    this.low = low;
    this.high = high;
    this.floor = low;
    this.ceil = high;
  }

  push(db: number): number {
    if (!Number.isFinite(db)) return 0;
    const v = Math.max(this.low - 20, Math.min(0, db));
    // Down at once, up slowly, and never so high that speech counts as noise.
    if (v < this.floor) this.floor += (v - this.floor) * 0.5;
    else this.floor += (v - this.floor) * 0.012;
    this.floor = Math.max(this.low - 8, Math.min(this.low + 14, this.floor));
    if (v > this.ceil) this.ceil += (v - this.ceil) * 0.4;
    else this.ceil += (this.high - this.ceil) * 0.004;
    const gate = this.floor + 6;
    const span = Math.max(18, this.ceil - gate);
    return Math.pow(clamp((v - gate) / span), 0.8);
  }
}

/** expo-speech-recognition reports -2…10 for -60…0 dBFS on iOS. */
export const iosDb = (value: number) => ((value + 2) / 12) * 60 - 60;
/** Android reports roughly -2…10, where below 0 is silence. */
export const androidLevel = (value: number) => clamp((value - 1) / 8);
