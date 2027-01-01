import type { CheckKind, MemberReport, RunSummary } from "./captain-member.ts";
import { summaryFor, type MemberRun } from "./captain-timeline.ts";

/** A few numbers per stretch of a member's work. Mirrors `captain_summary.rs`. */

export type BriefCheck = { kind: CheckKind; ok: boolean; label: string };

export type RunBrief = {
  task: string;
  report: MemberReport | null;
  steps: number;
  files: number;
  read: number;
  additions: number;
  deletions: number;
  findings: number;
  checks: BriefCheck[];
};

export type MemberBrief = { role: string; runs: RunBrief[] };

/** Most members one request may ask about. */
export const SUMMARY_BATCH = 40;

const KINDS: readonly string[] = ["tests", "build", "types", "lint"];
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function readRun(value: unknown): RunBrief {
  const row = obj(value);
  const outcome = row.outcome === "failed" || row.outcome === "stopped" ? row.outcome : "done";
  return {
    task: str(row.task),
    report: typeof row.report === "string" ? { text: row.report, outcome } : null,
    steps: num(row.steps),
    files: num(row.files),
    read: num(row.read),
    additions: num(row.additions),
    deletions: num(row.deletions),
    findings: num(row.findings),
    checks: list(row.checks)
      .map(obj)
      .filter((c) => KINDS.includes(str(c.kind)) && str(c.label))
      .map((c) => ({ kind: c.kind as CheckKind, ok: c.ok === true, label: str(c.label) })),
  };
}

/** Null when the reply isn't a summary at all. */
export function readTeamSummary(reply: unknown): Map<string, MemberBrief> | null {
  const members = obj(reply).members;
  if (!members || typeof members !== "object" || Array.isArray(members)) return null;
  const out = new Map<string, MemberBrief>();
  for (const [id, value] of Object.entries(members)) {
    const row = obj(value);
    out.set(id, { role: str(row.role), runs: list(row.runs).map(readRun) });
  }
  return out;
}

/** Whether a server turned the request down because it predates summaries. */
export const summaryUnsupported = (error: string) => /unknown captain action/i.test(error);

/** The same numbers from a transcript the chat already read. */
export function briefOf(run: RunSummary): RunBrief {
  return {
    task: run.task,
    report: run.report,
    steps: run.toolCount,
    files: run.changed.length,
    read: run.readCount,
    additions: run.additions,
    deletions: run.deletions,
    findings: run.cards.reduce((n, { card }) => n + (card.kind === "findings" ? card.findings.length : 0), 0),
    checks: run.checks.map(({ kind, ok, label }) => ({ kind, ok, label })),
  };
}

/** `summaryFor`, forgiving a cut that fell inside an emoji or on a space. */
export function briefFor(run: MemberRun, runs: readonly RunBrief[]): RunBrief | null {
  const hit = summaryFor(run, runs);
  if (hit || !run.task) return hit;
  const head = (v: string) => v.replace(/\s+/g, " ").trim().slice(0, 150).trim();
  const want = head(run.task);
  const guess = runs[runs.length - 1 - run.later];
  if (guess && head(guess.task) === want) return guess;
  return [...runs].reverse().find((row) => head(row.task) === want) ?? null;
}

export type Totals = { files: number; additions: number; deletions: number; findings: number; check: BriefCheck | null };

/** What several runs add up to. A later check of the same kind replaces an earlier one. */
export function totals(runs: readonly (RunBrief | null | undefined)[]): Totals {
  const out: Totals = { files: 0, additions: 0, deletions: 0, findings: 0, check: null };
  const checks = new Map<CheckKind, BriefCheck>();
  for (const run of runs) {
    if (!run) continue;
    out.files += run.files;
    out.additions += run.additions;
    out.deletions += run.deletions;
    out.findings += run.findings;
    for (const check of run.checks) {
      checks.delete(check.kind);
      checks.set(check.kind, check);
    }
  }
  const all = [...checks.values()];
  out.check = all.find((c) => !c.ok) ?? checks.get("tests") ?? all[all.length - 1] ?? null;
  return out;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export type Fact = { text: string; tone: "ok" | "err" | "" };

/** The one result worth a place beside a finished piece of work. */
export function headline(sum: Totals, role = ""): Fact | null {
  const check = sum.check ? { text: sum.check.label, tone: sum.check.ok ? ("ok" as const) : ("err" as const) } : null;
  const found = sum.findings ? { text: count(sum.findings, "finding"), tone: "" as const } : null;
  if (check?.tone === "err") return check;
  if (role === "reviewer" && found) return found;
  return check ?? found;
}
