import type { Plan, PlanStep } from "./captain-cards.ts";
import { isLive, runProgress, type MacroRun } from "./captain-macros.ts";
import { QUEUED_STATUS } from "./captain-member.ts";
import { STEP_NOTE, type PlanView, type StepState, type StepView } from "./captain-progress.ts";
import type { FeedItem } from "./captain-timeline.ts";

/** The floating card in the top-right corner of a captain chat: where it sits and what it lists. */

/** Gap between the card and the pane's right edge. */
export const CORNER_EDGE = 12;
/** Level with the captain's name. */
export const CORNER_TOP = 6;
export const CORNER_WIDTH = 288;
/** Height of the card's first row. */
export const CORNER_BAR = 32;
const GAP = 20;
const NAME_GAP = 12;
const COLUMN = 720;
/** Narrowest the feed gets to make room beside it. */
const FEED_MIN = 540;
/** Where a captain feed starts, clear of the header. */
export const FEED_TOP = 56;

export type CornerRoom = {
  /** Width of the pane. */
  stage: number;
  /** Padding on each side of the feed column. */
  pad: number;
};

/** `full` has room for the whole card beside the feed. `compact` keeps one row and opens over the feed. */
export type CornerFit = "full" | "compact";

export function cornerFit({ stage, pad }: CornerRoom): CornerFit {
  // An unmeasured pane has nothing to protect.
  if (stage <= 0) return "full";
  return stage - CORNER_EDGE - CORNER_WIDTH - GAP >= FEED_MIN + pad ? "full" : "compact";
}

/** Where the feed column goes while the full card is open. Null when it already clears the card. */
export function cornerShift({ stage, pad }: CornerRoom): { left: number; width: number } | null {
  if (stage <= 0) return null;
  const limit = stage - CORNER_EDGE - CORNER_WIDTH - GAP + pad;
  const width = Math.min(COLUMN, stage, limit);
  const centered = (stage - Math.min(COLUMN, stage)) / 2;
  const left = Math.max(0, Math.min(centered, limit - width));
  return left === centered && width === Math.min(COLUMN, stage) ? null : { left: Math.round(left), width: Math.round(width) };
}

/**
 * Top of a one-row card. It shares the row with the captain's name while both fit,
 * and drops below it otherwise. `name` is the width the header's content wants.
 */
export function cornerTop(stage: number, bar: number, name: number, nameBottom: number): number {
  if (stage <= 0 || !name) return CORNER_TOP;
  const room = (stage - name) / 2 - CORNER_EDGE - NAME_GAP;
  return bar <= room ? CORNER_TOP : Math.round(nameBottom + 8);
}

/** How far down the feed starts, and a revealed row lands, under a card that hangs below the header. */
export function cornerClear(top: number): number {
  return top > CORNER_TOP ? top + CORNER_BAR + 16 : FEED_TOP;
}

/**
 * Where a one-row card goes. The MCP and Skills entries give up their labels
 * before the card leaves the row. `saving` is the width those labels take.
 */
export function cornerBar(stage: number, bar: number, saving: number, name: number, nameBottom: number): { top: number; tight: boolean } {
  const roomy = cornerTop(stage, bar, name, nameBottom);
  if (roomy === CORNER_TOP || saving <= 0) return { top: roomy, tight: false };
  const tight = cornerTop(stage, bar - saving, name, nameBottom);
  // Below the name there is a whole row again, unless even that is too short.
  return tight === CORNER_TOP || bar > stage - 2 * CORNER_EDGE ? { top: tight, tight: true } : { top: roomy, tight: false };
}

// ---------- Jobs ----------

type Live = { id: string; name: string; status: string };

export type MemberJob<T extends Live = Live> = {
  member: T;
  state: Extract<StepState, "working" | "queued" | "waiting">;
  /** The captain's step this member is on. */
  step: string;
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isOpen = (step: PlanStep) => step.status === "todo" || step.status === "active";
const owns = (row: StepView, member: Live) => row.run?.id === member.id || (Boolean(row.step.member) && same(row.step.member, member.name));

const RANK: Record<StepState, number> = { waiting: 0, failed: 1, working: 1, checking: 1, stopped: 2, paused: 2, queued: 3, todo: 4, done: 5, skipped: 5 };

/** One job per live member. Whoever needs the reader comes first, the queue last. */
export function memberJobs<T extends Live>(live: readonly T[], view: PlanView | null, waiting: readonly string[]): MemberJob<T>[] {
  const jobs = live.map((member): MemberJob<T> => {
    const theirs = view?.steps.filter((row) => isOpen(row.step) && owns(row, member)) ?? [];
    const row = theirs.find((r) => r.state !== "todo") ?? theirs.find((r) => r.step.status === "active") ?? theirs[0];
    const state = waiting.includes(member.id) ? "waiting" : member.status === QUEUED_STATUS ? "queued" : "working";
    return { member, state, step: row?.step.text ?? "" };
  });
  return jobs.sort((a, b) => RANK[a.state] - RANK[b.state]);
}

/** Steps under way that no member row speaks for. */
export function planStepsNow(view: PlanView | null, live: readonly Live[]): StepView[] {
  if (!view) return [];
  return view.now.filter((row) => !live.some((member) => owns(row, member)));
}

/** What a member row says under the name. */
export function jobDetail(job: Pick<MemberJob, "state" | "step">, own: string, activity: string): string {
  if (job.state === "waiting") return STEP_NOTE.waiting!;
  if (job.state === "queued") return job.step ? `Queued · ${job.step}` : "Queued";
  return own || job.step || activity;
}

export const JOB_CAP = 3;

/** The first few jobs. One extra job is shown rather than hidden behind a button of its own. */
export function capJobs<T>(jobs: readonly T[], all: boolean, cap = JOB_CAP): { shown: T[]; hidden: number; capped: boolean } {
  const capped = jobs.length > cap + 1;
  const shown = capped && !all ? jobs.slice(0, cap) : [...jobs];
  return { shown, hidden: jobs.length - shown.length, capped };
}

export type MacroJob = { id: string; key: string; name: string; state: "working" | "waiting"; text: string; plan: Plan | null; startedAt: number };

const MACRO_STEP: Record<string, PlanStep["status"]> = { done: "done", skipped: "skipped", running: "active" };

/** This captain's macros under way, without their live output. */
export function macroJobs(runs: readonly MacroRun[], captain: string): MacroJob[] {
  return runs
    .filter((run) => run.captain_id === captain && isLive(run))
    .map((run) => {
      const { done, total, at } = runProgress(run);
      const waiting = run.status === "waiting";
      const steps = run.steps.map((s, i): PlanStep => ({ text: s.title, member: "", status: MACRO_STEP[s.status] ?? (i === at && !waiting ? "active" : "todo") }));
      return {
        id: run.id,
        key: `m:${run.id}`,
        name: run.name,
        state: waiting ? "waiting" : "working",
        text: waiting ? STEP_NOTE.waiting! : (run.steps[at]?.title ?? "Finishing up"),
        plan: total ? { title: run.name, steps, done, finished: false } : null,
        startedAt: waiting ? 0 : run.started_at,
      };
    });
}

/** Feed key of the question still open. */
export function openAskKey(items: readonly FeedItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "captain" && item.ask?.open) return item.key;
  }
  return "";
}

/** The one line a folded card shows. */
export function cornerSummary(view: PlanView | null, jobs: readonly { state: StepState; name: string }[], asking: boolean, blocked: boolean): { state: StepState; text: string; count: string; label: string } {
  const waiting = asking || blocked || jobs.some((job) => job.state === "waiting");
  const state: StepState = waiting ? "waiting" : jobs.length && jobs.every((job) => job.state === "queued") ? "queued" : view && !view.moving ? "paused" : "working";
  const count = view ? `${view.plan.done}/${view.plan.steps.length}` : jobs.length > 1 ? String(jobs.length) : "";
  const text = asking ? "Waiting for your answer" : view ? view.plan.title : jobs.length === 1 ? jobs[0].name : `${jobs.length} active`;
  const label = view ? `${view.plan.title}: ${view.plan.done} of ${view.plan.steps.length} steps done` : `${jobs.length} active`;
  return { state, text, count, label: asking ? `${label}. Waiting for your answer` : label };
}
