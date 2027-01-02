import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { calmMotion } from "../lib/captain-link";
import { ditherMask, knownDitherMask, type DitherShape } from "../lib/captain-tint";

/** Puts the scroll position back after the pane was hidden behind a member's page. */
export function useKeptScroll(scroller: RefObject<HTMLElement | null>, key: string) {
  const kept = useRef({ key, top: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (kept.current.key !== key) kept.current = { key, top: 0 };
    if (!el) return;
    if (kept.current.top) el.scrollTop = kept.current.top;
    const keep = () => {
      if (el.clientHeight) kept.current.top = el.scrollTop;
    };
    el.addEventListener("scroll", keep, { passive: true });
    return () => el.removeEventListener("scroll", keep);
  }, [scroller, key]);
}

/** True once the scroller has moved past `after`. Hysteresis keeps it from flickering. */
export function useScrolledPast(scroller: RefObject<HTMLElement | null>, after: number, key: string): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const read = () => setPast((was) => (was ? el.scrollTop > after / 3 : el.scrollTop > after));
    read();
    el.addEventListener("scroll", read, { passive: true });
    return () => el.removeEventListener("scroll", read);
  }, [scroller, after, key]);
  return past;
}

export type Fold = "closed" | "opening" | "open" | "closing";

/** Keeps folded content mounted while it animates shut. `wait` delays folding away by itself. */
export function useFold(open: boolean, wait = 0): Fold {
  const [fold, setFold] = useState<Fold>(open ? "open" : "closed");
  if (open && (fold === "closed" || fold === "closing")) setFold(calmMotion() ? "open" : "opening");
  useEffect(() => {
    if (open) {
      if (fold !== "opening") return;
      const id = window.setTimeout(() => setFold("open"), 600);
      return () => window.clearTimeout(id);
    }
    if (fold === "closed") return;
    if (fold === "closing") {
      const id = window.setTimeout(() => setFold("closed"), 260);
      return () => window.clearTimeout(id);
    }
    const id = window.setTimeout(() => setFold(calmMotion() ? "closed" : "closing"), wait);
    return () => window.clearTimeout(id);
  }, [open, fold, wait]);
  return fold;
}

/** Grows a list as its end nears the screen. */
export function useMore(step: number, reset: string) {
  const [held, setHeld] = useState({ reset, count: step });
  const count = held.reset === reset ? held.count : step;
  const more = useCallback((to?: number) => setHeld((h) => {
    const now = h.reset === reset ? h.count : step;
    return { reset, count: Math.max(now, to ?? now + step) };
  }), [reset, step]);
  const [end, setEnd] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!end) return;
    const watch = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && more(), { rootMargin: "400px 0px" });
    watch.observe(end);
    return () => watch.disconnect();
  }, [end, more, count]);
  return { count, more, end: setEnd };
}

/** The header's dither, drawn after the pane has painted. */
export function useDitherMask(seed: number, shape: DitherShape): string {
  const key = `${shape}:${seed}`;
  const [drawn, setDrawn] = useState({ key: "", mask: "" });
  const known = knownDitherMask(seed, shape);
  useEffect(() => {
    if (knownDitherMask(seed, shape) !== undefined) return;
    let gone = false;
    void ditherMask(seed, shape).then((mask) => {
      if (!gone && mask) setDrawn({ key, mask });
    });
    return () => {
      gone = true;
    };
  }, [key, seed, shape]);
  return known ?? (drawn.key === key ? drawn.mask : "");
}

/** The time, refreshed every `ms`. */
export function useNow(ms = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => !document.hidden && setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}
