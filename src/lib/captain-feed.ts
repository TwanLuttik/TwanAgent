import type { ChannelItem } from "./captain.ts";
import { formatMessageTime } from "./relative-time.ts";

/** A pause this long starts a new stretch of conversation under its own time. */
const BREAK_MS = 30 * 60_000;

export type FeedSlot = {
  /** Time shown centered above this post. Empty inside a stretch. */
  at: string;
  /** The post above is the same speaker, close in time. */
  joinsPrev: boolean;
  joinsNext: boolean;
};

type FeedPost = { kind: string; text: string; at?: string; id?: string; name?: string; request?: object };

function sameSpeaker(left: FeedPost, right: FeedPost): boolean {
  if (left.kind !== right.kind) return false;
  // A request drawn as a card stands apart from bubbles.
  if (left.request || right.request) return false;
  if (left.kind === "teammate") return left.id === right.id && left.name === right.name;
  return left.kind === "user" || left.kind === "captain";
}

/** Where time marks go and which posts stack together. */
export function feedSlots(items: readonly (ChannelItem | FeedPost)[]): FeedSlot[] {
  let last = NaN;
  const slots = items.map((item): FeedSlot => {
    const at = item.at?.trim() ?? "";
    const then = Date.parse(at);
    if (!Number.isFinite(then)) return { at: "", joinsPrev: false, joinsNext: false };
    const marked = !Number.isFinite(last) || then - last >= BREAK_MS || !sameDay(new Date(last), new Date(then));
    last = then;
    return { at: marked ? at : "", joinsPrev: false, joinsNext: false };
  });
  for (let i = 1; i < items.length; i++) {
    if (slots[i].at || !sameSpeaker(items[i - 1], items[i])) continue;
    // Each status of a teammate needs its own heading.
    const [left, right] = [items[i - 1], items[i]];
    if ("status" in left && "status" in right && left.status !== right.status) continue;
    slots[i].joinsPrev = true;
    slots[i - 1].joinsNext = true;
  }
  return slots;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** More posts than this at once is history loading in. */
const MOST_ARRIVALS = 3;

function samePost(left: FeedPost, right: FeedPost): boolean {
  return left.kind === right.kind && left.text === right.text;
}

/** Index of the first post that just arrived at the end of the feed, or -1. */
export function firstArrival(before: readonly FeedPost[], after: readonly FeedPost[]): number {
  const grown = after.length - before.length;
  if (grown <= 0 || grown > MOST_ARRIVALS) return -1;
  const [head] = before;
  // Older posts filled in above the ones on screen.
  if (head && !samePost(head, after[0]) && after.slice(1, grown + 1).some((item) => samePost(head, item))) return -1;
  return before.length;
}

/** `Today 9:41 AM`, `Yesterday 9:41 AM`, a weekday within the week, then a date. */
export function feedTimeLabel(iso: string, nowMs = Date.now()): { day: string; time: string } {
  const time = formatMessageTime(iso);
  if (!time) return { day: "", time: "" };
  const then = new Date(iso);
  const now = new Date(nowMs);
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(then)) / 86_400_000);
  let day: string;
  if (days === 0) day = "Today";
  else if (days === 1) day = "Yesterday";
  else if (days > 1 && days < 7) day = then.toLocaleDateString([], { weekday: "long" });
  else
    day = then.toLocaleDateString([], {
      month: "short",
      day: "numeric",
      ...(then.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    });
  return { day, time };
}
