import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { FEED_ABOVE_PX, FEED_STEP_PX, feedStart, openingStart, WHOLE_FEED, windowFrom, windowStart, type FeedWindow } from "../lib/captain-feed-window";
import type { FeedItem } from "../lib/captain-timeline";
import { CHAT_NEAR_BOTTOM_PX, chatAnchorFor } from "../lib/chat-scroll";
import { CHAT_OLDER_EVENT, chatScrollerFor, noteChatLimit } from "../lib/chat-scroller";
import { scrollerNeedsOlderPage } from "../lib/chat-window";
import { commitDeferredTranscript, hasDeferredTranscript } from "../lib/transcript-open";

/** Wait between steps that mount older rows, so input gets through. */
const FILL_GAP_MS = 60;
/** More rows than this arriving at once is history loading in. */
const BURST = 3;

type Held = { chatId: string; items: readonly FeedItem[]; window: FeedWindow };

/** Viewports of rows kept above the view. */
const AHEAD = 1;

const reach = (el: HTMLElement) => Math.max(CHAT_NEAR_BOTTOM_PX, el.clientHeight * AHEAD);
/** Enough for the view and the room above it. */
const firstPx = () => (window.innerHeight || 0) * (1 + AHEAD);
const scrollerOf = (root: HTMLElement | null) => root?.closest<HTMLElement>(".chat-scroll") ?? null;

function opened(chatId: string, items: readonly FeedItem[]): Held {
  return { chatId, items, window: windowFrom(items, openingStart(items, chatAnchorFor(chatId), firstPx())) };
}

/**
 * Index of the first feed row to mount, and a way to mount down from any row at once.
 * Older rows mount as the reader scrolls toward them, without moving what is on screen.
 */
export function useFeedWindow(chatId: string, items: readonly FeedItem[], root: RefObject<HTMLElement | null>) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const held = useRef<Held | null>(null);
  const pending = useRef(false);
  if (!held.current || held.current.chatId !== chatId || (!held.current.items.length && items.length)) held.current = opened(chatId, items);
  else if (held.current.items !== items) {
    const was = held.current;
    const control = chatScrollerFor(scrollerOf(root.current));
    let start = windowStart(items, was.window);
    // The rest of the history arrived above a short tail.
    if (items.length > was.items.length + BURST) {
      if (!control || control.unplaced(chatId) || control.anchorMissing()) start = openingStart(items, chatAnchorFor(chatId), firstPx());
      else if (!was.window.key && control.following()) start = openingStart(items, null, firstPx());
      else if (!was.window.key) control.beforeOlder();
    }
    held.current = { chatId, items, window: windowFrom(items, start) };
  }
  const start = windowStart(items, held.current.window);
  const more = start > 0;

  const moveTo = useCallback((to: number) => {
    const now = held.current!;
    now.window = to <= 0 ? WHOLE_FEED : windowFrom(now.items, to);
    redraw();
  }, []);
  const grow = useCallback((px = FEED_STEP_PX) => {
    const now = held.current!;
    const from = windowStart(now.items, now.window);
    if (pending.current || from <= 0) return;
    pending.current = true;
    chatScrollerFor(scrollerOf(root.current))?.beforeOlder();
    moveTo(feedStart(now.items, from, px));
  }, [root, moveTo]);

  /** Mounts the row at `index` and those after it before returning. */
  const mount = useCallback((index: number) => {
    const now = held.current!;
    if (index < 0 || index >= windowStart(now.items, now.window)) return;
    chatScrollerFor(scrollerOf(root.current))?.beforeOlder();
    flushSync(() => moveTo(feedStart(now.items, index, FEED_ABOVE_PX)));
  }, [root, moveTo]);

  useEffect(() => {
    const el = scrollerOf(root.current);
    if (!el) return;
    const request = () => {
      if (!chatScrollerFor(el)?.readerWantsOlder(reach(el))) return;
      if (hasDeferredTranscript(chatId)) commitDeferredTranscript(chatId);
      grow(FEED_STEP_PX * 1.5);
    };
    // A timer lets the scroller's own listener see this scroll first.
    let timer = 0;
    const onScroll = () => {
      if (timer || el.scrollTop > reach(el)) return;
      timer = window.setTimeout(() => {
        timer = 0;
        request();
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener(CHAT_OLDER_EVENT, request);
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener(CHAT_OLDER_EVENT, request);
    };
  }, [root, chatId, grow]);

  useLayoutEffect(() => {
    const el = scrollerOf(root.current);
    return () => {
      if (el) noteChatLimit(el, 0, false);
    };
  }, [root]);

  useLayoutEffect(() => {
    pending.current = false;
    const el = scrollerOf(root.current);
    if (!el) {
      // Nothing scrolls this feed, so nothing would ask for the rest.
      if (more) moveTo(0);
      return;
    }
    noteChatLimit(el, items.length - start, more);
    chatScrollerFor(el)?.afterOlder();
    if (!more) return;
    if (scrollerNeedsOlderPage(el, true)) {
      grow();
      return;
    }
    // Keep room above the view, so scrolling up rarely meets the top.
    let timer = 0;
    const step = () => {
      timer = 0;
      if (el.clientHeight <= 0) return;
      const control = chatScrollerFor(el);
      if (!control) return moveTo(0);
      if (control.anchorMissing()) grow(Infinity);
      else if (el.scrollTop >= reach(el)) return;
      else if (control.following() || control.readerWantsOlder(reach(el))) grow();
      else timer = window.setTimeout(step, FILL_GAP_MS * 4);
    };
    timer = window.setTimeout(step, FILL_GAP_MS);
    // A hidden pane gets its size later.
    const watch =
      el.clientHeight <= 0 && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!timer) timer = window.setTimeout(step, FILL_GAP_MS);
          })
        : null;
    watch?.observe(el);
    return () => {
      window.clearTimeout(timer);
      watch?.disconnect();
    };
  }, [root, items, start, more, grow, moveTo]);

  return { start, mount };
}
