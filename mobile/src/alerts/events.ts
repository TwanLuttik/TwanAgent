// Turns successive captain lists into events worth telling the user about.
// Pure: no timers, storage, or React Native. `Memory` is plain JSON and survives restarts.
import type { Captain, NewsKind } from "../protocol/types.ts";

export type Category = "replies" | "attention" | "failures";
export type EventKind = "reply" | "finished" | "question" | "approval" | "desktop" | "findings" | "failure";

export type CaptainEvent = {
  /** Unique per occurrence, stable across restarts. */
  id: string;
  kind: EventKind;
  category: Category;
  hostId: string;
  captainId: string;
  name: string;
  project: string;
  /** What was said or asked. May be empty. */
  text: string;
  /** Approvals waiting, for `approval`. */
  count: number;
  at: number;
  /** The user started this work from the phone. */
  mine: boolean;
};

/** Something a delivered notification was about no longer holds. */
export type Settled = { captainId: string; why: "answered" | "read" | "gone" };

export const categoryOf = (k: EventKind): Category => (k === "reply" || k === "finished" ? "replies" : k === "failure" ? "failures" : "attention");
export const isAsk = (k: EventKind) => k === "question" || k === "approval" || k === "desktop";

export type Phase = "idle" | "working" | "asking" | "error";

export function phaseOf(c: Captain): Phase {
  if (c.status === "needs_you" || c.approvals > 0) return "asking";
  if (c.status === "working" || c.members_active > 0 || c.news?.pending) return "working";
  return c.status === "error" ? "error" : "idle";
}

type Mark = {
  host: string;
  /** Whether the host sent `news`. Switching sources starts over. */
  rich: boolean;
  phase: Phase;
  /** Recent news ids, newest last. */
  news: string[];
  /** Recent ask ids, newest last. */
  asks: string[];
  /** The ask standing now. */
  ask: string;
  approvals: number;
  unread: boolean;
  updated: number;
  /** Hash of the preview. */
  preview: number;
  /** Hash of the preview when work began. */
  before: number;
  /** Members took part in the work under way. */
  team: boolean;
  /** When the captain dropped out of the list. */
  gone?: number;
};

export type Memory = { v: 1; owner: string; hosts: Record<string, number>; captains: Record<string, Mark> };

export const emptyMemory = (owner: string): Memory => ({ v: 1, owner, hosts: {}, captains: {} });

const HOUR = 3600000;
/** News older than this is not announced. */
export const STALE = 24 * HOUR;
/** A host not heard from for this long starts over quietly. */
export const FORGET = 72 * HOUR;
const KEEP = 6;

export function parseMemory(raw: string | null | undefined, owner: string): Memory {
  try {
    const m = raw ? (JSON.parse(raw) as Memory) : null;
    if (!m || m.v !== 1 || m.owner !== owner || !m.hosts || typeof m.hosts !== "object" || !m.captains || typeof m.captains !== "object") return emptyMemory(owner);
    const captains: Record<string, Mark> = {};
    for (const [id, k] of Object.entries(m.captains)) {
      if (k && typeof k.host === "string" && Array.isArray(k.news) && Array.isArray(k.asks) && typeof k.phase === "string") captains[id] = k;
    }
    return { v: 1, owner, hosts: { ...m.hosts }, captains };
  } catch {
    return emptyMemory(owner);
  }
}

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Text as the gateway flattens it for a preview. */
const squash = (s: string) => s.replace(/[*`#]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** Whether a list preview shows something the user wrote. */
export function isOwn(preview: string, sent: readonly string[]): boolean {
  const p = squash(preview).replace(/(…|\.\.\.)$/, "").trim();
  if (!p) return false;
  return sent.some((s) => {
    const t = squash(s);
    if (!t) return false;
    // Queued messages arrive joined, and long previews are cut.
    return t === p || (p.length >= 40 && t.startsWith(p)) || (p.startsWith(`${t} `) && sent.some((o) => o !== s && p.slice(t.length + 1).startsWith(squash(o).slice(0, 40))));
  });
}

const remember = (list: string[], id: string) => (!id || list.includes(id) ? list : [...list, id].slice(-KEEP));
const FAILURE = /^couldn't continue:?\s*/i;
const unfailed = (t: string) => t.replace(FAILURE, "");

function askOf(c: Captain): { key: string; kind: EventKind; text: string } | null {
  if (phaseOf(c) !== "asking") return null;
  const a = c.news?.ask;
  if (a) return { key: a.id, kind: a.kind, text: a.text };
  if (c.approvals > 0) return { key: "approval", kind: "approval", text: "" };
  if (/desktop/i.test(c.status_text)) return { key: `desktop:${c.status_text}`, kind: "desktop", text: c.status_text };
  return { key: `question:${hash(c.preview)}`, kind: "question", text: c.preview };
}

function markOf(host: string, c: Captain, prev?: Mark): Mark {
  const phase = phaseOf(c);
  const ask = askOf(c);
  const preview = hash(c.preview);
  const busy = phase === "working" || phase === "asking";
  const wasBusy = prev && (prev.phase === "working" || prev.phase === "asking");
  return {
    host,
    rich: !!c.news,
    phase,
    news: remember(prev?.news ?? [], c.news?.id ?? ""),
    asks: c.news?.ask ? remember(prev?.asks ?? [], c.news.ask.id) : (prev?.asks ?? []),
    ask: ask?.key ?? "",
    approvals: c.approvals,
    unread: c.unread,
    updated: c.updated_at,
    preview,
    // While working, the preview is usually the user's own message.
    before: busy && wasBusy ? prev.before : preview,
    team: busy && (c.members_active > 0 || (!!wasBusy && !!prev?.team)),
  };
}

export type Context = {
  now: number;
  /** Captains the user set to work from this phone. */
  mine?: ReadonlySet<string>;
  /** Captains the user just stopped from this phone. */
  stopped?: ReadonlySet<string>;
  /** What the user recently sent each captain. */
  sent?: (captainId: string) => readonly string[];
};

export type Detected = { memory: Memory; events: CaptainEvent[]; settled: Settled[]; /** Something worth saving changed. */ changed: boolean };

const KIND: Record<NewsKind, EventKind> = { reply: "reply", finished: "finished", findings: "findings", error: "failure" };

/**
 * Compares one host's full list with what was seen before. The first list of a
 * host, and any captain seen for the first time, only set the baseline.
 */
export function detect(memory: Memory, hostId: string, captains: readonly Captain[], ctx: Context): Detected {
  const { now } = ctx;
  const heard = memory.hosts[hostId];
  const fresh = heard === undefined || now - heard > FORGET;
  const marks = { ...memory.captains };
  const events: CaptainEvent[] = [];
  const settled: Settled[] = [];
  // Saving the time alone isn't worth a write more than once an hour.
  let changed = fresh || now - heard > HOUR;
  const hosts = changed ? { ...memory.hosts, [hostId]: now } : memory.hosts;
  const present = new Set<string>();

  for (const c of captains) {
    if (c.child_phase === "closed") continue;
    present.add(c.id);
    const prev = marks[c.id];
    const mine = !!ctx.mine?.has(c.id);
    const known = prev && !fresh && prev.rich === !!c.news ? prev : undefined;
    // A captain started from here before it was ever listed has nothing old to hide.
    const base = known ?? (!prev && !fresh && mine ? { ...markOf(hostId, c), phase: "idle" as Phase, news: [], asks: [], ask: "", approvals: 0, unread: false, before: 0, updated: 0 } : undefined);
    const next = markOf(hostId, c, base);
    marks[c.id] = next;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) changed = true;
    if (!base) continue;

    const sent = ctx.sent?.(c.id) ?? [];
    const add = (kind: EventKind, key: string, text: string, at = now) =>
      events.push({ id: `${c.id}:${key}`, kind, category: categoryOf(kind), hostId, captainId: c.id, name: c.name || "Captain", project: c.project, text: text.trim(), count: kind === "approval" ? Math.max(1, c.approvals) : 0, at: at || now, mine });

    const ask = askOf(c);
    if (ask) {
      // Answering one of several approvals uncovers an older one.
      const isNew = c.news?.ask ? !base.asks.includes(ask.key) && !(ask.kind === "approval" && c.approvals < base.approvals) : base.ask !== ask.key || c.approvals > base.approvals;
      if (isNew) add(ask.kind, `${ask.key}:${c.news?.ask ? "" : `${c.updated_at}:${c.approvals}`}`, isOwn(ask.text, sent) ? "" : ask.text);
      // News that came with a question is covered by it.
      continue;
    }
    if (base.ask) settled.push({ captainId: c.id, why: "answered" });
    if (next.phase === "working") {
      // Held back until the work settles.
      next.news = base.news;
      if (!c.news && base.phase === "working" && next.preview !== base.preview && isOwn(c.preview, sent)) next.before = next.preview;
      continue;
    }
    const hushed = !!ctx.stopped?.has(c.id);

    if (c.news) {
      const n = c.news;
      if (!n.id) continue;
      if (base.news.includes(n.id)) {
        if (n.seen && base.unread && !c.unread) settled.push({ captainId: c.id, why: "read" });
        continue;
      }
      if (n.seen || hushed || (n.at > 0 && now - n.at > STALE)) continue;
      const kind = KIND[n.kind];
      if (kind !== "failure" && isOwn(n.text, sent)) continue;
      add(kind, n.id, kind === "failure" ? unfailed(n.text) : n.text, n.at);
      continue;
    }

    // Older hosts: infer from status, preview, and unread.
    if (base.unread && !c.unread) settled.push({ captainId: c.id, why: "read" });
    if (hushed || (c.updated_at > 0 && now - c.updated_at > STALE)) continue;
    const key = `${c.updated_at}:${next.preview}`;
    const wasBusy = base.phase === "working";
    const rose = c.unread && !base.unread;
    const moved = next.preview !== base.preview;
    const own = isOwn(c.preview, sent);
    const text = own ? "" : c.preview;
    if (next.phase === "error") {
      if (base.phase !== "error" || (moved && c.updated_at > base.updated)) add("failure", key, unfailed(text), c.updated_at);
      continue;
    }
    if (base.phase === "asking") {
      // Answered elsewhere. Only a reply that already landed counts.
      if (!rose && !(mine && moved && !own && c.preview)) continue;
    } else if (wasBusy) {
      const said = !!c.preview && !own && next.preview !== base.before;
      if (!said && !rose) continue;
    } else {
      // The preview doesn't say who wrote it, so a change alone may be the user's own message.
      const answered = mine && moved && !own && !!c.preview && c.updated_at > base.updated;
      if (!rose && !answered) continue;
    }
    add(base.team || (rose && !mine) ? "finished" : "reply", key, wasBusy && next.preview === base.before ? "" : text, c.updated_at);
  }

  for (const [id, m] of Object.entries(marks)) {
    if (m.host !== hostId || present.has(id)) continue;
    if (m.gone === undefined) {
      // Hosts skip a captain they briefly can't read, so its mark stays a while.
      marks[id] = { ...m, gone: now };
      settled.push({ captainId: id, why: "gone" });
      changed = true;
    } else if (now - m.gone > FORGET) {
      delete marks[id];
      changed = true;
    }
  }
  return { memory: { ...memory, hosts, captains: marks }, events, settled, changed };
}
