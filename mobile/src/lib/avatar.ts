// Copied from the desktop app so captains look the same on both.

/** Logical pixels per side. */
export const CAPTAIN_AVATAR_SIZE = 32;

/** Frames in one loop of the glisten. */
export const CAPTAIN_AVATAR_FRAMES = 120;

/** Milliseconds each frame shows. */
export const CAPTAIN_AVATAR_FRAME_MS = 70;

const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/**
 * The kind of mark older versions stored. Every captain is a glistening sphere now.
 * The value is kept as saved, so an older app on the same server still reads it.
 */
export type CaptainAvatarType = "wave" | "rings" | "crest" | "spark";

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
 * The paint for one dither dot. Level 1 is the fill, 2 the lit side, 3 the shadow,
 * 4 the half shade, 5 a glint. A gradient shifts the fill from `from` to `to` across the mark.
 */
export function captainAvatarInk(
  color: CaptainAvatarColor,
  x: number,
  y: number,
  level: number,
): [number, number, number, number] | null {
  if (level < 1 || level > 5) return null;
  const span = CAPTAIN_AVATAR_SIZE * 2 - 2;
  const t = (x + y) / span;
  const base = mix(color.from, color.to, t);
  if (level === 3) return [...mix(base, [14, 16, 22], 0.72), 255];
  if (level === 4) return [...mix(base, [14, 16, 22], 0.42), 255];
  if (level === 5) return [...mix(base, [255, 255, 255], 0.88), 255];
  if (level === 2) return [...mix(base, [236, 240, 255], 0.5), 255];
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

const TAU = Math.PI * 2;

/** A twinkle on the sphere. */
type Glint = {
  x: number;
  y: number;
  /** When in the loop it peaks, 0 to 1. */
  at: number;
  /** Share of the loop it stays lit. */
  life: number;
  /** Twinkles per loop. A whole number, so the loop closes. */
  beats: number;
  /** Length of its rays in pixels. 0 is a single speck. */
  reach: number;
};

type Wave = { x: number; y: number; freq: number; speed: number; phase: number };

type Glisten = { waves: Wave[]; glints: Glint[]; sweep: { x: number; y: number; phase: number } };

function random(seed: number): () => number {
  let a = (Math.imul(seed | 0, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RADIUS = CAPTAIN_AVATAR_SIZE / 2 - 0.6;
const CENTER = CAPTAIN_AVATAR_SIZE / 2;

/** Light falling on the sphere at a pixel, 0 to 1. Null outside it. */
function sphereLight(x: number, y: number): number | null {
  const nx = (x + 0.5 - CENTER) / RADIUS;
  const ny = (y + 0.5 - CENTER) / RADIUS;
  const d = nx * nx + ny * ny;
  if (d > 1) return null;
  const nz = Math.sqrt(1 - d);
  const lit = nx * -0.52 + ny * -0.6 + nz * 0.6;
  // A little bounce light lifts the lower right edge.
  const bounce = Math.max(0, nx * 0.55 + ny * 0.6 - 0.2) * (1 - nz) * 0.7;
  return Math.max(0, Math.min(1, (lit + 0.05) / 1.05)) ** 1.25 + bounce;
}

function makeGlisten(seed: number): Glisten {
  const rand = random(seed);
  const between = (lo: number, hi: number) => lo + (hi - lo) * rand();
  const waves: Wave[] = [];
  for (let i = 0; i < 4; i++) {
    const a = between(0, TAU);
    waves.push({ x: Math.cos(a), y: Math.sin(a), freq: between(3, 7), speed: (rand() < 0.5 ? -1 : 1) * (1 + (i % 2)), phase: between(0, TAU) });
  }
  const sweepAngle = between(0.3, 1.3);
  const glints: Glint[] = [];
  const spot = (margin: number, apart = 0): [number, number] => {
    for (let tries = 0; ; tries++) {
      const a = between(0, TAU);
      const r = Math.sqrt(rand()) * (RADIUS - margin);
      const x = Math.floor(CENTER + Math.cos(a) * r);
      const y = Math.floor(CENTER + Math.sin(a) * r);
      // Glints read best away from the brightest spot.
      if (tries < 40 && glints.some((g) => Math.hypot(g.x - x, g.y - y) < apart)) continue;
      if (tries > 40 || (sphereLight(x, y) ?? 1) < 0.7) return [x, y];
    }
  };
  const stars = 14;
  for (let i = 0; i < stars; i++) {
    const [x, y] = spot(4, i < 2 ? 9 : 0);
    // The first two are lit on frame 0, so a still avatar glistens too.
    const at = i === 0 ? 0 : i === 1 ? 0.97 : (i + between(-0.3, 0.3)) / stars;
    glints.push({ x, y, at: (at + 1) % 1, life: between(0.16, 0.24), beats: 1, reach: i % 3 === 0 ? 3 : 2 });
  }
  for (let i = 0; i < 40; i++) {
    const [x, y] = spot(1.5);
    glints.push({ x, y, at: rand(), life: between(0.15, 0.35), beats: 2 + Math.floor(rand() * 3), reach: i % 6 === 0 ? 1 : 0 });
  }
  return { waves, glints, sweep: { x: Math.cos(sweepAngle), y: Math.sin(sweepAngle), phase: rand() } };
}

function drawFrame(glisten: Glisten, t: number): Uint8Array {
  const size = CAPTAIN_AVATAR_SIZE;
  const pixels = new Uint8Array(size * size);
  const { waves, glints, sweep } = glisten;
  const sweepAt = ((t * 2 + sweep.phase) % 1) * 4 - 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const light = sphereLight(x, y);
      if (light === null) continue;
      const nx = (x + 0.5 - CENTER) / RADIUS;
      const ny = (y + 0.5 - CENTER) / RADIUS;
      // Bend the pattern around the curve of the sphere.
      const bend = 1 + 0.6 * (nx * nx + ny * ny);
      const u = nx * bend;
      const v = ny * bend;
      let shimmer = 0;
      for (const wave of waves) shimmer += Math.sin((u * wave.x + v * wave.y) * wave.freq + wave.phase + t * TAU * wave.speed);
      shimmer /= waves.length;
      // Ridges where the waves cross catch the light.
      const ridge = Math.max(0, 1 - Math.abs(shimmer) * 5);
      const off = u * sweep.x + v * sweep.y - sweepAt + shimmer * 0.3;
      const sheen = Math.exp(-(off * off) / 0.05);
      const spot = Math.exp(-((nx + 0.36) ** 2 + (ny + 0.42) ** 2) / 0.03);
      const shade = light * 1.05 + 0.04 + shimmer * 0.14 + ridge * 0.14 * (0.5 + light) + sheen * 0.28 + spot * 0.3;
      const threshold = (BAYER[y % 4]![x % 4]! + 0.5) / 16;
      let level = shade <= threshold * 0.6 ? 3 : shade <= threshold ? 4 : shade > threshold + 0.6 ? 2 : 1;
      if (spot > 0.55 || (sheen > 0.7 && ridge > 0.4 && shade > threshold + 0.6)) level = 5;
      pixels[y * size + x] = level;
    }
  }

  const put = (x: number, y: number, level: number) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = y * size + x;
    if (pixels[i] && pixels[i] !== 5) pixels[i] = level;
  };
  for (const glint of glints) {
    const cycle = (t - glint.at) * glint.beats;
    const gap = Math.abs(cycle - Math.round(cycle)) / (glint.life / 2);
    if (gap >= 1) continue;
    const glow = 1 - gap;
    put(glint.x, glint.y, glow > 0.3 ? 5 : 2);
    const rays = Math.round(glint.reach * Math.min(1, glow * 1.4));
    for (let r = 1; r <= rays; r++) {
      const level = r === 1 && rays > 1 ? 5 : 2;
      put(glint.x + r, glint.y, level);
      put(glint.x - r, glint.y, level);
      put(glint.x, glint.y + r, level);
      put(glint.x, glint.y - r, level);
    }
  }
  return pixels;
}

const glistenCache = new Map<number, { glisten: Glisten; frames: Uint8Array[] }>();

/**
 * One ordered-dither frame of a glistening sphere. The sphere is always the same.
 * The seed picks where and when it shimmers and sparkles. Frames loop after `CAPTAIN_AVATAR_FRAMES`.
 * Row-major: 0 empty, 1 fill, 2 lit, 3 shadow, 4 dim, 5 glint.
 */
export function captainAvatarFrame(seed = 0, frame = 0): Uint8Array {
  const key = Number.isFinite(seed) ? Math.trunc(seed) : 0;
  let entry = glistenCache.get(key);
  if (!entry) {
    if (glistenCache.size >= 48) glistenCache.delete(glistenCache.keys().next().value!);
    entry = { glisten: makeGlisten(key), frames: [] };
    glistenCache.set(key, entry);
  }
  const at = ((Math.trunc(frame) % CAPTAIN_AVATAR_FRAMES) + CAPTAIN_AVATAR_FRAMES) % CAPTAIN_AVATAR_FRAMES;
  return (entry.frames[at] ??= drawFrame(entry.glisten, at / CAPTAIN_AVATAR_FRAMES));
}

/** A seed for a new glisten. */
export function newCaptainSeed(): number {
  return 1 + Math.floor(Math.random() * 1_000_000);
}
