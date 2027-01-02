import type { Plan, PlanStep } from "./captain-cards.ts";
import { QUEUED_STATUS } from "./captain-member.ts";
import type { FeedItem, MemberRun } from "./captain-timeline.ts";

/** A plan read against what its members are really doing. */

export type PlanItem = Extract<FeedItem, { kind: "plan" }>;
type Live = { id: string; name: string; status: string };

export type StepState = "todo" | "done" | "skipped" | "working" | "queued" | "waiting" | "checking" | "failed" | "stopped" | "paused";

export type StepView = {
  step: PlanStep;
  state: StepState;
  /** The member's latest stretch of work. */
  run: MemberRun | null;
};

export type PlanView = {
  key: string;
  plan: Plan;
  steps: StepView[];
  /** Something is moving this plan forward. */
  moving: boolean;
  /** Steps under way now, or else the next one. */
  now: StepView[];
};

export type WorkNow = { busy: boolean; live: readonly Live[]; waiting: readonly string[] };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isOpen = (step: PlanStep) => step.status === "todo" || step.status === "active";

export const STEP_NOTE: Partial<Record<StepState, string>> = {
  queued: "Queued",
  waiting: "Needs your approval",
  checking: "Checking the result",
  failed: "Failed",
  stopped: "Stopped",
  paused: "Paused",
};

type Latest = { run: MemberRun; row: number };
type Runs = { find: (name: string) => Latest | undefined };

const indexed = new WeakMap<readonly FeedItem[], Runs>();
const fold = (name: string) => name.trim().toLowerCase();

/** Each member's latest run, found by id or name. Every plan of a feed shares one index. */
function latestRuns(items: readonly FeedItem[]): Runs {
  const known = indexed.get(items);
  if (known) return known;
  const out = new Map<string, Latest>();
  for (const item of items) {
    if (item.kind !== "team") continue;
    for (const run of item.runs) {
      const id = run.id || run.key;
      out.delete(id);
      out.set(id, { run, row: item.last });
    }
  }
  // The newest match wins, whether by id or by name.
  const byId = new Map<string, number>();
  const byName = new Map<string, number>();
  const list = [...out.values()].reverse();
  list.forEach(({ run }, i) => {
    if (!byId.has(run.id)) byId.set(run.id, i);
    const name = fold(run.name);
    if (!byName.has(name)) byName.set(name, i);
  });
  const runs: Runs = {
    find: (name) => {
      const a = byId.get(name) ?? Infinity;
      const b = byName.get(fold(name)) ?? Infinity;
      return list[Math.min(a, b)];
    },
  };
  indexed.set(items, runs);
  return runs;
}

/** The plan updated last, while it has open steps. Mirrors `captain_plan::current`. */
export function currentPlan(items: readonly FeedItem[]): PlanItem | null {
  let found: PlanItem | null = null;
  for (const item of items) if (item.kind === "plan" && (!found || item.updated >= found.updated)) found = item;
  return found && !found.plan.finished ? found : null;
}

/** Whether the work going on now belongs to this plan. Mirrors `chain_plan` in the runtime. */
export function planInPlay(items: readonly FeedItem[], plan: PlanItem, live: readonly Live[]): boolean {
  let from = -1;
  for (const item of items) if (item.kind === "user" || item.kind === "brief" || (item.kind === "handoff" && item.id) || (item.kind === "note" && item.name)) from = item.row;
  if (plan.updated >= from) return true;
  const runs = latestRuns(items);
  return plan.plan.steps.some((step) => {
    if (!isOpen(step) || !step.member) return false;
    if (live.some((row) => row.id === step.member || same(row.name, step.member))) return true;
    const hit = runs.find(step.member);
    return Boolean(hit && hit.row >= from);
  });
}

export function planView(items: readonly FeedItem[], item: PlanItem, now: WorkNow, current = true): PlanView {
  const runs = latestRuns(items);
  const moving = current && !item.plan.finished && (now.busy || now.live.length > 0);
  const find = (name: string) => (name ? runs.find(name) : undefined);
  const steps = item.plan.steps.map((step): StepView => {
    const hit = find(step.member);
    const run = hit?.run ?? null;
    const view = (state: StepState): StepView => ({ step, state, run });
    if (step.status === "done" || step.status === "skipped") return view(step.status);
    // One member can own several steps. Only the first open one is theirs right now.
    const theirs = item.plan.steps.filter((other) => isOpen(other) && same(other.member, step.member));
    const owner = theirs.find((other) => other.status === "active") ?? theirs[0];
    if (run && owner === step) {
      const live = !run.report && !run.later ? now.live.find((row) => row.id === run.id) : undefined;
      if (!run.report && run.id && now.waiting.includes(run.id)) return view("waiting");
      if (live) return view(live.status === QUEUED_STATUS ? "queued" : "working");
      if (!run.report && !run.id && now.busy) return view("working");
    }
    if (step.status === "todo") return view("todo");
    if (run?.report && owner === step) {
      if (run.report.outcome === "failed") return view("failed");
      if (run.report.outcome === "stopped") return view("stopped");
      return view(moving && now.busy ? "checking" : "paused");
    }
    return view(moving ? "working" : "paused");
  });
  const under = steps.filter((row) => row.state !== "todo" && isOpen(row.step));
  const next = steps.find((row) => row.state === "todo");
  return { key: item.key, plan: item.plan, steps, moving, now: under.length ? under : next ? [next] : [] };
}

/** Live members no open step accounts for. */
export function looseMembers<T extends Live>(live: readonly T[], view: PlanView | null): T[] {
  if (!view) return [...live];
  return live.filter((row) => !view.steps.some((s) => isOpen(s.step) && (s.run?.id === row.id || same(s.step.member, row.name))));
}

export const continuePlanText = (plan: Plan) => `Please continue the plan "${plan.title}" from where it stopped.`;
