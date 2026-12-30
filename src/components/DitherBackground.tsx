import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { createDither, ditherShades, type Rgb } from "../lib/dither";
import { loadDitherBackground, subscribePrefs } from "../lib/prefs";

/** CSS pixels per dither cell. */
const CELL = 2;
const FRAME_MS = 1000 / 15;

/** A slowly moving dithered gradient behind the composer of a blank chat. */
export function DitherBackground({ show = true }: { show?: boolean }) {
  const on = useSyncExternalStore(subscribePrefs, loadDitherBackground);
  const still = useReducedMotion();
  return (
    <AnimatePresence>
      {show && on ? (
        <motion.div
          key="dither"
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden [border-radius:inherit]"
          initial={still ? false : { opacity: 0 }}
          animate={{ opacity: 1, transition: { duration: still ? 0 : 0.9, ease: "easeOut" } }}
          exit={{ opacity: 0, transition: { duration: still ? 0 : 0.3, ease: "easeOut" } }}
        >
          <DitherCanvas still={Boolean(still)} />
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

function DitherCanvas({ still }: { still: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  // Each blank chat opens on its own part of the drift.
  const [seed] = useState(() => Math.random() * 400);

  useEffect(() => {
    const canvas = ref.current;
    const host = canvas?.parentElement;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !host || !ctx) return;

    const root = document.documentElement;
    const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const read = (name: string): Rgb => {
      if (!probe) return [128, 128, 128];
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = getComputedStyle(root).getPropertyValue(name).trim();
      probe.fillRect(0, 0, 1, 1);
      const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const palette = () => {
      const accent = read("--color-accent");
      const ink = read("--color-ink");
      const light = root.dataset.themeMode === "light";
      const high = accent.map((c, i) => Math.round(c + (ink[i] - c) * 0.35)) as Rgb;
      return ditherShades({ low: accent, high, alpha: light ? 0.38 : 0.48 });
    };

    let shades = palette();
    let frame: { image: ImageData; pixels: Uint32Array; draw: ReturnType<typeof createDither> } | null = null;
    const begin = performance.now();
    const paint = () => {
      if (!frame) return;
      frame.draw(frame.pixels, shades, seed + (still ? 0 : (performance.now() - begin) / 1000));
      ctx.putImageData(frame.image, 0, 0);
    };

    const resize = new ResizeObserver(() => {
      const width = Math.ceil(host.clientWidth / CELL);
      const height = Math.ceil(host.clientHeight / CELL);
      if (!width || !height) return;
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = `${width * CELL}px`;
      canvas.style.height = `${height * CELL}px`;
      const image = ctx.createImageData(width, height);
      frame = { image, pixels: new Uint32Array(image.data.buffer), draw: createDither(width, height) };
      paint();
    });
    resize.observe(host);

    const theme = new MutationObserver(() => {
      shades = palette();
      paint();
    });
    theme.observe(root, { attributes: true, attributeFilter: ["style", "data-theme", "data-theme-mode"] });

    let timer = 0;
    const run = () => {
      window.clearInterval(timer);
      timer = 0;
      // Hold still while the window is hidden or in the background.
      if (still || document.hidden || !document.hasFocus()) return;
      timer = window.setInterval(paint, FRAME_MS);
    };
    run();
    window.addEventListener("focus", run);
    window.addEventListener("blur", run);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.clearInterval(timer);
      resize.disconnect();
      theme.disconnect();
      window.removeEventListener("focus", run);
      window.removeEventListener("blur", run);
      document.removeEventListener("visibilitychange", run);
    };
  }, [seed, still]);

  return <canvas ref={ref} className="absolute bottom-0 left-0 block max-w-none [image-rendering:pixelated]" />;
}
