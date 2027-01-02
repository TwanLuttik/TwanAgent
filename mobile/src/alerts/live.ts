// What the Live Activity shows: which captains count, which one leads, and the
// compact state handed to iOS. Pure: no timers, storage, or React Native.
import { CAPTAIN_AVATAR_SIZE, captainAvatarFrame } from "../lib/avatar.ts";
import { tintOf, type RGB } from "../lib/tint.ts";
import { b64, unb64 } from "../protocol/bytes.ts";
import type { Captain, Plan } from "../protocol/types.ts";
import { clip, labelOf } from "./coalesce.ts";
import type { CaptainEvent, EventKind } from "./events.ts";
import type { Activity, Frame } from "./pipeline.ts";
import { LOST, SETTLE } from "./work.ts";

export type LivePhase = "working" | "asking" | "done" | "failed";

/** Mirrors `ContentState` in modules/captain-alerts/ios/CaptainActivity.swift. Times are Unix seconds. */
export type LiveState = {
  id: string;
  name: string;
  project: string;
  phase: LivePhase;
  /** A word or two: "Working", "Needs approval", "Replied". */
  label: string;
  /** The current step, status, or outcome. */
  status: string;
  /** Steps done of `total`. `total` is 0 when progress is unknown. */
  done: number;
  total: number;
  since: number;
  /** When work ended, or 0. */
  ended: number;
  /** When this was last confirmed. */
  updated: number;
  /** Captains active in all, this one included. */
  count: number;
  members: number;
  /** Colors as 0xRRGGBB: the avatar's gradient, the wash, and a legible accent. */
  from: number;
  to: number;
  wash: number;
  wash2: number;
  mark: number;
  seed: number;
  /** The avatar's dots, from `packAvatar`. Empty when there was no room. */
  pixels: string;
  /** Accents of up to three other active captains. */
  others: number[];
  link: string;
};

/** iOS allows 4 KB for attributes and state together. */
export const BUDGET = 2600;

// ---------- links ----------

const enc = encodeURIComponent;

/** Opens one captain. The widget uses the same shape. */
export function captainLink(scheme: string, t: { hostId: string; captainId: string; name: string }) {
  return `${scheme}://captain?id=${enc(t.captainId)}&host=${enc(t.hostId)}${t.name ? `&name=${enc(t.name)}` : ""}`;
}

export function parseCaptainLink(url: string | null | undefined): { hostId: string; captainId: string; name: string } | null {
  const m = /^twanagent(?:-dev)?:\/\/\/?captain\/?\?([^#]*)/i.exec((url ?? "").trim());
  if (!m) return null;
  const q: Record<string, string> = {};
  for (const part of m[1].split("&")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    try {
      q[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1).replace(/\+/g, " "));
    } catch {
      return null;
    }
  }
  const captainId = q.id ?? "";
  const hostId = q.host ?? "";
  if (!captainId || captainId.length > 200 || hostId.length > 200) return null;
  return { hostId, captainId, name: (q.name ?? "").slice(0, 80) };
}

// ---------- avatar ----------

const DOTS = CAPTAIN_AVATAR_SIZE * CAPTAIN_AVATAR_SIZE;
const packed = new Map<number, string>();

/** The still avatar frame at three bits a dot: 512 characters. */
export function packAvatar(seed: number): string {
  const held = packed.get(seed);
  if (held) return held;
  const px = captainAvatarFrame(seed, 0);
  const out = new Uint8Array((DOTS * 3) / 8);
  for (let i = 0; i < DOTS; i++) {
    const bit = i * 3;
    const v = (px[i] & 7) << (13 - (bit & 7));
    out[bit >> 3] |= v >> 8;
    if ((bit >> 3) + 1 < out.length) out[(bit >> 3) + 1] |= v & 255;
  }
  const text = b64(out);
  if (packed.size > 32) packed.clear();
  packed.set(seed, text);
  return text;
}

export function unpackAvatar(text: string): Uint8Array {
  const bytes = unb64(text, (DOTS * 3) / 8);
  const px = new Uint8Array(DOTS);
  for (let i = 0; i < DOTS; i++) {
    const bit = i * 3;
    const v = (bytes[bit >> 3] << 8) | (bytes[(bit >> 3) + 1] ?? 0);
    px[i] = (v >> (13 - (bit & 7))) & 7;
  }
  return px;
}

export const rgbInt = (c: RGB) => (Math.round(c[0]) << 16) | (Math.round(c[1]) << 8) | Math.round(c[2]);

// ---------- size ----------

const width = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

export function bytesOf(text: string): number {
  let n = 0;
  for (const ch of text) n += width(ch.codePointAt(0)!);
  return n;
}

/** One line of plain text within `max` UTF-8 bytes. */
export function fit(text: string, max: number): string {
  // Control characters and lone surrogates would bloat or break the JSON.
  const flat = clip(text.replace(/[\u0000-\u001f\u007f]/g, " "), max)
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])/g, "")
    .replace(/(^|[^\ud800-\udbff])[\udc00-\udfff]+/g, "$1");
  if (bytesOf(flat) <= max) return flat;
  let out = "";
  let n = 3;
  for (const ch of flat) {
    n += width(ch.codePointAt(0)!);
    if (n > max) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export const sizeOf = (s: LiveState) => bytesOf(JSON.stringify(s));

/** Drops decoration, then trims text, until the state fits. */
export function within(s: LiveState, budget = BUDGET): LiveState {
  if (sizeOf(s) <= budget) return s;
  let t = { ...s, link: s.link.replace(/&name=.*$/, ""), project: "" };
  if (sizeOf(t) <= budget) return t;
  t = { ...t, pixels: "", status: fit(t.status, 120), name: fit(t.name, 48) };
  if (sizeOf(t) <= budget) return t;
  return { ...t, id: "", link: t.link.replace(/:\/\/.*$/, "://") };
}

// ---------- following ----------

/** Work started elsewhere must run this long before an activity appears. */
export const SHOW_AFTER = 3000;
/** How long a question that came out of followed work keeps its place. */
export const ASK_FOR = 30 * 60000;
/** A remembered start older than this belongs to earlier work. */
const LONGEST_RUN = 8 * 3600000;

export type Result = { phase: "done" | "failed" | "asking" | "quiet"; label: string; text: string };

export type Track = {
  id: string;
  host: string;
  since: number;
  mine: boolean;
  /** `starting`: sent from here, not yet seen working. `settling`: looks idle, may carry on. */
  state: "starting" | "working" | "asking" | "settling" | "over";
  at: number;
  /** When its host went missing, or 0. */
  away: number;
  /** The user looked at the standing question. */
  read: boolean;
  result: Result | null;
  /** Last known. Null for a track restored after a relaunch whose host hasn't answered. */
  a: Activity | null;
};

export type Board = { tracks: Track[]; /** Dismissed by the user until this work ends. */ hushed: string[] };
export const EMPTY: Board = { tracks: [], hushed: [] };

const QUIET: Result = { phase: "quiet", label: "", text: "" };
const DONE: Result = { phase: "done", label: "Done", text: "" };
const FAILED: Result = { phase: "failed", label: "Couldn't continue", text: "" };

function resultOf(e: CaptainEvent): Result {
  if (e.category === "failures") return { ...FAILED, text: e.text };
  if (e.kind === "findings") return { phase: "asking", label: labelOf(e), text: e.text };
  return { phase: "done", label: labelOf(e), text: e.text };
}

const eligible = (a: Activity, mine: boolean) => mine || !a.captain.news?.muted;

function startOf(a: Activity, now: number) {
  const began = a.detail?.began ?? 0;
  const since = Math.min(a.since, now);
  return began > 0 && began < since && now - began < LONGEST_RUN ? began : since;
}

/** Advances what is followed. `viewing` is the chat on screen. */
export function follow(board: Board, f: Frame, viewing: string | null = null): Board {
  const now = f.at;
  const byId = new Map(f.captains.map((a) => [a.captain.id, a]));
  const listed = new Set(f.listed ?? f.captains.map((a) => a.hostId));
  const tracks: Track[] = [];
  const seen = new Set<string>();

  for (const old of board.tracks) {
    if (old.state === "over") continue;
    seen.add(old.id);
    const a = byId.get(old.id) ?? null;
    const e = f.events.find((x) => x.captainId === old.id);
    const end = f.ended.find((x) => x.job.captainId === old.id)?.outcome;
    const t: Track = { ...old, a: a ?? old.a, host: a?.hostId ?? old.host, mine: old.mine || !!a?.mine || !!e?.mine };
    const to = (state: Track["state"], more: Partial<Track> = {}) => void tracks.push({ ...t, state, at: state === t.state ? t.at : now, ...more });
    const over = (result: Result) => to("over", { result });

    if (end === "stopped") {
      over(QUIET);
      continue;
    }
    if (!a) {
      const away = t.away || now;
      if (listed.has(t.host) || (f.hosts && !f.hosts.includes(t.host)) || now - away > LOST) over(QUIET);
      else tracks.push({ ...t, away });
      continue;
    }
    if (!eligible(a, t.mine)) {
      over(QUIET);
      continue;
    }
    if (!a.online) {
      const away = t.away || now;
      if (now - away > LOST) over(QUIET);
      else tracks.push({ ...t, away });
      continue;
    }
    t.away = 0;
    const waiting = t.state === "starting" && a.mine;

    if (a.phase === "working") {
      const began = a.detail?.began ?? 0;
      const since = began > 0 && began < t.since && now - began < LONGEST_RUN && !t.mine ? began : t.since;
      to("working", { since, read: false, result: null });
    } else if (waiting) {
      tracks.push(t);
    } else if (a.phase === "asking") {
      const at = t.state === "asking" ? t.at : now;
      const here = viewing === t.id;
      // Looked at and left unanswered, or left standing too long.
      if ((t.read && !here) || now - at > ASK_FOR) over(QUIET);
      else to("asking", { read: t.read || here, result: null });
    } else if (e && e.category !== "attention") over(resultOf(e));
    else if (e?.kind === "findings") over(resultOf(e));
    else if (t.state === "asking") over(QUIET);
    else if (end === "failed" || a.phase === "error") over(FAILED);
    else if (t.state === "starting") over(QUIET);
    else if (end === "done" || (t.state === "settling" && now - t.at >= SETTLE)) over(t.result ?? DONE);
    // Keeps showing the work in case it carries on.
    else to("settling", { a: old.a ?? a });
  }

  for (const a of f.captains) {
    const id = a.captain.id;
    if (seen.has(id) || !a.online || !eligible(a, a.mine)) continue;
    if (a.phase !== "working" && !a.mine) continue;
    tracks.push({ id, host: a.hostId, since: a.phase === "working" ? startOf(a, now) : now, mine: a.mine, state: a.phase === "working" ? "working" : "starting", at: now, away: 0, read: false, result: null, a });
  }

  // A dismissal lasts as long as that work does.
  const hushed = board.hushed.filter((id) => {
    const a = byId.get(id);
    if (a) return !a.online || a.phase === "working" || a.phase === "asking" || a.mine;
    const host = board.tracks.find((t) => t.id === id)?.host;
    if (host) return !listed.has(host) && !(f.hosts && !f.hosts.includes(host));
    return f.hosts ? f.hosts.some((h) => !listed.has(h)) : listed.size === 0;
  });
  return { tracks, hushed };
}

/** Ends whatever was only waiting to settle. */
export const settleAll = (b: Board): Board => ({ ...b, tracks: b.tracks.map((t) => (t.state === "settling" ? { ...t, state: "over", result: t.result ?? DONE } : t)) });

/** The user acted on this captain: it may show again. */
export function engaged(b: Board, id: string, now: number): Board {
  return {
    hushed: b.hushed.filter((x) => x !== id),
    tracks: b.tracks.map((t) => (t.id === id && t.state !== "over" ? { ...t, mine: true, read: false, ...(t.state === "asking" ? { state: "starting" as const, at: now } : {}) } : t)),
  };
}

export function dismiss(b: Board): Board {
  return { tracks: b.tracks, hushed: [...new Set([...b.hushed, ...b.tracks.filter((t) => t.state !== "over").map((t) => t.id)])] };
}

/** After the app slept, hosts get a fresh chance to answer. */
export const woke = (b: Board): Board => ({ ...b, tracks: b.tracks.map((t) => (t.away ? { ...t, away: 0 } : t)) });

/** What is worth showing, the most relevant first. */
export function ranked(b: Board, o: { current?: string | null; viewing?: string | null } = {}): Track[] {
  const live = b.tracks.filter((t) => t.state !== "over" && !b.hushed.includes(t.id));
  const ids = new Set(live.map((t) => t.id));
  // A helper captain is part of its parent's work.
  const shown = live.filter((t) => t.mine || !t.a?.captain.parent_id || !ids.has(t.a.captain.parent_id));
  const score = (t: Track) => (t.state === "asking" ? 16 : 0) + (t.mine ? 8 : 0) + (t.away || !t.a ? 0 : 4) + (t.state === "settling" ? 0 : 2) + (t.id === o.viewing ? 1.5 : 0) + (t.id === o.current ? 1 : 0);
  return shown.sort((x, y) => score(y) - score(x) || y.since - x.since || (x.id < y.id ? -1 : 1));
}

/** Whether an activity should appear now, and if not yet, when to look again. */
export function due(list: readonly Track[], now: number): { now: boolean; wait: number } {
  let wait = 0;
  for (const t of list) {
    if (!t.a || t.away || (t.state !== "working" && t.state !== "starting")) continue;
    const left = t.mine ? 0 : t.at + SHOW_AFTER - now;
    if (left <= 0) return { now: true, wait: 0 };
    wait = wait ? Math.min(wait, left) : left;
  }
  return { now: false, wait };
}

/** When `follow` next changes something by time alone, or 0. */
export function nextChange(b: Board, now: number): number {
  let wait = 0;
  for (const t of b.tracks) {
    const at = t.away ? t.away + LOST + 1 : t.state === "settling" ? t.at + SETTLE : t.state === "asking" ? t.at + ASK_FOR + 1 : 0;
    if (at > now) wait = wait ? Math.min(wait, at - now) : at - now;
  }
  return wait;
}

// ---------- wording ----------

const GENERIC = /^(working( on it)?|starting|thinking|running|\d+ members? working)?[.…]*$/i;

export function stepsOf(plan: Plan | null | undefined): { done: number; total: number; step: string } {
  const steps = plan?.steps.filter((s) => s.status !== "skipped") ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  // A finished plan is left over from earlier work.
  if (!steps.length || done === steps.length) return { done: 0, total: 0, step: "" };
  const now = steps.find((s) => s.status === "active" || s.state === "working" || s.state === "checking") ?? steps.find((s) => s.status !== "done");
  return { done, total: steps.length, step: now?.text ?? "" };
}

function workLine(t: Track, a: Activity, step: string): string {
  if (t.state === "starting") return "Starting…";
  const c = a.captain;
  const own = (a.detail?.status || c.status_text).trim();
  if (step) return step;
  if (!GENERIC.test(own)) return own;
  if (a.detail?.member) return a.detail.member;
  if (c.members_active > 0) return c.members_active === 1 ? "1 member working" : `${c.members_active} members working`;
  if (c.news?.pending && c.status !== "working") return "Picking up the next step";
  return own && !/^working/i.test(own) ? own : "Working on it";
}

function askOf(c: Captain): { label: string; text: string } {
  const w = c.news?.ask;
  const kind: EventKind = w?.kind ?? (c.approvals > 0 ? "approval" : /desktop/i.test(c.status_text) ? "desktop" : "question");
  const label = labelOf({ kind, count: c.approvals });
  const text = w?.text || c.status_text || (kind === "question" ? c.preview : "");
  return { label, text: text || (kind === "approval" ? "Open the chat to review it." : "Open the chat to answer.") };
}

const secs = (ms: number) => Math.round(ms / 1000);

function base(t: Track, scheme: string, now: number): LiveState {
  const c = t.a!.captain;
  const tint = tintOf(c);
  const name = fit(c.name, 64) || "Captain";
  return {
    id: c.id,
    name,
    project: fit(c.project, 48),
    phase: "working",
    label: "Working",
    status: "",
    done: 0,
    total: 0,
    since: secs(t.since),
    ended: 0,
    updated: secs(now),
    count: 1,
    members: 0,
    from: rgbInt(tint.color.from),
    to: rgbInt(tint.color.to),
    wash: rgbInt(tint.a),
    wash2: rgbInt(tint.b),
    mark: rgbInt(tint.markRgb),
    seed: Math.abs(Math.trunc(c.seed || 0)) % 1_000_000_000,
    pixels: packAvatar(c.seed || 0),
    others: [],
    link: captainLink(scheme, { hostId: t.host, captainId: c.id, name }),
  };
}

/** The state for a ranked list, or null when its lead isn't known yet. */
export function stateFor(list: readonly Track[], scheme: string, now: number): LiveState | null {
  const t = list[0];
  if (!t?.a) return null;
  const a = t.a;
  const s = base(t, scheme, now);
  const steps = stepsOf(a.plan);
  const shared = { ...s, done: steps.done, total: steps.total, count: list.length, members: a.captain.members_active, others: list.slice(1, 4).flatMap((o) => (o.a ? [rgbInt(tintOf(o.a.captain).markRgb)] : [])) };
  if (t.state === "asking") {
    const q = askOf(a.captain);
    return within({ ...shared, phase: "asking", label: q.label, status: fit(q.text, 180) });
  }
  if (t.away) return within({ ...shared, label: "Reconnecting", status: "Waiting for the connection…" });
  return within({ ...shared, status: fit(workLine(t, a, steps.step), 180) });
}

/** The closing state, or null when there is nothing to say. */
export function finalFor(over: readonly Track[], current: string | null, scheme: string, now: number): LiveState | null {
  const told = over.filter((t) => t.state === "over" && t.a && t.result && t.result.phase !== "quiet");
  const rank = (t: Track) => (t.result!.phase === "failed" ? 4 : t.result!.phase === "asking" ? 3 : 0) + (t.id === current ? 2 : 0) + (t.mine ? 1 : 0);
  const t = [...told].sort((x, y) => rank(y) - rank(x))[0];
  if (!t) return null;
  const r = t.result!;
  const phase = r.phase as LivePhase;
  const steps = t.a!.plan?.steps.filter((s) => s.status !== "skipped") ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  const full = phase === "done" && steps.length > 0 && done === steps.length;
  const fallback = phase === "failed" ? "Open the chat for details." : phase === "asking" ? "Open the chat to take a look." : told.length > 1 ? `${told.length} captains finished.` : "Open the chat to see what's new.";
  const text = r.text && phase === "failed" ? r.text.charAt(0).toUpperCase() + r.text.slice(1) : r.text;
  return within({ ...base(t, scheme, now), phase, label: r.label, status: fit(text || fallback, 180), done: full ? done : 0, total: full ? steps.length : 0, ended: Math.max(secs(now), secs(t.since)) });
}

/** How long a closing state stays on the Lock Screen. */
export function lingerFor(s: LiveState | null, foreground: boolean): number {
  if (!s || foreground) return 0;
  return s.phase === "done" ? 2 * 60000 : 10 * 60000;
}

export const sameState = (a: LiveState | null, b: LiveState | null) => !!a && !!b && JSON.stringify({ ...a, updated: 0 }) === JSON.stringify({ ...b, updated: 0 });

/** Least time between updates. A change of captain or phase goes sooner. */
export function gapFor(prev: LiveState, next: LiveState, foreground: boolean): number {
  if (prev.id !== next.id || prev.phase !== next.phase) return 1000;
  return foreground ? 3000 : 5000;
}

// ---------- across launches ----------

export type Saved = { v: 1; owner: string; /** When the activity left running began, or 0. */ shown: number; tracks: { id: string; host: string; since: number; mine: boolean; asking: number }[]; hushed: string[] };

export function save(b: Board, owner: string, shown: number): string {
  const tracks = b.tracks.filter((t) => t.state !== "over").slice(0, 24).map((t) => ({ id: t.id, host: t.host, since: t.since, mine: t.mine, asking: t.state === "asking" ? t.at : 0 }));
  return JSON.stringify({ v: 1, owner, shown, tracks, hushed: b.hushed.slice(0, 48) } satisfies Saved);
}

export function restore(raw: string | null | undefined, owner: string, now: number): { board: Board; shown: number } {
  try {
    const s = raw ? (JSON.parse(raw) as Saved) : null;
    if (!s || s.v !== 1 || s.owner !== owner || !Array.isArray(s.tracks) || !Array.isArray(s.hushed)) return { board: EMPTY, shown: 0 };
    const tracks: Track[] = s.tracks
      .filter((t) => t && typeof t.id === "string" && typeof t.host === "string" && now - t.since < LONGEST_RUN * 2)
      .map((t) => ({ id: t.id, host: t.host, since: t.since, mine: !!t.mine, state: t.asking ? "asking" : "working", at: t.asking || t.since, away: 0, read: false, result: null, a: null }));
    return { board: { tracks, hushed: s.hushed.filter((x) => typeof x === "string") }, shown: Number(s.shown) || 0 };
  } catch {
    return { board: EMPTY, shown: 0 };
  }
}
