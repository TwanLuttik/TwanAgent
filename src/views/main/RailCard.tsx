import { AnimatePresence, motion, useIsPresent, useReducedMotion, type Variants } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MODEL_MENU_EASE } from "../../components/composer/menuEase";

const MAX_HEIGHT = 460;

const content: Variants = {
  enter: (travel: number) => ({ opacity: 0, y: travel * 14 }),
  shown: { opacity: 1, y: 0, transition: { duration: 0.24, ease: MODEL_MENU_EASE, delay: 0.03 } },
  leave: (travel: number) => ({ opacity: 0, y: travel * -14, transition: { duration: 0.12, ease: "easeOut" } }),
};

function place(anchor: number, height: number): number {
  return Math.max(8, Math.min(anchor - 12, window.innerHeight - height - 8));
}

/**
 * The panel beside the collapsed sidebar. It grows out of the tile that opened it,
 * and glides to the next tile while its height follows the new list.
 * Render it inside AnimatePresence.
 */
export function RailCard({
  id,
  anchor,
  left,
  label,
  onEnter,
  onLeave,
  children,
}: {
  id: string;
  /** Top of the tile the panel belongs to. */
  anchor: number;
  left: number;
  label: string;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const present = useIsPresent();
  const reduce = useReducedMotion();
  const [seen, setSeen] = useState({ id, anchor, travel: 0 });
  if (seen.id !== id) setSeen({ id, anchor, travel: anchor >= seen.anchor ? 1 : -1 });
  const travel = reduce ? 0 : seen.travel;
  const clip = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [settled, setSettled] = useState(false);

  const limit = Math.min(MAX_HEIGHT, window.innerHeight - 16);
  useLayoutEffect(() => {
    const pages = clip.current?.querySelectorAll<HTMLElement>(":scope > [data-card-page]");
    const node = [...(pages ?? [])].find((page) => page.dataset.cardPage === id);
    if (!node) return;
    const measure = () => setHeight(Math.min(node.offsetHeight, limit));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [id, anchor, limit]);
  // The first placement lands at once. Later ones glide.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const size = height ?? 0;
  const top = place(anchor, size);
  const originY = Math.max(16, Math.min(anchor + 16 - top, size - 16));
  const hidden = reduce ? { opacity: 0 } : { opacity: 0, scale: 0.92, x: -12 };
  return (
    <div
      role="dialog"
      aria-label={label}
      inert={!present}
      data-glide={settled ? "" : undefined}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className="rail-card fixed top-0 z-50 w-[320px]"
      style={{ left, translate: `0 ${top}px`, pointerEvents: present ? undefined : "none" }}
    >
      <motion.div
        className="model-menu rail-card-surface"
        style={{ height: height ?? undefined, transformOrigin: `left ${originY}px` }}
        initial={hidden}
        animate={{ opacity: 1, scale: 1, x: 0, transition: { duration: 0.28, ease: MODEL_MENU_EASE } }}
        exit={{ ...hidden, transition: { duration: 0.16, ease: [0.4, 0, 1, 1] } }}
      >
        <div ref={clip} className={`relative overflow-hidden rounded-[inherit] ${height === null ? "" : "h-full"}`}>
          <AnimatePresence initial={false} custom={travel} mode="popLayout">
            <motion.div
              key={id}
              data-card-page={id}
              custom={travel}
              variants={content}
              initial="enter"
              animate="shown"
              exit="leave"
              className="flex w-full flex-col"
              style={{ maxHeight: limit }}
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </div>
      </motion.div>
    </div>
  );
}
