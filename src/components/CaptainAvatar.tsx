import { useEffect, useMemo, useRef } from "react";
import { CAPTAIN_AVATAR_SIZE, captainAvatarColor, captainAvatarFrames, captainAvatarInk, type CaptainAvatarType } from "../lib/captain-avatar.ts";

const SIZE = CAPTAIN_AVATAR_SIZE;

/** The captain's mark. Frames are already drawn. This only plays them. */
export function CaptainAvatar({
  still = false,
  type = "wave",
  seed = 0,
  color = "blue",
  className = "mt-0.5 size-9 shrink-0 rounded-full [image-rendering:pixelated]",
}: {
  /** Freeze on the first frame. The sidebar and channel play the loop. */
  still?: boolean;
  type?: CaptainAvatarType;
  seed?: number;
  /** A palette id. Solids stay one color. Gradients fade across the circle. */
  color?: string;
  className?: string;
}) {
  const frames = useMemo(() => captainAvatarFrames(type, seed), [type, seed]);
  const palette = useMemo(() => captainAvatarColor(color), [color]);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let frame = 0;
    let timer = 0;
    const paint = () => {
      const pixels = frames[frame] ?? frames[0];
      const image = ctx.createImageData(SIZE, SIZE);
      const data = image.data;
      for (let i = 0; i < pixels.length; i++) {
        const ink = captainAvatarInk(palette, i % SIZE, Math.floor(i / SIZE), pixels[i]);
        if (!ink) continue;
        const offset = i * 4;
        data[offset] = ink[0];
        data[offset + 1] = ink[1];
        data[offset + 2] = ink[2];
        data[offset + 3] = ink[3];
      }
      ctx.putImageData(image, 0, 0);
    };
    paint();
    const reduce = still || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    timer = window.setInterval(() => {
      frame = (frame + 1) % frames.length;
      paint();
    }, 90);
    return () => window.clearInterval(timer);
  }, [still, frames, palette]);
  return <canvas ref={ref} width={SIZE} height={SIZE} aria-hidden className={className} />;
}
