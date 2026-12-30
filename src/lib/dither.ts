/** Ordered-dither gradient for the background of a blank chat. One pixel per dither cell. */

const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44, 4, 36, 14, 46, 6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47, 7, 39, 13, 45, 5, 37,
  63, 31, 55, 23, 61, 29, 53, 21,
];

/** Cells between samples of the field. The field is smooth, so sampling it sparsely is enough. */
const STEP = 4;

export type Rgb = [number, number, number];
export type DitherPalette = { low: Rgb; high: Rgb; alpha: number };

export function bayer(x: number, y: number): number {
  return (BAYER[((y & 7) << 3) | (x & 7)] + 0.5) / 64;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (v: number) => {
  const t = clamp01(v);
  return t * t * (3 - 2 * t);
};

function hash(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smooth(x - ix);
  const fy = smooth(y - iy);
  const a = hash(ix, iy);
  const b = hash(ix + 1, iy);
  const c = hash(ix, iy + 1);
  const d = hash(ix + 1, iy + 1);
  return a + (b - a) * fx + (c - a + (a - b - c + d) * fx) * fy;
}

/**
 * Brightness from 0 to 1. `u` and `v` run 0..1 across and down the frame,
 * `aspect` is width over height, and `t` is seconds.
 * The field is empty at the top and thickens toward the bottom, so the fade lives in the dots.
 */
export function ditherField(u: number, v: number, aspect: number, t: number): number {
  if (v < 0.3) return 0;
  const x = (u - 0.5) * aspect;
  const side = Math.min(1, Math.abs(u - 0.5) * 2);
  const warp = noise(x * 1.3 + t * 0.05, v * 1.6 + t * 0.035) - 0.5;
  // The crest dips under the composer and climbs at the sides.
  const crest = 0.7 - side * side * 0.15 + 0.05 * Math.sin(x * 3.1 + t * 0.16) + warp * 0.16;
  const ramp = smooth((v - (crest - 0.24)) / 0.62);
  if (ramp <= 0) return 0;
  const ribbon = 0.5 + 0.5 * Math.sin((v + warp * 0.5) * 11 - x * 1.7 + t * 0.22);
  const cloud = noise(x * 2.6 + warp * 1.5 - t * 0.06, v * 4.2 + warp);
  // A bright lip along the crest gives the wave an edge.
  const lip = Math.exp(-(((v - crest) / 0.05) ** 2)) * 0.22;
  const body = ramp * (0.3 + 0.42 * cloud + 0.22 * ribbon);
  return clamp01(body + lip * (0.5 + cloud));
}

function pack([r, g, b]: Rgb, alpha: number): number {
  return ((Math.round(alpha * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

const SHADES = 24;

/** Lit cells blend from `low` to `high` and gain opacity as the field brightens. */
export function ditherShades({ low, high, alpha }: DitherPalette): Uint32Array {
  const out = new Uint32Array(SHADES);
  for (let i = 0; i < SHADES; i++) {
    const k = i / (SHADES - 1);
    const mix = low.map((c, j) => Math.round(c + (high[j] - c) * k)) as Rgb;
    out[i] = pack(mix, alpha * (0.35 + 0.65 * k));
  }
  return out;
}

export function createDither(width: number, height: number) {
  const aspect = width / Math.max(1, height);
  const cols = Math.ceil(width / STEP) + 1;
  const rows = Math.ceil(height / STEP) + 1;
  const grid = new Float32Array(cols * rows);
  const first = Math.floor((height * 0.3) / STEP);
  /** Densest coverage. A few gaps keep the pattern readable in the brightest part. */
  const peak = 0.9;

  return (pixels: Uint32Array, shades: Uint32Array, t: number) => {
    for (let r = first; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        grid[r * cols + c] = ditherField((c * STEP) / width, (r * STEP) / height, aspect, t);
      }
    }
    for (let y = first * STEP; y < height; y++) {
      const r = (y / STEP) | 0;
      const fy = (y - r * STEP) / STEP;
      const top = r * cols;
      const row = y * width;
      const bits = (y & 7) << 3;
      for (let x = 0; x < width; x++) {
        const c = (x / STEP) | 0;
        const fx = (x - c * STEP) / STEP;
        const i = top + c;
        const a = grid[i] + (grid[i + 1] - grid[i]) * fx;
        const b = grid[i + cols] + (grid[i + cols + 1] - grid[i + cols]) * fx;
        const value = a + (b - a) * fy;
        pixels[row + x] = value * peak > (BAYER[bits | (x & 7)] + 0.5) / 64 ? shades[Math.floor(value * (SHADES - 1))] : 0;
      }
    }
  };
}
