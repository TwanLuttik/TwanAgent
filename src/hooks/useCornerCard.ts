import { createContext, useCallback, useContext, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from "react";
import { cornerBar, cornerClear, cornerFit, cornerShift, CORNER_BAR, CORNER_TOP, FEED_TOP, type CornerFit } from "../lib/captain-corner";
import { columnBox, CORNER_EASE_CSS, CORNER_MOVE, glideFrom, rowWidth, settleGate } from "../lib/captain-corner-motion";
import { loadCornerCollapsed, saveCornerCollapsed } from "../lib/prefs";

export type CornerState = {
  fit: CornerFit;
  /** Progress is under way. */
  active: boolean;
  /** The user folded the full card. Remembered. */
  folded: boolean;
  /** The compact card is open for a moment. */
  peek: boolean;
  /** The MCP or Skills panel that is open. */
  dock: string;
  toggle: HTMLElement | null;
  body: HTMLElement | null;
  /** Where the compact card's progress opens. */
  pop: HTMLElement | null;
};

/** Joins the card, which the chat column owns, to the progress, which the feed owns. */
export type CornerLink = {
  read: () => CornerState;
  set: (next: Partial<CornerState>) => void;
  subscribe: (listener: () => void) => () => void;
  /** How far down a revealed feed row lands. */
  landing: { current: number };
  /** Folds or unfolds, whichever the fit calls for. */
  show: (open: boolean) => void;
  /** Whether changes may animate now. */
  moves: () => boolean;
  /** Another chat is filling in, so changes land at once. */
  settle: () => void;
  /** The reader acted, so the next change animates. */
  wake: () => void;
};

export const reducedMotion = () => typeof window === "undefined" || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

export const cornerOpen = (s: CornerState) => s.active && (s.fit === "full" ? !s.folded : s.peek);

export function useCornerLink(): CornerLink {
  const [link] = useState<CornerLink>(() => {
    let state: CornerState = { fit: "full", active: false, folded: loadCornerCollapsed(), peek: false, dock: "", toggle: null, body: null, pop: null };
    const gate = settleGate(Date.now());
    const listeners = new Set<() => void>();
    const set = (next: Partial<CornerState>) => {
      const merged = { ...state, ...next };
      if ((Object.keys(merged) as (keyof CornerState)[]).every((key) => merged[key] === state[key])) return;
      state = merged;
      for (const listener of listeners) listener();
    };
    return {
      read: () => state,
      set,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      landing: { current: FEED_TOP },
      moves: () => gate.open(Date.now()) && !reducedMotion(),
      settle: () => gate.hold(Date.now()),
      wake: () => gate.release(),
      show: (open) => {
        gate.release();
        if (state.fit === "compact") return set({ peek: open, dock: "" });
        saveCornerCollapsed(!open);
        set({ folded: !open, dock: "" });
      },
    };
  });
  return link;
}

export const CornerCtx = createContext<CornerLink | null>(null);
export const useHostedCorner = () => useContext(CornerCtx);

export function useCorner<T>(link: CornerLink, pick: (state: CornerState) => T): T {
  const read = useCallback(() => pick(link.read()), [link, pick]);
  return useSyncExternalStore(link.subscribe, read, read);
}

/** Width the header's content wants, counting what truncation hides. */
function nameWidth(header: Element): number {
  const parts = [...header.querySelectorAll<HTMLElement>(":scope > button, :scope > div > button")];
  let width = Math.max(0, parts.length - 1) * 6;
  for (const part of parts) {
    let own = part.getBoundingClientRect().width;
    for (const text of part.querySelectorAll<HTMLElement>(".truncate")) own += Math.max(0, text.scrollWidth - text.clientWidth);
    const max = parseFloat(getComputedStyle(part).maxWidth);
    width += Number.isFinite(max) ? Math.min(own, max) : own;
  }
  return width;
}

/** Width the card's first row needs, read from its parts rather than the animated card. */
export function barWidth(row: HTMLElement): number {
  const style = getComputedStyle(row);
  const px = (value: string) => parseFloat(value) || 0;
  const parts = [...row.children].map((el) => {
    const own = getComputedStyle(el);
    // `auto` margins stretch with the card. Only fixed ones count.
    const margin = el.hasAttribute("data-corner-gap") ? px(own.marginLeft) + px(own.marginRight) : 0;
    return el.getBoundingClientRect().width + margin;
  });
  return rowWidth(parts, px(style.columnGap), px(style.paddingLeft) + px(style.paddingRight));
}

/**
 * Keeps the card clear of the feed and the captain's name. A full card takes the
 * gutter, moving the feed over when it must. A one-row card drops below the name
 * when they can't share the row. Returns whether the pane is tight.
 */
export function useCornerPlacement(link: CornerLink, host: RefObject<HTMLElement | null>, bar: RefObject<HTMLElement | null>): boolean {
  const [tight, setTight] = useState(false);
  useLayoutEffect(() => {
    const root = host.current;
    const row = bar.current;
    const stage = root?.parentElement;
    if (!root || !row || !stage) return;
    const scroller = stage.querySelector<HTMLElement>(":scope > .chat-scroll");
    let column: HTMLElement | null = null;
    let resting = 0;
    let saving = 0;
    let bare = false;
    let watched: Element[] = [];
    let placed: { stage: number; column: HTMLElement | null; full: boolean; shift: { left: number; width: number } | null } | null = null;
    let glides: { el: HTMLElement; run: Animation }[] = [];
    const still = () => {
      for (const { run } of glides) run.cancel();
      glides = [];
    };
    // The layout lands at once and the content glides after it, so the feed never reflows per frame.
    const glide = (from: number, parts: (HTMLElement | null)[]) => {
      const carried = glides[0] ? new DOMMatrixReadOnly(getComputedStyle(glides[0].el).transform).m41 : 0;
      still();
      const start = from + carried;
      if (!start) return;
      for (const el of parts) {
        if (!el || typeof el.animate !== "function") continue;
        const run = el.animate([{ transform: `translateX(${start}px)` }, { transform: "translateX(0px)" }], { duration: CORNER_MOVE * 1000 + 60, easing: CORNER_EASE_CSS });
        glides.push({ el, run });
        run.onfinish = () => void (glides = glides.filter((g) => g.run !== run));
      }
    };

    const release = (el: HTMLElement | null) => {
      if (!el) return;
      el.style.paddingTop = "";
    };
    const unfade = () => {
      scroller?.removeAttribute("data-pin-fade");
      scroller?.style.removeProperty("--pin-clear");
      scroller?.style.removeProperty("--pin-solid");
    };
    const unshift = () => {
      stage.removeAttribute("data-corner-shift");
      stage.style.removeProperty("--corner-left");
      stage.style.removeProperty("--corner-width");
    };

    const sizes = new ResizeObserver(() => apply());
    const apply = () => {
      const frame = stage.getBoundingClientRect();
      const next = (scroller?.firstElementChild as HTMLElement | null) ?? null;
      if (next !== column) {
        release(column);
        column = next;
      }
      const header = stage.querySelector<HTMLElement>(":scope > .channel-header-row");
      const now = [...(header?.children ?? [])];
      if (now.length !== watched.length || now.some((el, i) => el !== watched[i])) {
        for (const el of watched) sizes.unobserve(el);
        for (const el of now) sizes.observe(el);
        watched = now;
      }
      if (frame.width <= 0) return;
      const pad = column ? parseFloat(getComputedStyle(column).paddingRight) || 0 : 24;
      const room = { stage: frame.width, pad };
      const fit = cornerFit(room);
      if (fit !== link.read().fit) link.set({ fit, peek: false });
      root.style.setProperty("--corner-room", `${Math.round(frame.width)}px`);
      root.style.setProperty("--corner-tall", `${Math.round(frame.height)}px`);

      const state = link.read();
      const full = fit === "full" && cornerOpen(state);
      const shift = full ? cornerShift(room) : null;
      if (shift) {
        stage.setAttribute("data-corner-shift", "");
        stage.style.setProperty("--corner-left", `${shift.left}px`);
        stage.style.setProperty("--corner-width", `${shift.width}px`);
      } else unshift();
      const was = placed;
      placed = { stage: frame.width, column, full, shift };
      if (was && (was.column !== column || was.stage !== frame.width)) still();
      else if (was && was.full !== full && link.moves()) {
        const composer = stage.querySelector<HTMLElement>(":scope > [data-composer-dock] > :first-child");
        glide(glideFrom(columnBox(frame.width, was.shift), columnBox(frame.width, shift)), [column, header, composer]);
      }

      // An open panel widens the card for a moment. Placement follows the resting row.
      if (!state.dock && !full) {
        // `resting` is the width with labels, whichever way the row is drawn now.
        const drawn = row.hasAttribute("data-tight");
        if (!drawn) saving = [...row.querySelectorAll("[data-dock-label]")].reduce((sum, el) => sum + el.getBoundingClientRect().width + 6, 0);
        resting = barWidth(row) + (drawn ? saving : 0);
      }
      const spot = full || !header ? { top: CORNER_TOP, tight: false } : cornerBar(frame.width, resting, saving, nameWidth(header), header.getBoundingClientRect().bottom - frame.top);
      const { top } = spot;
      if (!state.dock && bare !== spot.tight) {
        bare = spot.tight;
        setTight(bare);
      }
      root.style.top = `${top}px`;
      const clear = cornerClear(top);
      link.landing.current = clear;
      if (clear > FEED_TOP && scroller) {
        scroller.setAttribute("data-pin-fade", "");
        scroller.style.setProperty("--pin-clear", `${top + CORNER_BAR - 6}px`);
        scroller.style.setProperty("--pin-solid", `${clear}px`);
        if (column) column.style.paddingTop = `${clear}px`;
      } else {
        unfade();
        if (column) column.style.paddingTop = "";
      }
    };

    sizes.observe(stage);
    // The row stretches with the animated card, so its parts are what count.
    const parts = new ResizeObserver(() => apply());
    const watchParts = () => {
      parts.disconnect();
      for (const el of row.children) parts.observe(el);
    };
    watchParts();
    const regroup = new MutationObserver(() => {
      watchParts();
      apply();
    });
    regroup.observe(row, { childList: true, attributes: true, attributeFilter: ["data-tight"] });
    // The column is replaced when another chat opens, and the header gains buttons late.
    const swaps = new MutationObserver(apply);
    swaps.observe(stage, { childList: true });
    if (scroller) swaps.observe(scroller, { childList: true });
    const header = stage.querySelector(":scope > .channel-header-row");
    if (header) swaps.observe(header, { childList: true, subtree: true, characterData: true });
    const stop = link.subscribe(apply);
    apply();
    return () => {
      stop();
      sizes.disconnect();
      parts.disconnect();
      regroup.disconnect();
      still();
      swaps.disconnect();
      release(column);
      unfade();
      unshift();
      link.landing.current = FEED_TOP;
    };
  }, [link, host, bar]);
  return tight;
}
