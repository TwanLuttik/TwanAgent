// Gathers bursts of events and words them as notifications. Pure.
import { isAsk, type CaptainEvent, type Category, type EventKind } from "./events.ts";

export type Notice = {
  /** Posting again under the same id replaces the earlier one. */
  id: string;
  /** Captains this is about. One, except for a summary. */
  captains: string[];
  hostId: string;
  captainId: string;
  name: string;
  kind: EventKind | "summary";
  title: string;
  subtitle: string;
  body: string;
  /** Replaces quietly, without sound or banner. */
  quiet: boolean;
};

export const SUMMARY = "captains:summary";
export const noticeId = (captainId: string) => `captain:${captainId}`;

/** How long an event waits for company. */
export const HOLD: Record<Category, number> = { attention: 800, failures: 1500, replies: 2500 };
const MAX_HOLD = 6000;
/** A repeat for the same captain within this updates without a sound. */
export const REPEAT = 30000;
/** More captains than this at once become one summary. */
export const MOST = 3;

const RANK: Record<Category, number> = { replies: 0, failures: 1, attention: 2 };
export type Held = { events: CaptainEvent[]; first: number; due: number };
export const NOTHING: Held = { events: [], first: 0, due: 0 };

/** Adds events, keeping one per captain: a standing ask, else the latest. */
export function hold(h: Held, events: readonly CaptainEvent[], now: number): Held {
  if (!events.length) return h;
  const list = [...h.events];
  for (const e of events) {
    const i = list.findIndex((x) => x.captainId === e.captainId);
    if (i < 0) list.push(e);
    else if (isAsk(e.kind) || !isAsk(list[i].kind)) list[i] = e;
  }
  const first = h.events.length ? h.first : now;
  const wait = Math.min(...list.map((e) => HOLD[e.category]));
  return { events: list, first, due: Math.min(now + wait, first + MAX_HOLD) };
}

export function release(h: Held, drop: (e: CaptainEvent) => boolean): Held {
  const events = h.events.filter((e) => !drop(e));
  return events.length === h.events.length ? h : events.length ? { ...h, events } : NOTHING;
}

const LABEL: Record<EventKind, string> = {
  reply: "Replied",
  finished: "Finished work",
  question: "Has a question",
  approval: "Needs approval",
  desktop: "Needs you on desktop",
  findings: "Findings to review",
  failure: "Couldn't continue",
};
const FALLBACK: Record<EventKind, string> = {
  reply: "Open the chat to read the reply.",
  finished: "Open the chat to see what's new.",
  question: "Open the chat to answer.",
  approval: "Open the chat to review it.",
  desktop: "Finish this step in TwanAgent on your desktop.",
  findings: "Open the chat to pick what to act on.",
  failure: "Something went wrong. Open the chat for details.",
};

export function clip(text: string, max = 220): string {
  const flat = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:]+$/, "")}…`;
}

export const labelOf = (e: Pick<CaptainEvent, "kind" | "count">) => (e.kind === "approval" && e.count > 1 ? `${e.count} approvals waiting` : LABEL[e.kind]);

export function noticeFor(e: CaptainEvent, quiet = false): Notice {
  let body = clip(e.text) || FALLBACK[e.kind];
  if (e.kind === "failure") body = body.charAt(0).toUpperCase() + body.slice(1);
  return { id: noticeId(e.captainId), captains: [e.captainId], hostId: e.hostId, captainId: e.captainId, name: e.name, kind: e.kind, title: e.name, subtitle: labelOf(e), body, quiet };
}

function names(list: string[]) {
  if (list.length <= 3) return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${list.slice(0, 2).join(", ")} and ${list.length - 2} more`;
}

/** Last time each captain made a sound, with the category. */
export type Rung = Map<string, { at: number; category: Category }>;

/** What to post for a batch. Updates `rung`. */
export function notices(events: readonly CaptainEvent[], now: number, rung: Rung): Notice[] {
  const sorted = [...events].sort((a, b) => RANK[b.category] - RANK[a.category]);
  const one = (e: CaptainEvent) => {
    const last = rung.get(e.captainId);
    const quiet = !!last && now - last.at < REPEAT && RANK[e.category] <= RANK[last.category] && !isAsk(e.kind);
    if (!quiet) rung.set(e.captainId, { at: now, category: e.category });
    return noticeFor(e, quiet);
  };
  for (const [id, r] of rung) if (now - r.at >= REPEAT) rung.delete(id);
  if (sorted.length <= MOST) return sorted.map(one);
  // What needs the user keeps its own notification when there are few of those.
  const urgent = sorted.filter((e) => e.category !== "replies");
  const apart = urgent.length < MOST ? urgent : [];
  const rest = sorted.filter((e) => !apart.includes(e));
  if (rest.length < 2) return sorted.map(one);
  const asking = rest.some((e) => e.category === "attention");
  const summary: Notice = {
    id: SUMMARY,
    captains: rest.map((e) => e.captainId),
    hostId: "",
    captainId: "",
    name: "",
    kind: "summary",
    title: asking ? `${rest.length} captains have news` : `${rest.length} captains finished`,
    subtitle: "",
    body: names(rest.map((e) => e.name)),
    quiet: apart.length > 0,
  };
  return [...apart.map(one), summary];
}
