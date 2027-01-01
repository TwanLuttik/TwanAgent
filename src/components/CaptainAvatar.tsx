import { memo, useLayoutEffect, useRef } from "react";
import {
  CAPTAIN_AVATAR_FRAME_MS,
  CAPTAIN_AVATAR_FRAMES,
  CAPTAIN_AVATAR_SIZE,
  captainAvatarColor,
  captainAvatarFrame,
  captainAvatarInk,
  type CaptainAvatarColor,
} from "../lib/captain-avatar.ts";

const SIZE = CAPTAIN_AVATAR_SIZE;

/** Every moving avatar steps on one timer. */
const players = new Set<(frame: number) => void>();
let clock = 0;

function currentFrame(): number {
  return Math.floor(performance.now() / CAPTAIN_AVATAR_FRAME_MS) % CAPTAIN_AVATAR_FRAMES;
}

function play(player: (frame: number) => void): () => void {
  players.add(player);
  if (!clock) {
    clock = window.setInterval(() => {
      const frame = currentFrame();
      for (const each of players) each(frame);
    }, CAPTAIN_AVATAR_FRAME_MS);
  }
  return () => {
    players.delete(player);
    if (!players.size) {
      window.clearInterval(clock);
      clock = 0;
    }
  };
}

/** RGBA for each level at each pixel. */
function inks(color: CaptainAvatarColor): Uint8ClampedArray {
  const table = new Uint8ClampedArray(6 * SIZE * SIZE * 4);
  for (let level = 1; level <= 5; level++) {
    for (let i = 0; i < SIZE * SIZE; i++) {
      const ink = captainAvatarInk(color, i % SIZE, Math.floor(i / SIZE), level);
      if (ink) table.set(ink, (level * SIZE * SIZE + i) * 4);
    }
  }
  return table;
}

/** The captain's mark: a glistening dithered sphere. */
export const CaptainAvatar = memo(function CaptainAvatar({
  still = false,
  seed = 0,
  color = "blue",
  className = "mt-0.5 size-9 shrink-0 [image-rendering:pixelated]",
}: {
  /** Freeze on the first frame. The sidebar and channel play the loop. */
  still?: boolean;
  seed?: number;
  /** A palette id. Solids stay one color. Gradients fade across the mark. */
  color?: string;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const table = inks(captainAvatarColor(color));
    const image = ctx.createImageData(SIZE, SIZE);
    const data = image.data;
    const paint = (frame: number) => {
      const pixels = captainAvatarFrame(seed, frame);
      for (let i = 0; i < pixels.length; i++) {
        const from = (pixels[i]! * SIZE * SIZE + i) * 4;
        const to = i * 4;
        data[to] = table[from]!;
        data[to + 1] = table[from + 1]!;
        data[to + 2] = table[from + 2]!;
        data[to + 3] = table[from + 3]!;
      }
      ctx.putImageData(image, 0, 0);
    };
    if (still || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paint(0);
      return;
    }
    paint(currentFrame());
    return play(paint);
  }, [still, seed, color]);
  return <canvas ref={ref} width={SIZE} height={SIZE} aria-hidden className={className} />;
});
