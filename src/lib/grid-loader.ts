/** Clockwise around the grid, then the center, so the light travels instead of the mark spinning. */
const RING = [0, 1, 2, 5, 8, 7, 6, 3, 4];
/** Frames per step of the ring. `grid-loader` in index.css steps through nine times this many. */
const FRAMES_PER_STEP = 4;
export const GRID_FRAMES = RING.length * FRAMES_PER_STEP;
const COLOR = "#3b82f6";

/** Share of the cycle, opacity, scale. One cell lights up and fades. */
const KEYS: [number, number, number][] = [
  [0, 0.18, 0.72],
  [0.04, 0.55, 0.86],
  [0.08, 1, 1],
  [0.19, 0.55, 0.9],
  [0.3, 0.32, 0.8],
  [0.41, 0.22, 0.74],
  [0.52, 0.18, 0.72],
  [1, 0.18, 0.72],
];

/** Look of one cell at a point in the cycle. */
export function gridCellAt(cell: number, phase: number): { opacity: number; scale: number } {
  const t = (((phase - RING.indexOf(cell) / RING.length) % 1) + 1) % 1;
  let i = 1;
  while (i < KEYS.length - 1 && KEYS[i][0] < t) i++;
  const [t0, o0, s0] = KEYS[i - 1];
  const [t1, o1, s1] = KEYS[i];
  const k = (t - t0) / (t1 - t0);
  return { opacity: o0 + (o1 - o0) * k, scale: s0 + (s1 - s0) * k };
}

const num = (n: number) => String(Math.round(n * 100) / 100);

function frame(size: number, left: number, look: (cell: number) => { opacity: number; scale: number }): string {
  const cell = Math.max(2, Math.floor((size - 2) / 3));
  const inset = (size - (cell * 3 + 2)) / 2;
  let out = "";
  for (let i = 0; i < 9; i++) {
    const { opacity, scale } = look(i);
    const side = cell * scale;
    const x = left + inset + (i % 3) * (cell + 1) + (cell - side) / 2;
    const y = inset + Math.floor(i / 3) * (cell + 1) + (cell - side) / 2;
    out += `<rect x="${num(x)}" y="${num(y)}" width="${num(side)}" height="${num(side)}" rx="${num(scale)}" opacity="${num(opacity)}"/>`;
  }
  return out;
}

function svgUrl(size: number, frames: string[]): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * frames.length}" height="${size}" fill="${COLOR}">${frames.join("")}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export type GridLoaderArt = { moving: string; still: string };
const cache = new Map<number, GridLoaderArt>();

/**
 * Every frame of the loader side by side. One transform slides the strip, so a
 * loader is one animation instead of nine.
 */
export function gridLoaderArt(size: number): GridLoaderArt {
  let art = cache.get(size);
  if (!art) {
    const frames = Array.from({ length: GRID_FRAMES }, (_, f) => frame(size, f * size, (i) => gridCellAt(i, f / GRID_FRAMES)));
    art = { moving: svgUrl(size, frames), still: svgUrl(size, [frame(size, 0, () => ({ opacity: 0.75, scale: 1 }))]) };
    cache.set(size, art);
  }
  return art;
}
