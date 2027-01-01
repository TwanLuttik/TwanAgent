/** Audio helpers for dictation, free of browser APIs. */

export const SPEECH_RATE = 16_000;

export function joinChunks(chunks: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Bring audio down to the rate the model reads. Each output sample averages the span it covers. */
export function downsample(samples: Float32Array, from: number, to = SPEECH_RATE): Float32Array {
  if (!(from > to) || !samples.length) return samples;
  const scale = from / to;
  const out = new Float32Array(Math.floor(samples.length / scale));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * scale);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * scale)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j]!;
    out[i] = sum / (end - start);
  }
  return out;
}

/** `downsample` across chunks, handing out about `ms` of 16 kHz audio at a time. */
export class PcmStream {
  private held: Float32Array = new Float32Array(0);
  private out: Float32Array[] = [];
  private size = 0;
  private readonly from: number;
  private readonly batch: number;
  private readonly emit: (samples: Float32Array) => void;

  constructor(from: number, emit: (samples: Float32Array) => void, ms = 200) {
    this.from = from;
    this.emit = emit;
    this.batch = Math.round((SPEECH_RATE * ms) / 1000);
  }

  push(chunk: Float32Array) {
    const input = this.held.length ? joinChunks([this.held, chunk]) : chunk;
    // Cut where input and output line up, so no sample drifts between chunks.
    const scale = this.from / SPEECH_RATE;
    const made = Math.floor(input.length / scale);
    const used = Math.min(input.length, Math.round(made * scale));
    if (made > 0) {
      const piece = scale === 1 ? input.slice(0, used) : downsample(input.subarray(0, Math.max(used, Math.ceil(made * scale))), this.from).subarray(0, made);
      this.out.push(piece);
      this.size += piece.length;
      this.held = input.slice(used);
    } else {
      this.held = input;
    }
    if (this.size >= this.batch) this.flush();
  }

  flush() {
    if (!this.size) return;
    const samples = joinChunks(this.out);
    this.out = [];
    this.size = 0;
    this.emit(samples);
  }
}

/** One length byte, the stream id, then 16-bit little-endian samples. */
export function encodePush(id: string, samples: Float32Array): Uint8Array {
  const name = new TextEncoder().encode(id);
  const head = 1 + name.length;
  const body = new Uint8Array(head + samples.length * 2);
  body[0] = name.length;
  body.set(name, 1);
  const view = new DataView(body.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(head + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return body;
}

export function loudness(samples: ArrayLike<number>): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / samples.length);
}

/** Below this the clip holds no sound at all. */
const SILENT_RMS = 0.0015;

/** True when some 20 ms stretch of the clip is louder than silence. */
export function hasSound(samples: Float32Array, rate: number): boolean {
  const frame = Math.max(1, Math.round(rate / 50));
  for (let i = 0; i < samples.length; i += frame) {
    if (loudness(samples.subarray(i, i + frame)) >= SILENT_RMS) return true;
  }
  return false;
}

export type MicQuality = "silent" | "quiet" | "good" | "loud";

/** How well a recording suits dictation, judged on its louder moments. */
export function micQuality(clip: Float32Array, rate: number): MicQuality {
  // Microphones often pop when they open.
  const samples = clip.length > rate ? clip.subarray(Math.round(rate * 0.15)) : clip;
  const frame = Math.max(1, Math.round(rate / 50));
  const levels: number[] = [];
  let clipped = 0;
  for (let i = 0; i + frame <= samples.length; i += frame) levels.push(loudness(samples.subarray(i, i + frame)));
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]!) > 0.98) clipped++;
  if (!levels.length) return "silent";
  levels.sort((a, b) => a - b);
  const loud = levels[Math.floor((levels.length - 1) * 0.95)]!;
  if (loud < SILENT_RMS * 2) return "silent";
  if (clipped > samples.length * 0.005 || loud > 0.5) return "loud";
  return loud < 0.012 ? "quiet" : "good";
}

/**
 * Notices when the speaker has finished. It learns the room's noise floor and
 * only ends a recording after some speech was heard.
 */
export class SilenceWatch {
  private floor = Infinity;
  private spoken = 0;
  private quiet = 0;
  private readonly limit: number;

  constructor(limitMs: number) {
    this.limit = limitMs;
  }

  get heard(): boolean {
    return this.spoken >= 300;
  }

  /** Feed the loudness of `ms` of audio. True once the pause is long enough. */
  push(rms: number, ms: number): boolean {
    // The floor drops at once and creeps up, so steady noise stops counting as speech.
    this.floor = rms < this.floor ? rms : this.floor + (rms - this.floor) * Math.min(1, ms / 20_000);
    const speaking = rms > Math.max(0.006, Math.min(this.floor, 0.012) * 3);
    if (speaking) {
      this.spoken += ms;
      this.quiet = 0;
    } else {
      this.quiet += ms;
    }
    return this.limit > 0 && this.heard && this.quiet >= this.limit;
  }
}

/** Plain words for a failed `getUserMedia`. */
export function micErrorText(err: unknown): string {
  const name = (err as { name?: string } | null)?.name ?? "";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found. Connect one and try again.";
  if (name === "NotReadableError" || name === "AbortError") return "The microphone is busy or unavailable. Close other apps using it and try again.";
  return "Allow microphone access for TwanAgent in your system settings.";
}
