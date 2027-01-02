import { animate } from "motion/react";
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type RefObject } from "react";
import { CORNER_EASE, CORNER_EASE_CSS, CORNER_LEAVE_MS, CORNER_MOVE, cornerWidth, presenceRows, swapDue, type CornerShape, type PresenceRow } from "../lib/captain-corner-motion";
import { barWidth, reducedMotion, type CornerLink } from "./useCornerCard";

/** Eases one length of an element toward a target. */
function follower(write: (value: number) => void) {
  let now = -1;
  let target = -1;
  let run: { stop: () => void } | null = null;
  const put = (value: number) => {
    now = value;
    write(value);
  };
  const stop = () => {
    run?.stop();
    run = null;
  };
  return {
    moving: () => run !== null,
    stop,
    to(next: number, ease: boolean) {
      if (Math.abs(next - target) < 0.5) return;
      target = next;
      stop();
      if (!ease || now < 0 || Math.abs(next - now) < 1) return put(next);
      const mine = animate(now, next, {
        duration: CORNER_MOVE,
        ease: CORNER_EASE,
        onUpdate: put,
        onComplete: () => {
          if (run === mine) run = null;
          put(next);
        },
      });
      run = mine;
    },
  };
}

/** Rows that are easing their own height. The card follows those frame by frame. */
const flowing = new WeakMap<Element, number>();
export function markFlow(el: Element | null, ms = CORNER_LEAVE_MS + 80) {
  const host = el?.closest(".corner-host");
  if (host) flowing.set(host, Math.max(flowing.get(host) ?? 0, performance.now() + ms));
}

/**
 * Draws the card at an eased size while its content already has the final one.
 * `lower` clips `content`, which keeps the target width so text never rewraps mid-move.
 */
export function useCornerSize(link: CornerLink, shape: CornerShape, refs: { host: RefObject<HTMLElement | null>; shell: RefObject<HTMLElement | null>; bar: RefObject<HTMLElement | null>; lower: RefObject<HTMLElement | null>; content: RefObject<HTMLElement | null> }) {
  const { host, shell, bar, lower, content } = refs;
  const sync = useRef<(() => void) | null>(null);
  const shapeRef = useRef(shape);
  shapeRef.current = shape;

  useLayoutEffect(() => {
    const root = host.current;
    const card = shell.current;
    const row = bar.current;
    const clip = lower.current;
    const inner = content.current;
    if (!root || !card || !row || !clip || !inner) return;
    const width = follower((v) => (card.style.width = `${v}px`));
    const height = follower((v) => (clip.style.height = `${v}px`));
    let room = -1;
    let tall = -1;
    let pane: Element | null = null;
    let swappedAt = -Infinity;
    const apply = () => {
      const stage = root.parentElement;
      const space = stage?.clientWidth ?? 0;
      const high = stage?.clientHeight ?? 0;
      if (space <= 0) return;
      const resized = space !== room || high !== tall;
      room = space;
      tall = high;
      const ease = !resized && link.moves();
      const want = cornerWidth(shapeRef.current, shapeRef.current === "bar" ? barWidth(row) : 0, space - 24);
      inner.style.setProperty("--corner-inner", `${want}px`);
      width.to(want, ease);
      const next = inner.getBoundingClientRect().height;
      const shown = inner.querySelector(".corner-pane:not([hidden]):not([data-leaving])");
      if (shown !== pane) {
        pane = shown;
        flowing.delete(root);
        swappedAt = performance.now();
      }
      const swapped = performance.now() - swappedAt < 100;
      const carried = !swapped && (flowing.get(root) ?? 0) > performance.now() && !height.moving();
      height.to(next, ease && !carried);
    };
    sync.current = apply;
    const sizes = new ResizeObserver(apply);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(inner);
      if (root.parentElement) sizes.observe(root.parentElement);
      for (const el of row.children) sizes.observe(el);
    };
    watch();
    const regroup = new MutationObserver(() => {
      watch();
      apply();
    });
    regroup.observe(row, { childList: true, attributes: true, attributeFilter: ["data-tight"] });
    apply();
    return () => {
      sync.current = null;
      sizes.disconnect();
      regroup.disconnect();
      width.stop();
      height.stop();
      card.style.width = "";
      clip.style.height = "";
    };
  }, [link, host, shell, bar, lower, content]);

  useLayoutEffect(() => sync.current?.(), [shape]);
}

/** Stays true for a moment after `on` turns off, so content can leave. */
export function useLeaving(on: boolean, moves: () => boolean): boolean {
  const [held, setHeld] = useState(on);
  if (on && !held) setHeld(true);
  const keep = !on && held && moves();
  useEffect(() => {
    if (on || !held) return;
    if (!keep) return setHeld(false);
    const id = window.setTimeout(() => setHeld(false), CORNER_LEAVE_MS);
    return () => window.clearTimeout(id);
  }, [on, held, keep]);
  return on || keep;
}

/** Keeps removed children for as long as they take to fold away. */
export function usePresence<T>(next: readonly { key: string; node: T }[]): PresenceRow<T>[] {
  const held = useRef<PresenceRow<T>[] | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const gone = useRef(new Map<string, number>());
  const before = held.current;
  const missing = Boolean(before?.some((row) => !next.some((n) => n.key === row.key)));
  const rows = presenceRows(before, next, missing && !reducedMotion());
  held.current = rows;
  const leaving = missing ? rows.filter((row) => row.leaving).map((row) => row.key).join("\0") : "";
  useEffect(() => {
    const timers = gone.current;
    const keys = new Set(leaving ? leaving.split("\0") : []);
    for (const [key, id] of timers) {
      if (keys.has(key)) continue;
      window.clearTimeout(id);
      timers.delete(key);
    }
    for (const key of keys) {
      if (timers.has(key)) continue;
      timers.set(key, window.setTimeout(() => {
        timers.delete(key);
        held.current = held.current?.filter((row) => row.key !== key || !row.leaving) ?? null;
        redraw();
      }, CORNER_MOVE * 1000));
    }
  }, [leaving]);
  useEffect(() => {
    const timers = gone.current;
    return () => {
      for (const id of timers.values()) window.clearTimeout(id);
      timers.clear();
    };
  }, []);
  return rows;
}

/** Eases a row's height open on arrival and shut on leaving. Clips only while moving. */
export function useFoldMotion(box: RefObject<HTMLElement | null>, enters: boolean, leaving: boolean) {
  const run = useRef<Animation | null>(null);
  const arrived = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof el.animate !== "function") return;
    const first = !arrived.current;
    arrived.current = true;
    if (first && !enters && !leaving) return;
    if (!first && !leaving && !run.current) return;
    const from = run.current ? el.getBoundingClientRect().height : leaving ? el.getBoundingClientRect().height : 0;
    const fade = run.current ? Number(getComputedStyle(el).opacity) : leaving ? 1 : 0;
    run.current?.cancel();
    const to = leaving ? 0 : el.getBoundingClientRect().height;
    markFlow(el);
    el.style.overflow = "hidden";
    const mine = el.animate(
      [{ height: `${from}px`, opacity: fade }, { height: `${to}px`, opacity: leaving ? 0 : 1 }],
      { duration: CORNER_MOVE * 1000, easing: CORNER_EASE_CSS, fill: leaving ? "forwards" : "none" },
    );
    run.current = mine;
    if (!leaving) {
      mine.onfinish = () => {
        if (run.current !== mine) return;
        run.current = null;
        el.style.overflow = "";
      };
    }
  }, [box, enters, leaving]);
}

/** Counts the changes of `value` worth animating. Zero until the first one. */
export function useSwap(value: string, moves: () => boolean): number {
  const seen = useRef({ value, last: -Infinity, count: 0 });
  const was = seen.current;
  if (was.value !== value) {
    const now = performance.now();
    const due = moves() && swapDue(was.value, value, was.last, now);
    seen.current = { value, last: due ? now : was.last, count: was.count + (due ? 1 : 0) };
  }
  return seen.current.count;
}
