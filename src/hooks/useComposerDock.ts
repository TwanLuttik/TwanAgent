import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  centeredDockTop,
  COMPOSER_DOCK_CENTER,
  composerDockSlides,
  type ComposerDockState,
} from "../lib/composer-dock";

/**
 * Places an absolutely positioned composer inside its parent.
 * At rest it has no transform: centered it sits on a whole pixel, and docked
 * its box stays inside the clipped column, so Enter cannot scroll that clip.
 * Pass `slideId` to slide down when that chat's composer leaves the center.
 */
export function useComposerDock(
  ref: RefObject<HTMLElement | null>,
  centered: boolean,
  { at = COMPOSER_DOCK_CENTER, slideId }: { at?: number; slideId?: string } = {},
) {
  const last = useRef<ComposerDockState | null>(null);
  const centeredTop = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    const column = el?.parentElement;
    if (!el || !column) return;
    const next = slideId === undefined ? null : { id: slideId, centered };
    const slide = next !== null && composerDockSlides(last.current, next);
    last.current = next;

    if (!centered) {
      el.style.top = "auto";
      el.style.bottom = "0px";
      const from = centeredTop.current;
      centeredTop.current = null;
      if (!slide || from === null || typeof el.animate !== "function") return;
      const to = column.getBoundingClientRect().height - el.getBoundingClientRect().height;
      const anim = el.animate([{ transform: `translateY(${from - to}px)` }, { transform: "translateY(0px)" }], {
        duration: 420,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
      return () => anim.cancel();
    }

    const place = () => {
      const height = column.getBoundingClientRect().height;
      // Hidden under another screen. The observer places it once it shows again.
      if (!height) return;
      const top = centeredDockTop(height, el.getBoundingClientRect().height, at);
      centeredTop.current = top;
      el.style.top = `${top}px`;
      el.style.bottom = "auto";
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(column);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, centered, at, slideId]);
}
