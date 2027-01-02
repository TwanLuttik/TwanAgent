// Adapted from the desktop's captain-tint.ts.
import { captainAvatarColor, captainBubbleFill, CAPTAIN_AVATAR_COLORS, relativeLuminance, type CaptainAvatarColor } from "./avatar.ts";

export type RGB = readonly [number, number, number];

const BLACK: RGB = [0, 0, 0];
const WHITE: RGB = [255, 255, 255];

export function mix(from: RGB, to: RGB, t: number): RGB {
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
}

export const css = (c: RGB, a = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;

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

export function parseHex(v: string): RGB | null {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(v.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** The wire carries one hex color. A known palette start keeps its desktop gradient. */
export function colorOf(v: string): CaptainAvatarColor {
  const rgb = parseHex(v);
  if (!rgb) return captainAvatarColor(v);
  const known = CAPTAIN_AVATAR_COLORS.find((c) => c.from.every((x, i) => x === rgb[i]));
  return known ?? { id: v, name: v, from: rgb, to: rgb };
}

export type Tint = { a: RGB; b: RGB; mark: string; markRgb: RGB; bubble: string; color: CaptainAvatarColor };

const tints = new Map<string, Tint>();
/** A captain's palette name wins over its hex color, so gradients that share a start stay apart. */
export function tintOf(of: string | { color: string; color_id?: string }): Tint {
  const v = typeof of === "string" ? of : of.color_id && CAPTAIN_AVATAR_COLORS.some((c) => c.id === of.color_id) ? of.color_id : of.color;
  let t = tints.get(v);
  if (!t) {
    const color = colorOf(v);
    const markRgb = fitLuminance(color.from, 0.3, 0.7);
    t = { a: fitLuminance(color.from, 0.16, 0.34), b: fitLuminance(color.to, 0.16, 0.34), mark: css(markRgb), markRgb, bubble: css(captainBubbleFill(color)), color };
    tints.set(v, t);
  }
  return t;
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
