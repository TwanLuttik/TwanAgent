import { relativeLuminance, type CaptainAvatarColor } from "./captain-avatar.ts";

type RGB = readonly [number, number, number];

const BLACK: RGB = [0, 0, 0];
const WHITE: RGB = [255, 255, 255];

function mix(from: RGB, to: RGB, t: number): RGB {
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
}

const css = (c: RGB) => `rgb(${Math.round(c[0])} ${Math.round(c[1])} ${Math.round(c[2])})`;

/** Deepens or lifts a color until its luminance sits inside the band. Colors already inside stay as they are. */
export function fitLuminance(color: RGB, low: number, high: number): RGB {
  const now = relativeLuminance(color);
  if (now >= low && now <= high) return color;
  const darker = now > high;
  const toward = darker ? BLACK : WHITE;
  const goal = darker ? high : low;
  let near = 0;
  let far = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (near + far) / 2;
    const lum = relativeLuminance(mix(color, toward, mid));
    if (darker ? lum > goal : lum < goal) near = mid;
    else far = mid;
  }
  return mix(color, toward, far);
}

/** Custom properties that tint the header with the captain's color, fitted for both themes. */
export function captainTint(color: Pick<CaptainAvatarColor, "from" | "to">): Record<string, string> {
  const { from, to } = color;
  return {
    "--tint-a-dark": css(fitLuminance(from, 0.16, 0.34)),
    "--tint-b-dark": css(fitLuminance(to, 0.16, 0.34)),
    "--tint-a-light": css(fitLuminance(from, 0.14, 0.5)),
    "--tint-b-light": css(fitLuminance(to, 0.14, 0.5)),
    "--tint-mark-a-dark": css(fitLuminance(from, 0.2, 0.7)),
    "--tint-mark-b-dark": css(fitLuminance(to, 0.2, 0.7)),
    "--tint-mark-a-light": css(fitLuminance(from, 0.08, 0.24)),
    "--tint-mark-b-light": css(fitLuminance(to, 0.08, 0.24)),
  };
}

/** Side of one dither dot, in CSS pixels. */
export const DITHER_DOT = 2;
/** Dots across one tile. Tiles repeat sideways. */
export const DITHER_COLS = 384;

export type DitherShape = "tall" | "slim";
export const DITHER_ROWS: Record<DitherShape, number> = { tall: 88, slim: 32 };

/** Threshold of an 8x8 ordered dither, between 0 and 1. */
function bayer(x: number, y: number): number {
  let value = 0;
  for (let bit = 0; bit < 3; bit++) {
    const a = (x >> bit) & 1;
    const b = (y >> bit) & 1;
    value = (value << 2) | ((a ^ b) << 1) | b;
  }
  return (value + 0.5) / 64;
}

function phases(seed: number): number[] {
  let a = (Math.imul(Number.isFinite(seed) ? seed | 0 : 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  return Array.from({ length: 4 }, () => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return (a / 4294967296) * Math.PI * 2;
  });
}

/**
 * Alpha of each dot in a still dithered wash, row-major. It hangs from the top edge
 * and dissolves downward along waves the seed picks. The tile wraps sideways.
 */
export function ditherField(seed: number, shape: DitherShape): Uint8ClampedArray {
  const cols = DITHER_COLS;
  const rows = DITHER_ROWS[shape];
  const out = new Uint8ClampedArray(cols * rows);
  const [p, q, r, s] = phases(seed);
  const peak = shape === "tall" ? 0.62 : 0.5;
  for (let x = 0; x < cols; x++) {
    const turn = (x / cols) * Math.PI * 2;
    // Whole turns keep the tile seamless.
    const swell = Math.sin(turn * 2 + p) * 0.5 + Math.sin(turn * 5 + q) * 0.3 + Math.sin(turn * 9 + r) * 0.2;
    const reach = 0.68 + swell * 0.26;
    const weight = 0.78 + 0.22 * Math.sin(turn * 3 + s);
    for (let y = 0; y < rows; y++) {
      const down = y / rows;
      const ripple = Math.sin(turn * 7 + down * 5 + q) * 0.06;
      const fall = Math.max(0, 1 - down / reach);
      const density = Math.max(0, fall ** 1.5 * peak * weight + ripple * fall);
      const gate = bayer(x, y);
      if (density > gate) out[y * cols + x] = density > gate + 0.28 ? 255 : 170;
    }
  }
  return out;
}

const masks = new Map<string, string>();

const drawing = new Map<string, Promise<string>>();

function drawDither(seed: number, shape: DitherShape): HTMLCanvasElement | null {
  try {
    const rows = DITHER_ROWS[shape];
    const canvas = document.createElement("canvas");
    // Drawn at full size, so the mask stays crisp when scaled.
    const scale = DITHER_DOT * 2;
    canvas.width = DITHER_COLS * scale;
    canvas.height = rows * scale;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const field = ditherField(seed, shape);
      const image = ctx.createImageData(canvas.width, canvas.height);
      const data = new Uint32Array(image.data.buffer, image.data.byteOffset, image.data.length >> 2);
      // Black with alpha in the fourth byte, whatever the byte order.
      const probe = new Uint8ClampedArray([0, 0, 0, 1]);
      const unit = new Uint32Array(probe.buffer)[0];
      const width = canvas.width;
      for (let y = 0; y < rows; y++) {
        const top = y * scale * width;
        for (let x = 0; x < DITHER_COLS; x++) {
          const alpha = field[y * DITHER_COLS + x];
          if (alpha) data.fill((unit * alpha) >>> 0, top + x * scale, top + (x + 1) * scale);
        }
        for (let dy = 1; dy < scale; dy++) data.copyWithin(top + dy * width, top, top + width);
      }
      ctx.putImageData(image, 0, 0);
      return canvas;
    }
  } catch {
    // The wash stands on its own.
  }
  return null;
}

/** The dither mask when it was drawn before. */
export const knownDitherMask = (seed: number, shape: DitherShape): string | undefined => masks.get(`${shape}:${seed}`);

/** The dither as a CSS mask image, drawn once per seed off the opening frame. Empty when it can't be drawn. */
export function ditherMask(seed: number, shape: DitherShape): Promise<string> {
  const key = `${shape}:${seed}`;
  const known = masks.get(key);
  if (known !== undefined) return Promise.resolve(known);
  let job = drawing.get(key);
  if (!job) {
    job = new Promise<string>((done) => {
      setTimeout(() => {
        const canvas = drawDither(seed, shape);
        if (!canvas) return done("");
        try {
          canvas.toBlob((blob) => done(blob ? `url("${URL.createObjectURL(blob)}")` : ""), "image/png");
        } catch {
          done("");
        }
      }, 0);
    }).then((mask) => {
      drawing.delete(key);
      if (masks.size >= 12) masks.delete(masks.keys().next().value!);
      masks.set(key, mask);
      return mask;
    });
    drawing.set(key, job);
  }
  return job;
}
