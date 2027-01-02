import { formatTokenCount } from "./context.ts";
import { formatUsd, rangeStartMs, type UsageRange } from "./usage.ts";

/** Mirrors `captain_analytics::Report` in the service crate. */
export type CaptainAnalyticsRequest = { buckets: number[]; captain: string; split: boolean; refresh: boolean };

export type RunOutcomes = { done: number; failed: number; stopped: number; running: number; median_ms: number | null; p90_ms: number | null };

export type CaptainRow = {
  id: string;
  name: string;
  home: string;
  avatar: string;
  color: string;
  seed: number;
  parent: string;
  children: number;
  captain_tokens: number;
  member_tokens: number;
  members: number;
  runs: RunOutcomes;
};

export type CaptainBucket = { at: number; captain: number; members: number; by: Record<string, number> };
export type WorkShare = { key: string; members: number; runs: number; tokens: number; median_ms: number | null };
export type CaptainJob = { title: string; captain: string; origin: string; at: number; passes: number; members: number };
export type RoutineRow = { id: string; title: string; captain: string; runs: number; failed: number; last_at: number; last: string };

/** What requests really cost. A null rate means it wasn't measured. */
export type CaptainCost = {
  input: number;
  output: number;
  requests: number;
  usd: number | null;
  unpriced: number;
  measured: number;
  cached: number;
  cache_rate: number | null;
  wakes: number;
  wake_share: number | null;
  wake_priced: boolean;
  wake_usd: number | null;
  wake_tokens: number;
  final_hits: number;
  final_misses: number;
  final_rate: number | null;
  rounds_per_run: number | null;
  median_rounds: number | null;
  rounds_per_turn: number | null;
};

export type CaptainAnalytics = {
  generated_at: number;
  tracking_since: number;
  known: number;
  remote: number;
  has_children: boolean;
  all_tokens: number;
  captain_tokens: number;
  member_tokens: number;
  focus: CaptainRow | null;
  buckets: CaptainBucket[];
  captains: CaptainRow[];
  team: { members: number; runs: number; roles: WorkShare[]; jobs: number; avg_passes: number; spread: number[]; longest: CaptainJob[] };
  runs: RunOutcomes;
  turns: RunOutcomes;
  checks: { roles: WorkShare[]; tokens: number; runs: number; earlier: number | null; later: number | null; levels: WorkShare[] };
  routines: { runs: number; outcomes: Record<string, number>; rows: RoutineRow[] };
  needs: { total: number; reasons: Record<string, number>; approvals: number; allowed: number; denied: number; unanswered: number; wait_ms: number | null };
  /** Missing from reports built by an older app. */
  cost?: CaptainCost;
};

const HOUR = 3_600_000;

/** The same bars as the usage overview: 24 hours ending now, or one per calendar day. */
export function analyticsBuckets(range: UsageRange, nowMs = Date.now()): number[] {
  const start = rangeStartMs(range, nowMs);
  if (range === "24h") {
    // Whole minutes, so opening the page twice in a row reuses the cached report.
    const from = Math.floor(start / 60_000) * 60_000;
    return Array.from({ length: 24 }, (_, i) => from + i * HOUR);
  }
  const day = new Date(start);
  return Array.from({ length: range }, (_, i) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + i).getTime());
}

export const rowTokens = (row: Pick<CaptainRow, "captain_tokens" | "member_tokens">) => row.captain_tokens + row.member_tokens;
export const endedRuns = (runs: RunOutcomes) => runs.done + runs.failed + runs.stopped;

export function isEmptyReport(report: CaptainAnalytics): boolean {
  return (
    rowTokens(report) === 0 &&
    !report.cost?.requests &&
    report.team.runs === 0 &&
    endedRuns(report.turns) + report.turns.running === 0 &&
    report.routines.runs === 0 &&
    report.needs.total === 0
  );
}

export function rangeWords(range: UsageRange): string {
  return range === "24h" ? "24 hours" : `${range} days`;
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Run lengths, which reach into hours. */
export function runLength(ms: number | null): string {
  if (ms == null) return "—";
  const seconds = Math.round(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${minutes / 60}h`;
}

export function percent(share: number): string {
  const pct = share * 100;
  if (pct > 0 && pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

/**
 * How much of the range recording covers.
 * `partial` means the range starts before recording did.
 */
export function trackingCover(report: Pick<CaptainAnalytics, "tracking_since" | "buckets" | "generated_at">): {
  partial: boolean;
  since: string;
} {
  const start = report.buckets[0]?.at ?? 0;
  const since = new Date(report.tracking_since);
  const sameDay = since.toDateString() === new Date(report.generated_at).toDateString();
  const label = sameDay
    ? `today at ${since.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
    : `on ${since.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
  return { partial: start < report.tracking_since, since: label };
}

/** Movement of the checking share between the two halves of the active stretch. */
export function checkTrend(earlier: number | null, later: number | null): { text: string; tone: "good" | "bad" | "flat" } | null {
  if (earlier == null || later == null) return null;
  const move = Math.round((later - earlier) * 100);
  const span = `${percent(earlier)} → ${percent(later)}`;
  if (Math.abs(move) < 2) return { text: `Steady at ${percent(later)} over this period`, tone: "flat" };
  return move < 0
    ? { text: `Down recently (${span})`, tone: "good" }
    : { text: `Up recently (${span})`, tone: "bad" };
}

export type CostFigure = { label: string; value: string; hint: string };

const rate = (share: number | null) => (share == null ? "—" : percent(share));

/** The headline numbers on real cost and wake-ups. */
export function costFigures(cost: CaptainCost): CostFigure[] {
  const finals = cost.final_hits + cost.final_misses;
  const spent = cost.wake_usd != null ? formatUsd(cost.wake_usd) : `${formatTokenCount(cost.wake_tokens)} tokens`;
  const rounds = [
    cost.median_rounds != null && `Median ${cost.median_rounds}`,
    cost.rounds_per_turn != null && `${cost.rounds_per_turn.toFixed(1)} per captain turn`,
  ].filter(Boolean);
  return [
    {
      label: "Billed input",
      value: cost.requests ? formatTokenCount(cost.input) : "—",
      hint: cost.requests ? `${count(cost.requests, "request")} · ${formatTokenCount(cost.output)} output` : "No requests",
    },
    {
      label: "Cache hit rate",
      value: rate(cost.cache_rate),
      hint: cost.cache_rate == null ? "Not reported" : `${formatTokenCount(cost.cached)} of ${formatTokenCount(cost.measured)} input`,
    },
    {
      label: cost.wake_share == null || cost.wake_priced ? "Cost of wake-ups" : "Tokens on wake-ups",
      value: rate(cost.wake_share),
      hint: cost.wake_share == null ? "No tracked turns" : cost.wakes ? `${count(cost.wakes, "wake-up")} · ${spent}` : "No wake-ups",
    },
    {
      label: "Final hit rate",
      value: rate(cost.final_rate),
      hint: finals ? `${cost.final_hits} of ${finals} skipped a wake-up` : "No final work tracked",
    },
    {
      label: "Rounds per run",
      value: cost.rounds_per_run == null ? "—" : cost.rounds_per_run.toFixed(1),
      hint: rounds.join(" · ") || "No measured runs",
    },
  ];
}

/** What the cost numbers cover and leave out. */
export function costNotes(cost: CaptainCost, cover: { partial: boolean; since: string }): string[] {
  const notes = ["Billed input counts the whole prompt of every request, including context sent again."];
  if (cost.usd != null) {
    notes.push(
      `Estimated at list prices${cost.unpriced ? `, leaving out ${formatTokenCount(cost.unpriced)} tokens from models without a price` : ""}. Cache reads without a listed rate count as 10% of input.`,
    );
  }
  if (cost.cache_rate == null && cost.input > 0) notes.push("No cache usage was reported for these requests.");
  else if (cost.measured < cost.input) notes.push(`Cache hit rate covers the ${percent(cost.measured / cost.input)} of input with known cache usage.`);
  if (cover.partial && cost.wake_share != null) notes.push(`Wake-ups cover usage since tracking started ${cover.since}.`);
  notes.push("Final hit rate is how often work marked final reached you without waking the captain.");
  return notes;
}

const ROLE_LABELS: Record<string, string> = { scout: "Scouts", builder: "Builders", tester: "Testers", reviewer: "Reviewers", other: "Other" };
const LEVEL_LABELS: Record<string, string> = { none: "None", light: "Light", full: "Full", unset: "Not set", unknown: "Unknown" };
const ORIGIN_LABELS: Record<string, string> = { routine: "Routine", handoff: "Handoff", child_start: "From parent captain" };

export const roleLabel = (key: string) => ROLE_LABELS[key] ?? key;
export const levelLabel = (key: string) => LEVEL_LABELS[key] ?? key;
export const originLabel = (key: string) => ORIGIN_LABELS[key] ?? "";

export const PASS_SPREAD = ["1 pass", "2 passes", "3 passes", "4+ passes"];

export const ROUTINE_OUTCOMES: { key: string; label: string; color: string }[] = [
  { key: "reported", label: "Reported", color: "var(--color-ok)" },
  { key: "quiet", label: "Nothing to report", color: "color-mix(in srgb, var(--color-ok) 40%, transparent)" },
  { key: "running", label: "Running", color: "var(--color-accent)" },
  { key: "needs_you", label: "Waiting on you", color: "var(--color-warn)" },
  { key: "paused", label: "Paused", color: "color-mix(in srgb, var(--color-warn) 50%, transparent)" },
  { key: "taken_over", label: "Taken over", color: "#8b7cf6" },
  { key: "stopped", label: "Stopped", color: "color-mix(in srgb, var(--color-ink) 35%, transparent)" },
  { key: "interrupted", label: "Interrupted", color: "color-mix(in srgb, var(--color-ink) 35%, transparent)" },
  { key: "failed", label: "Failed", color: "var(--color-err)" },
  { key: "unknown", label: "Unclear", color: "color-mix(in srgb, var(--color-ink) 18%, transparent)" },
];

export function routineOutcome(key: string) {
  return ROUTINE_OUTCOMES.find((row) => row.key === key) ?? { key, label: key, color: "var(--color-muted)" };
}

const NEEDS: { key: string; label: string; recorded: boolean }[] = [
  { key: "question", label: "Asked you a question", recorded: false },
  { key: "limit", label: "Hit the follow-up limit", recorded: false },
  { key: "approval", label: "Asked for approval", recorded: true },
  { key: "input", label: "Needed a credential or sign-in", recorded: true },
  { key: "stalled", label: "Child captain stalled", recorded: true },
];

/** Reasons a captain needed the user. `untracked` marks a zero that may only mean nobody was counting. */
export function needRows(needs: CaptainAnalytics["needs"], partial: boolean) {
  return NEEDS.map((row) => {
    const value = row.key === "approval" ? needs.approvals : (needs.reasons[row.key] ?? 0);
    return { ...row, value, untracked: row.recorded && partial && value === 0 };
  }).filter((row) => row.value > 0 || row.key === "question" || row.key === "approval");
}

export const CAPTAIN_COLOR = "color-mix(in srgb, var(--color-ink) 70%, transparent)";
export const MEMBER_COLOR = "var(--color-accent)";
const SERIES = ["var(--color-accent)", "#d97757", "#10a37f", "#e21680", "#c9a227"];
const REST = "#8d8d92";

export type ChartSeries = { key: string; label: string; color: string; total: number; values: number[] };

/** Stacked series for the chart, bottom first. Past five captains the rest share one series. */
export function chartSeries(report: CaptainAnalytics, mode: "split" | "captains"): ChartSeries[] {
  if (mode === "split") {
    return [
      { key: "captain", label: "Captain", color: CAPTAIN_COLOR, total: report.captain_tokens, values: report.buckets.map((b) => b.captain) },
      { key: "members", label: "Members", color: MEMBER_COLOR, total: report.member_tokens, values: report.buckets.map((b) => b.members) },
    ];
  }
  const rows = report.captains.filter((row) => rowTokens(row) > 0);
  const top = rows.length > SERIES.length + 1 ? rows.slice(0, SERIES.length) : rows;
  const series = top.map((row, i) => ({
    key: row.id,
    label: row.name,
    color: SERIES[i] ?? REST,
    total: rowTokens(row),
    values: report.buckets.map((b) => b.by[row.id] ?? 0),
  }));
  const rest = rows.slice(top.length);
  if (rest.length) {
    series.push({
      key: "",
      label: `${rest.length} others`,
      color: REST,
      total: rest.reduce((sum, row) => sum + rowTokens(row), 0),
      values: report.buckets.map((b) => rest.reduce((sum, row) => sum + (b.by[row.id] ?? 0), 0)),
    });
  }
  return series;
}
