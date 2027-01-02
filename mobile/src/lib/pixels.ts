import { CAPTAIN_AVATAR_SIZE, captainAvatarFrame, captainAvatarInk, type CaptainAvatarColor } from "./avatar.ts";
import { css, DITHER_COLS, DITHER_ROWS, ditherField, type DitherShape } from "./tint.ts";

export type Layer = { fill: string; d: string };

function remember<T>(cache: Map<string, T>, key: string, max: number, make: () => T): T {
  let v = cache.get(key);
  if (v === undefined) {
    if (cache.size >= max) cache.delete(cache.keys().next().value!);
    cache.set(key, (v = make()));
  }
  return v;
}

const run = (x: number, y: number, w: number) => `M${x} ${y}h${w}v1h-${w}z`;
const avatars = new Map<string, Layer[]>();

/** One path per ink. Gradients are quantized into a few bands. */
export function avatarLayers(color: CaptainAvatarColor, seed: number, frame: number): Layer[] {
  return remember(avatars, `${color.id}:${seed}:${frame}`, 400, () => {
    const px = captainAvatarFrame(seed, frame);
    const n = CAPTAIN_AVATAR_SIZE;
    const gradient = color.from.some((v, i) => v !== color.to[i]);
    const key = (x: number, y: number) => {
      const l = px[y * n + x];
      return l ? l * 8 + (gradient ? Math.min(5, Math.floor(((x + y) / (n * 2)) * 6)) : 0) : 0;
    };
    const out = new Map<number, Layer>();
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; ) {
        const k = key(x, y);
        let w = 1;
        while (x + w < n && key(x + w, y) === k) w++;
        if (k) {
          let layer = out.get(k);
          if (!layer) {
            const mid = gradient ? Math.round((((k % 8) + 0.5) / 6) * (n - 1)) : 0;
            const [r, g, b] = captainAvatarInk(color, mid, mid, k >> 3)!;
            out.set(k, (layer = { fill: css([r, g, b]), d: "" }));
          }
          layer.d += run(x, y, w);
        }
        x += w;
      }
    }
    return [...out.values()];
  });
}

const fields = new Map<string, { strong: string; soft: string }>();
export const DITHER_VIEW = 220;

export function ditherPaths(seed: number, shape: DitherShape) {
  return remember(fields, `${seed}:${shape}`, 16, () => {
    const f = ditherField(seed, shape);
    let strong = "";
    let soft = "";
    for (let y = 0; y < DITHER_ROWS[shape]; y++) {
      for (let x = 0; x < DITHER_VIEW; ) {
        const v = f[y * DITHER_COLS + x];
        let w = 1;
        while (x + w < DITHER_VIEW && f[y * DITHER_COLS + x + w] === v) w++;
        if (v === 255) strong += run(x, y, w);
        else if (v) soft += run(x, y, w);
        x += w;
      }
    }
    return { strong, soft };
  });
}
