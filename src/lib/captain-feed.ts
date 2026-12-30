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

function sameSpeaker(left: ChannelItem, right: ChannelItem): boolean {
  if (left.kind !== right.kind || left.kind === "handoff" || left.kind === "note") return false;
  if (left.kind === "teammate" && right.kind === "teammate") return left.id === right.id && left.name === right.name;
  return true;
}

/** Where time marks go and which posts stack together. */
export function feedSlots(items: readonly ChannelItem[]): FeedSlot[] {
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
    if (left.kind === "teammate" && right.kind === "teammate" && left.status !== right.status) continue;
    slots[i].joinsPrev = true;
    slots[i - 1].joinsNext = true;
  }
  return slots;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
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
