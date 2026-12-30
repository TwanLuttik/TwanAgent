/** 18×18 logical pixels. Drawn at 2× so the avatar stays on whole pixels. */
export const CAPTAIN_AVATAR_SIZE = 18;

/** One step of the wave. Twelve frames is a full turn. */
export const CAPTAIN_AVATAR_FRAMES = 12;

const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

export type CaptainAvatarType = "wave" | "rings" | "crest" | "spark";

export const CAPTAIN_AVATAR_TYPES: CaptainAvatarType[] = ["wave", "rings", "crest", "spark"];

type RGB = readonly [number, number, number];

/** A fill. When `from` and `to` differ, the mark fades from one to the other. */
export type CaptainAvatarColor = {
  id: string;
  name: string;
  from: RGB;
  to: RGB;
};

export const CAPTAIN_AVATAR_COLORS: readonly CaptainAvatarColor[] = [
  { id: "blue", name: "Blue", from: [52, 107, 241], to: [52, 107, 241] },
  { id: "violet", name: "Violet", from: [124, 92, 255], to: [124, 92, 255] },
  { id: "rose", name: "Rose", from: [232, 84, 138], to: [232, 84, 138] },
  { id: "amber", name: "Amber", from: [232, 160, 48], to: [232, 160, 48] },
  { id: "green", name: "Green", from: [46, 168, 112], to: [46, 168, 112] },
  { id: "cyan", name: "Cyan", from: [38, 176, 196], to: [38, 176, 196] },
  { id: "tide", name: "Tide", from: [52, 107, 241], to: [46, 196, 182] },
  { id: "dusk", name: "Dusk", from: [124, 92, 255], to: [232, 84, 138] },
  { id: "flare", name: "Flare", from: [255, 112, 64], to: [255, 208, 72] },
  { id: "aurora", name: "Aurora", from: [64, 196, 168], to: [92, 124, 255] },
];

const COLOR_BY_ID = new Map(CAPTAIN_AVATAR_COLORS.map((color) => [color.id, color]));

/** Unknown ids fall back to blue, so an old captain still has a mark. */
export function captainAvatarColor(id: string | undefined): CaptainAvatarColor {
  return COLOR_BY_ID.get(id ?? "") ?? CAPTAIN_AVATAR_COLORS[0];
}

/** CSS background for a color chip. A solid is one color. A gradient runs corner to corner. */
export function captainAvatarSwatch(color: CaptainAvatarColor): string {
  const from = rgb(color.from);
  const to = rgb(color.to);
  if (from === to) return from;
  return `linear-gradient(135deg, ${from}, ${to})`;
}

/**
 * The paint for one dither dot. Level 1 is the fill, 2 the light crest, 3 the dark gap.
 * A gradient shifts the fill from `from` to `to` across the circle.
 */
export function captainAvatarInk(
  color: CaptainAvatarColor,
  x: number,
  y: number,
  level: number,
): [number, number, number, number] | null {
  if (level !== 1 && level !== 2 && level !== 3) return null;
  const span = CAPTAIN_AVATAR_SIZE * 2 - 2;
  const t = span <= 0 ? 0 : (x + y) / span;
  const base = mix(color.from, color.to, t);
  if (level === 3) return [...mix(base, [14, 16, 22], 0.72), 255];
  if (level === 2) return [...mix(base, [236, 240, 255], 0.55), 255];
  return [...base, 255];
}

/** WCAG relative luminance. */
export function relativeLuminance(color: RGB): number {
  const [r, g, b] = color.map((part) => {
    const c = part / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The fill behind your messages to this captain. Light colors deepen until white text reads on them. */
export function captainBubbleFill(color: CaptainAvatarColor): [number, number, number] {
  const base = mix(color.from, color.to, 0.3);
  let fill = base;
  // 0.183 keeps white text at 4.5:1.
  for (let step = 1; step <= 50 && relativeLuminance(fill) > 0.183; step++) {
    fill = mix(base, [0, 0, 0], step * 0.02);
  }
  return [fill[0], fill[1], fill[2]];
}

function rgb(color: RGB): string {
  return `rgb(${color[0]} ${color[1]} ${color[2]})`;
}

function mix(from: RGB, to: RGB, t: number): RGB {
  const u = Math.min(1, Math.max(0, t));
  return [
    Math.round(from[0] + (to[0] - from[0]) * u),
    Math.round(from[1] + (to[1] - from[1]) * u),
    Math.round(from[2] + (to[2] - from[2]) * u),
  ];
}

const frameCache = new Map<string, Uint8Array[]>();

/**
 * Ordered-dither frames of a circle. The type picks the pattern.
 * A seed picks a variation of that pattern. The default wave is the original mark.
 * Each frame is row-major: 0 empty, 1 accent, 2 highlight, 3 disc.
 */
export function captainAvatarFrames(type: CaptainAvatarType = "wave", seed = 0): Uint8Array[] {
  const safeSeed = Number.isFinite(seed) ? Math.trunc(seed) : 0;
  const key = `${type}:${safeSeed}`;
  const cached = frameCache.get(key);
  if (cached) return cached;
  const size = CAPTAIN_AVATAR_SIZE;
  const center = (size - 1) / 2;
  const radius = size / 2 - 0.35;
  const frames: Uint8Array[] = [];
  for (let frame = 0; frame < CAPTAIN_AVATAR_FRAMES; frame++) {
    const phase = (frame / CAPTAIN_AVATAR_FRAMES) * Math.PI * 2;
    const pixels = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = x - center;
        const dy = y - center;
        const dist = Math.hypot(dx, dy);
        if (dist > radius) continue;
        if (radius - dist < 0.9) {
          pixels[y * size + x] = 2;
          continue;
        }
        const shade = avatarShade(type, x, y, dist, phase, safeSeed);
        const threshold = (BAYER[y % 4][x % 4] + 0.5) / 16;
        if (shade <= threshold) {
          pixels[y * size + x] = 3;
          continue;
        }
        pixels[y * size + x] = shade > threshold + 0.34 ? 2 : 1;
      }
    }
    frames.push(pixels);
  }
  frameCache.set(key, frames);
  return frames;
}

function avatarShade(
  type: CaptainAvatarType,
  x: number,
  y: number,
  dist: number,
  phase: number,
  seed: number,
): number {
  if (type === "rings") {
    const gap = 1.05 + (Math.abs(seed) % 4) * 0.22;
    return 0.5 + Math.sin(dist * gap - phase + seed * 0.17) * 0.46;
  }
  if (type === "crest") {
    const bands = 0.5 + (Math.abs(seed) % 3) * 0.22;
    return 0.5 + Math.sin(y * bands + phase + seed * 0.13) * 0.48;
  }
  if (type === "spark") {
    const center = (CAPTAIN_AVATAR_SIZE - 1) / 2;
    let light = 0.16;
    for (let i = 0; i < 3; i++) {
      const spin = phase + i * 2.1 + (Math.abs(seed) % 9) * 0.4;
      const reach = 2.2 + ((Math.abs(seed) + i) % 3);
      const px = center + Math.cos(spin) * reach;
      const py = center + Math.sin(spin * 1.3 + seed) * reach;
      const near = Math.hypot(x - px, y - py);
      light += Math.max(0, 1 - near / 3.1) * 0.9;
    }
    return light;
  }
  const wobble = seed === 0 ? 0 : ((Math.abs(seed) % 5) - 2) * 0.06;
  const travel = Math.sin(y * (0.82 + wobble) + x * 0.18 - phase + seed * 0.2);
  const ripple = Math.sin(dist * (1.15 + wobble) - phase);
  return 0.58 + travel * 0.22 + ripple * 0.12;
}

export const captainAvatar = captainAvatarFrames();
