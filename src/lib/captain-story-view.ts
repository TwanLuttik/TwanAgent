import type { ChildStatus } from "./captain-children.ts";
import { QUEUED_STATUS } from "./captain-member.ts";
import { currentPlan, planInPlay, planView, type PlanView, type StepState } from "./captain-progress.ts";
import { shareRows } from "./captain-share.ts";
import type { Story, StoryChild, StoryEntry, StoryMacro, StoryMember } from "./captain-story.ts";
import { count } from "./captain-summary.ts";
import type { FeedItem } from "./captain-timeline.ts";
import { keepSame } from "./keep-same.ts";

/** Stories read against what is happening now, ready for the timeline. */

export type EntryState = "working" | "queued" | "waiting" | "done" | "failed" | "stopped" | "lost" | "idle";

export type StoryNow = {
  busy: boolean;
  live: readonly { id: string; name: string; status: string }[];
  /** Members waiting for approval. */
  waiting: readonly string[];
  children: Readonly<Record<string, ChildStatus>>;
  macros: Readonly<Record<string, EntryState>>;
  /** Whether the runtime reports live members. Without it a fresh run counts as working. */
  tracked?: boolean;
};

export type EntryView = (StoryMember | StoryChild | StoryMacro) & { state: EntryState };

export type StoryView = Omit<Story, "entries" | "plan"> & {
  entries: EntryView[];
  plan: PlanView | null;
  /** This is the plan the captain would continue. */
  current: boolean;
  active: boolean;
  /** Distinct members and children. */
  size: number;
  failed: number;
  stopped: number;
};

export const isActive = (state: EntryState) => state === "working" || state === "queued" || state === "waiting";

const CHILD: Record<ChildStatus, EntryState> = { working: "working", "needs you": "waiting", waiting: "queued", paused: "idle", done: "done", closed: "stopped" };

export function entryState(entry: StoryEntry, now: StoryNow): EntryState {
  if (entry.kind === "child") {
    const status = now.children[entry.id];
    if (status) return CHILD[status];
    return !entry.id ? "working" : entry.summary ? "done" : "lost";
  }
  if (entry.kind === "macro") return now.macros[entry.id] ?? "done";
  const { run } = entry;
  if (run.later) return run.report?.outcome ?? "lost";
  if (!run.report && run.id) {
    if (now.waiting.includes(run.id)) return "waiting";
    const live = now.live.find((row) => row.id === run.id);
    if (live) return live.status === QUEUED_STATUS ? "queued" : "working";
  }
  if (run.report) return run.report.outcome;
  if (entry.outside) {
    const { status } = entry.outside;
    return status === "working" ? "working" : status === "needs you" ? "waiting" : status === "waiting" ? "idle" : status;
  }
  if (!run.id) return now.busy ? "working" : "lost";
  if (now.tracked === false) return run.asking ? "waiting" : run.started ? "working" : "idle";
  return !run.started && now.busy ? "working" : "lost";
}

const rank = (view: StoryView) => (!view.active ? 2 : view.entries.some((e) => e.state === "waiting") ? 0 : 1);

/** Work that needs approval first, then other active work, then the rest, newest first. */
export function storyViews(stories: readonly Story[], items: readonly FeedItem[], now: StoryNow): StoryView[] {
  const plan = currentPlan(items);
  const inPlay = Boolean(plan && planInPlay(items, plan, now.live));
  const macroLive = Object.values(now.macros).some(isActive);
  const work = { busy: now.busy || macroLive, live: now.live, waiting: now.waiting };
  const views: StoryView[] = [];
  for (let i = stories.length - 1; i >= 0; i--) {
    const story = stories[i];
    const entries = story.entries.map((entry) => ({ ...entry, state: entryState(entry, now) }) as EntryView);
    const current = Boolean(plan && story.plan?.key === plan.key);
    const view = story.plan ? planView(items, story.plan, work, current && inPlay) : null;
    const active = entries.some((e) => isActive(e.state)) || Boolean(view?.moving);
    // A plan the captain carried out alone isn't team work.
    if (!entries.length && !(current && active)) continue;
    const last = new Map<string, EntryView>();
    for (const e of entries) last.set(`${e.kind}:${e.id || e.key}`, e);
    const ends = [...last.values()];
    views.push({
      ...story,
      entries,
      plan: view,
      current,
      active,
      size: ends.filter((e) => e.kind !== "macro").length,
      failed: ends.filter((e) => e.state === "failed").length,
      stopped: ends.filter((e) => e.state === "stopped" || e.state === "lost").length,
    });
  }
  return views.sort((a, b) => rank(a) - rank(b));
}

const keyOf = (row: { key: string }) => row.key;

export function shareStories(prev: StoryView[], next: StoryView[]): StoryView[] {
  return shareRows(prev, next, keyOf, (a, b) => {
    const entries = shareRows(a.entries, b.entries, keyOf);
    const plan = keepSame(a.plan, b.plan);
    const merged = { ...b, entries, plan };
    return entries === a.entries && plan === a.plan ? keepSame(a, merged) : merged;
  });
}

/** Whether a story opens by itself. */
export function opensItself(view: StoryView, newest: boolean): boolean {
  return view.active || (newest && (view.failed > 0 || (view.current && Boolean(view.plan))));
}

// ---------- Rows ----------

export type StoryRow =
  | { kind: "entry"; key: string; entry: EntryView; step: string }
  | { kind: "step"; key: string; text: string; state: StepState; member: string; id: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const owns = (e: EntryView, member: string) => Boolean(member) && e.kind === "member" && (e.id === member || same(e.name, member));

/**
 * Rows of an unfolded story. With a plan they follow its steps, and steps still
 * ahead fold into `next` while the plan moves.
 */
export function storyRows(view: StoryView): { rows: StoryRow[]; next: string; ahead: number } {
  const entryRow = (entry: EntryView, step = ""): StoryRow => ({ kind: "entry", key: entry.key, entry, step });
  if (!view.plan) return { rows: view.entries.map((e) => entryRow(e)), next: "", ahead: 0 };
  const rows: StoryRow[] = [];
  const used = new Set<string>();
  const ahead: string[] = [];
  const steps = view.plan.steps;
  // Each member's latest run sits on the step it is on now, or its last one.
  const seat = new Map<string, number>();
  steps.forEach((s, i) => {
    const mine = view.entries.filter((e) => owns(e, s.step.member));
    const latest = mine[mine.length - 1];
    if (!latest) return;
    const held = seat.get(latest.key);
    const open = (j: number) => steps[j].state !== "done" && steps[j].state !== "skipped";
    if (held === undefined || !open(held) || (steps[held].state === "todo" && s.state !== "todo" && open(i))) seat.set(latest.key, i);
  });
  steps.forEach((s, i) => {
    const mine = view.entries.filter((e) => owns(e, s.step.member));
    const latest = mine[mine.length - 1];
    if (latest && seat.get(latest.key) === i) {
      for (const e of mine) {
        used.add(e.key);
        rows.push(entryRow(e, e === latest ? s.step.text : ""));
      }
      return;
    }
    if (s.state === "todo" && view.active) {
      ahead.push(s.step.text);
      return;
    }
    rows.push({ kind: "step", key: `step:${i}`, text: s.step.text, state: s.state, member: s.step.member, id: latest?.id || s.run?.id || "" });
  });
  for (const e of view.entries) if (!used.has(e.key)) rows.push(entryRow(e));
  return { rows, next: ahead[0] ?? "", ahead: ahead.length };
}

/** `2 members · 15m`. */
export function storyMeta(view: StoryView): string {
  const parts: string[] = [];
  const kids = view.entries.filter((e) => e.kind === "child").length;
  const macros = view.entries.filter((e) => e.kind === "macro").length;
  const people = view.size - kids;
  if (view.source !== "loose") {
    if (people) parts.push(count(people, "member"));
    if (kids) parts.push(count(kids, "child captain"));
    if (macros && !view.size) parts.push(count(macros, "macro"));
  } else if (kids) parts.push("Child captain");
  else if (macros) parts.push("Macro");
  if (view.plan && !view.plan.plan.finished) parts.push(`${view.plan.plan.done}/${view.plan.plan.steps.length} steps`);
  const span = view.at && view.end > view.at ? view.end - view.at : 0;
  if (span >= 1000) parts.push(shortSpan(span));
  return parts.join(" · ");
}

/** `42s`, `15m`, `2h 5m`, `3d`. */
export function shortSpan(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** Share of the work that is finished, 0 to 1. */
export function storyFill(view: StoryView): number {
  if (view.plan) return view.plan.plan.done / view.plan.plan.steps.length;
  return view.entries.length ? view.entries.filter((e) => !isActive(e.state)).length / view.entries.length : 0;
}

// ---------- Days ----------

const DAY = 86_400_000;
export function dayStart(ms: number, shift = 0): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift).getTime();
}
export const daysBetween = (from: number, to: number) => Math.round((dayStart(to) - dayStart(from)) / DAY);

export function dayLabel(ms: number, now = Date.now()): string {
  if (!ms) return "Earlier";
  const days = daysBetween(ms, now);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days === -1) return "Tomorrow";
  const d = new Date(ms);
  if (Math.abs(days) < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

export type StoryDay = { key: string; label: string; day: number; stories: StoryView[] };

/** Consecutive stories under one heading per day. Active ones share an unlabeled head. */
export function storyDays(views: readonly StoryView[], now = Date.now()): StoryDay[] {
  const out: StoryDay[] = [];
  for (const view of views) {
    const day = view.active ? -1 : view.at ? dayStart(view.at) : 0;
    const last = out[out.length - 1];
    if (last && last.day === day) last.stories.push(view);
    else out.push({ key: `${day}:${out.length}`, label: day < 0 ? "" : dayLabel(day, now), day, stories: [view] });
  }
  return out;
}

export type WeekDay = { day: number; letter: string; label: string; count: number; share: number; target: string };

/** Work started on each of the last seven days. `target` is the story to jump to. */
export function weekActivity(views: readonly StoryView[], now = Date.now()): WeekDay[] {
  const days: WeekDay[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = dayStart(now, -i);
    const d = new Date(day);
    days.push({ day, letter: d.toLocaleDateString([], { weekday: "narrow" }), label: i ? d.toLocaleDateString([], { weekday: "long" }) : "Today", count: 0, share: 0, target: "" });
  }
  for (const view of views) {
    if (!view.at && !view.active) continue;
    const slot = days[6 - daysBetween(view.at || now, now)];
    if (!slot) continue;
    slot.count += Math.max(1, view.entries.length);
    slot.target ||= view.key;
  }
  const most = Math.max(1, ...days.map((d) => d.count));
  for (const d of days) d.share = d.count / most;
  return days;
}

// ---------- Search ----------

export const searchWords = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
export const matches = (words: readonly string[], ...fields: (string | undefined)[]) => {
  if (!words.length) return true;
  const hay = fields.filter(Boolean).join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
};

const STATE_WORD: Partial<Record<EntryState, string>> = { working: "working running", queued: "queued", waiting: "needs approval waiting", failed: "failed", stopped: "stopped", lost: "interrupted" };

export function entryMatches(words: readonly string[], e: EntryView): boolean {
  const state = STATE_WORD[e.state];
  if (e.kind === "member") return matches(words, e.name, e.role, state, e.run.task, e.run.report?.text, e.outside?.preview, ...e.run.notes);
  if (e.kind === "child") return matches(words, e.name, "child captain", state, e.task, e.summary);
  return matches(words, e.name, "macro", state);
}

/** Stories that match, cut down to the matching entries unless the story itself matched. */
export function searchStories(views: readonly StoryView[], query: string): StoryView[] {
  const words = searchWords(query);
  if (!words.length) return [...views];
  const out: StoryView[] = [];
  for (const view of views) {
    if (matches(words, view.title, view.asked, view.source === "routine" ? "routine" : "")) {
      out.push(view);
      continue;
    }
    const entries = view.entries.filter((e) => entryMatches(words, e));
    if (entries.length) out.push({ ...view, entries, plan: null });
  }
  return out;
}

/** Members in the order the timeline shows them. */
export function storyOrder(views: readonly StoryView[]): string[] {
  const seen = new Set<string>();
  for (const view of views) for (const e of view.entries) if (e.kind === "member" && e.id) seen.add(e.id);
  return [...seen];
}
