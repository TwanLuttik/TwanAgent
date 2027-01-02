import type { TeamMemberStatus } from "./captain.ts";
import { callResults, type Plan, type ResultCard } from "./captain-cards.ts";
import { commandCheck, type CheckKind, type MemberFile, type MemberReport } from "./captain-member.ts";
import type { StepState } from "./captain-progress.ts";
import type { EntryState } from "./captain-story-view.ts";
import type { BriefCheck, Totals } from "./captain-summary.ts";
import type { ChatMessage } from "./chat-types.ts";
import { parseToolArgs } from "./tool-text.ts";

export type MemberTab = "activity" | "task" | "files";

/** The member page's state in the timeline's terms. */
export function memberState(status: TeamMemberStatus, report: MemberReport | null, queued: boolean): EntryState {
  if (status === "needs you") return "waiting";
  if (status === "working") return queued ? "queued" : "working";
  if (status === "done") return "done";
  if (status === "stopped") return report?.outcome === "failed" ? "failed" : "stopped";
  return "idle";
}

export function diffTotals(files: readonly MemberFile[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.change?.additions ?? 0;
    deletions += file.change?.deletions ?? 0;
  }
  return { additions, deletions };
}

/** The check and findings worth naming on the member page. A later check of the same kind wins. */
export function memberOutcome(messages: readonly ChatMessage[], cards: readonly { card: ResultCard }[]): Totals {
  const checks = new Map<CheckKind, BriefCheck>();
  for (const [call, result] of callResults(messages)) {
    if (call.name !== "run_command") continue;
    const raw = parseToolArgs(call.arguments).command;
    const check = commandCheck(typeof raw === "string" ? raw.trim() : "", String(result.content ?? ""));
    if (!check) continue;
    checks.delete(check.kind);
    checks.set(check.kind, { kind: check.kind, ok: check.ok, label: check.label });
  }
  const all = [...checks.values()];
  return {
    files: 0,
    additions: 0,
    deletions: 0,
    findings: cards.reduce((n, { card }) => n + (card.kind === "findings" ? card.findings.length : 0), 0),
    check: all.find((c) => !c.ok) ?? checks.get("tests") ?? all[all.length - 1] ?? null,
  };
}

/** How far along a member's plan is, 0 to 1. */
export function planFill(plan: Plan): number {
  if (!plan.steps.length) return 0;
  const active = plan.steps.some((step) => step.status === "active") ? 0.5 : 0;
  return Math.min(1, Math.max(0.06, (plan.done + active) / plan.steps.length));
}

/** A step under way reads as the member's own state. */
export function planStepState(status: Plan["steps"][number]["status"], state: EntryState): StepState {
  if (status !== "active") return status;
  if (state === "working" || state === "waiting" || state === "queued") return state;
  return "paused";
}
