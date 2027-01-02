import { plainPreview } from "./captain-member.ts";
import type { FeedItem } from "./captain-timeline.ts";
import type { ChatAnchor } from "./chat-scroll.ts";

/** Which rows of a long captain feed are mounted. Older rows mount as the reader scrolls up. */

/** Estimated pixels mounted when a feed opens. */
export const FEED_FIRST_PX = 1400;
/** Estimated pixels added each time the reader nears the top. */
export const FEED_STEP_PX = 1200;
/** Estimated pixels kept above a row the view jumps to. */
export const FEED_ABOVE_PX = 500;
/** Fewer hidden rows than this mount along with the rest. */
const SLACK = 4;
/** The fewest rows a feed opens with. */
const FEWEST = 8;

function textHeight(text: string, most = 1600): number {
  let lines = 0;
  for (let from = 0; from < text.length && lines < 100; ) {
    const end = text.indexOf("\n", from);
    const stop = end < 0 ? text.length : end;
    lines += Math.max(1, Math.ceil((stop - from) / 80));
    from = stop + 1;
  }
  return Math.min(most, 30 + lines * 18);
}

/** A low guess of a row's height, so a guess that is off mounts too much rather than too little. */
export function guessedFeedHeight(item: FeedItem): number {
  switch (item.kind) {
    case "user":
      return (item.images.length ? 120 : 0) + (item.request ? 80 : textHeight(item.text));
    case "captain":
      return item.ask ? textHeight(item.text) + 40 : textHeight(item.text);
    case "handoff":
    case "brief":
      return textHeight(item.text) + 20;
    case "note":
    case "event":
      return 32;
    case "steps":
      return item.steps.shots.length ? 200 : 30;
    case "plan":
      return 44;
    case "card": {
      const card = item.card;
      if (card.kind === "chart") return 200;
      if (card.kind === "stats") return 110;
      return 50 + Math.min(6, card.kind === "files" ? card.files.length : card.findings.length) * 32;
    }
    case "team":
      return item.runs.length === 1 ? 110 : 44 + item.runs.length * 48;
    default:
      return 70;
  }
}

/** Index where rows worth `px` above `end` begin. */
export function feedStart(items: readonly FeedItem[], end: number, px: number, least = 1): number {
  let at = Math.min(end, items.length);
  let height = 0;
  while (at > 0 && (height < px || end - at < least)) height += guessedFeedHeight(items[--at]);
  return at < SLACK ? 0 : at;
}

/** The top of the mounted rows. An empty key mounts everything. */
export type FeedWindow = { key: string; /** Rows mounted, for when the key is gone. */ count: number };

export const WHOLE_FEED: FeedWindow = { key: "", count: 0 };

export function windowFrom(items: readonly FeedItem[], start: number): FeedWindow {
  return start <= 0 || start >= items.length ? WHOLE_FEED : { key: items[start].key, count: items.length - start };
}

/** First mounted index. New rows at the end never push older ones out. */
export function windowStart(items: readonly FeedItem[], held: FeedWindow): number {
  if (!held.key) return 0;
  const guess = items.length - held.count;
  if (items[guess]?.key === held.key) return guess;
  const at = items.findIndex((item) => item.key === held.key);
  return at >= 0 ? at : Math.max(0, guess);
}

/** Where a feed opens: its end, or far enough up to show the place the reader left. */
export function openingStart(items: readonly FeedItem[], anchor: Pick<ChatAnchor, "prompt" | "fromEnd"> | null, px = FEED_FIRST_PX): number {
  const start = feedStart(items, items.length, Math.max(FEED_FIRST_PX, px), FEWEST);
  if (!anchor || !start) return start;
  let at = items.findIndex((item) => item.key === anchor.prompt);
  if (at < 0) at = Math.max(0, items.length - 1 - anchor.fromEnd);
  return Math.min(start, feedStart(items, at, FEED_ABOVE_PX));
}

function said(item: FeedItem): string {
  if (item.kind === "team") return item.runs.map((run) => `${run.name} ${run.report?.text ?? ""}`).join(" ");
  if (item.kind === "captain" && item.ask) return `${item.ask.question} ${item.text}`;
  return item.text;
}

const flat = (text: string) => text.replace(/\s+/g, " ").toLowerCase();

/** What a quote is looked up by. */
export const quoteNeedle = (quote: string) => quote.replace(/…$/, "").slice(0, 60).toLowerCase();

/** Index of the newest row before `before` that a quote may have come from, or -1. */
export function quotedRow(items: readonly FeedItem[], before: number, quote: string): number {
  const needle = quoteNeedle(quote);
  if (!needle) return -1;
  for (let i = Math.min(before, items.length) - 1; i >= 0; i--) {
    const text = said(items[i]);
    if (flat(text).includes(needle) || flat(plainPreview(text, Math.max(280, text.length))).includes(needle)) return i;
  }
  return -1;
}
