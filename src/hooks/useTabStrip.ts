import { useLayoutEffect, useRef, useState } from "react";
import { tabRevealOffset } from "../lib/tab-scroll";

type Strip = { sync: () => void; follow: (smooth: boolean) => void };

/**
 * A sideways tab strip. Reports which edges hide tabs, and scrolls the tab whose
 * `data-tab-key` is `activeKey` into view. It keeps following that tab while titles
 * load or the window resizes, until the user scrolls the strip by hand.
 * Keyboard focus stays where it is, so the composer keeps it.
 */
export function useTabStrip(activeKey: string, layout: string, paused = false) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const strip = useRef<Strip | null>(null);
  const latest = useRef({ activeKey, paused });
  latest.current = { activeKey, paused };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let following = true;
    let smooth = false;
    let heading: number | null = null;

    const readEdges = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };

    const reveal = () => {
      readEdges();
      const { activeKey: key, paused: held } = latest.current;
      if (!following || held || !key || el.clientWidth === 0) return;
      const tab = Array.from(el.querySelectorAll<HTMLElement>("[data-tab-key]")).find((node) => node.dataset.tabKey === key);
      if (!tab) return;
      // A split pair is revealed whole when it fits.
      const group = tab.closest<HTMLElement>(".chrome-tab-group");
      const target = group && group.offsetWidth <= el.clientWidth ? group : tab;
      const box = target.getBoundingClientRect();
      const next = tabRevealOffset({
        scrollLeft: heading ?? el.scrollLeft,
        viewWidth: el.clientWidth,
        contentWidth: el.scrollWidth,
        start: box.left - el.getBoundingClientRect().left + el.scrollLeft,
        width: box.width,
      });
      const glide = smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      smooth = true;
      if (Math.abs(next - (heading ?? el.scrollLeft)) < 1) return;
      heading = glide ? next : null;
      el.scrollTo({ left: next, behavior: glide ? "smooth" : "auto" });
    };

    const onScroll = () => {
      if (heading !== null && Math.abs(el.scrollLeft - heading) < 1) heading = null;
      readEdges();
    };
    const release = () => {
      following = false;
      heading = null;
    };
    const onWheel = (event: WheelEvent) => {
      release();
      // A plain mouse wheel moves the strip sideways.
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      el.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    };
    // Clicking the tab that is already open brings it back too.
    const onClick = (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || !(event.target instanceof Element)) return;
      if (event.target.closest("button")) return;
      const tab = event.target.closest<HTMLElement>("[data-tab-key]");
      if (!tab || tab.dataset.tabKey !== latest.current.activeKey) return;
      following = true;
      smooth = true;
      reveal();
    };

    const observer = new ResizeObserver(reveal);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", release, { passive: true });
    el.addEventListener("touchstart", release, { passive: true });
    el.addEventListener("click", onClick);
    strip.current = {
      // Observing again reports after this frame's layout. Measuring here would force one.
      sync: () => {
        observer.disconnect();
        observer.observe(el);
        for (const child of Array.from(el.children)) observer.observe(child);
      },
      follow: (glide) => {
        following = true;
        smooth = glide;
        heading = null;
      },
    };
    return () => {
      observer.disconnect();
      strip.current = null;
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", release);
      el.removeEventListener("touchstart", release);
      el.removeEventListener("click", onClick);
    };
  }, []);

  const shown = useRef("");
  useLayoutEffect(() => {
    // The first tab of a strip appears in place. Later ones glide in.
    strip.current?.follow(shown.current !== "");
    if (activeKey) shown.current = activeKey;
  }, [activeKey]);

  useLayoutEffect(() => {
    strip.current?.sync();
  }, [activeKey, layout, paused]);

  return [ref, edges] as const;
}
