// Names, colors, and number formats of the desktop usage page (src/lib/usage.ts, usage-report.ts).
import type { UsageAmount, UsageBucket, UsageGroup, UsageProvider, UsageRange, UsageReport } from "../protocol/types.ts";

export type UsageMetric = "usd" | "tokens";

export const PROVIDER_NAMES: Record<UsageProvider, string> = { xai: "Grok", anthropic: "Claude", minimax: "MiniMax", openai: "OpenAI", deepseek: "DeepSeek", other: "Other" };
export const PROVIDER_COLORS: Record<UsageProvider, string> = { xai: "#f2f2f2", anthropic: "#d97757", minimax: "#e21680", openai: "#10a37f", deepseek: "#4d6bfe", other: "#8d8d92" };

const HOUR = 3600000;
const DAY = 24 * HOUR;
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const grouped = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 100) return `$${amount.toFixed(2)}`;
  return `$${grouped(amount)}`;
}

const trim = (s: string) => (s.endsWith(".0") ? s.slice(0, -2) : s);
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.floor(n));
  if (v < 1000) return String(v);
  if (v < 10000) return `${trim((v / 1000).toFixed(1))}k`;
  if (v < 999500) return `${Math.round(v / 1000)}k`;
  if (v < 999950000) return `${trim((v / 1e6).toFixed(1))}M`;
  return `${trim((v / 1e9).toFixed(1))}B`;
}

export const amountLabel = (m: UsageMetric, v: number) => (m === "usd" ? formatUsd(v) : formatTokens(v));
export const costLabel = (g: Pick<UsageGroup, "usd" | "priced">) => (g.priced ? formatUsd(g.usd) : "—");

export function axisLabel(m: UsageMetric, v: number): string {
  if (m === "tokens") return formatTokens(v);
  if (v === 0) return "$0";
  return v >= 1 && Number.isInteger(v) ? `$${grouped(v)}` : formatUsd(v);
}

export function shareLabel(part: number, total: number): string {
  if (part <= 0 || total <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct < 0.1) return "<0.1%";
  if (pct >= 99.95) return "100%";
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function formatDuration(ms: number): string {
  const n = Math.max(0, Math.round(ms));
  if (n < 1000) return `${n} ms`;
  const seconds = n / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

export function formatBalance(cents: number | undefined, currency = "USD"): string {
  if (cents === undefined || !Number.isFinite(cents) || cents < 0) return "";
  const amount = Math.floor(cents) / 100;
  const code = currency.trim().toUpperCase() || "USD";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: code }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
}

/** The next round number at or above the busiest bar. Finer steps than the desktop's, to waste less of a short chart. */
export function chartCeiling(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 0;
  const pow = 10 ** Math.floor(Math.log10(max));
  const n = max / pow;
  return Number((([1, 1.2, 1.6, 2, 2.5, 3, 4, 5, 6, 8, 10].find((v) => v + 1e-9 >= n) ?? 10) * pow).toPrecision(6));
}

/** A chart of spend says nothing when no model has a price. */
export const unpriced = (r: UsageReport) => r.usd <= 0 && r.tokens > 0;
export const metricFor = (r: UsageReport, chosen: UsageMetric): UsageMetric => (chosen === "usd" && unpriced(r) ? "tokens" : chosen);

/** Largest first by the chosen metric, then by tokens. */
export const sortUsage = <T extends UsageAmount & { name: string }>(rows: readonly T[], m: UsageMetric): T[] =>
  [...rows].sort((a, b) => b[m] - a[m] || b.tokens - a.tokens || a.name.localeCompare(b.name));

export const rangeName = (r: UsageRange) => (r === "24h" ? "24 hours" : `${parseInt(r, 10)} days`);

export const hhmm = (at: number) => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
// Midday, so a bucket cut in a fixed offset still lands on its own date across a clock change.
const dayOf = (at: number) => new Date(at + 12 * HOUR);

export function bucketLabel(range: UsageRange, at: number): string {
  if (range === "24h") return `${hhmm(at)} – ${hhmm(at + HOUR)}`;
  const d = dayOf(at);
  return `${WEEKDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** Labels under the chart. `live` is false for an old report, whose last bar isn't now. */
export function axisMarks(range: UsageRange, buckets: UsageBucket[], now: number): string[] {
  const n = buckets.length;
  if (!n) return [];
  const last = buckets[n - 1].at;
  const live = now >= last - HOUR && now < last + (range === "24h" ? 2 * HOUR : DAY + HOUR);
  if (range === "7d") return buckets.map((b, i) => (i === n - 1 && live ? "Today" : WEEKDAYS[dayOf(b.at).getDay()]));
  const marks = Math.min(4, n);
  return Array.from({ length: marks }, (_, i) => {
    const b = buckets[Math.round((i / Math.max(1, marks - 1)) * (n - 1))];
    if (range === "24h") return i === marks - 1 && live ? "Now" : hhmm(b.at);
    const d = dayOf(b.at);
    return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  });
}

/** The bar under `x`. */
export const barAt = (x: number, width: number, count: number) => (count > 0 && width > 0 ? Math.max(0, Math.min(count - 1, Math.floor((x / width) * count))) : -1);

export type MixPart = { id: "input" | "cached" | "output"; label: string; value: number };
export function mixParts(r: UsageReport): { parts: MixPart[]; total: number } {
  const { input, cached, output } = r.mix;
  const parts: MixPart[] = [
    { id: "input", label: "Input", value: input },
    { id: "cached", label: "Cached input", value: cached },
    { id: "output", label: "Output", value: output },
  ];
  return { parts, total: input + cached + output };
}

/** "just now", "4 min ago", "3 h ago", "2 d ago". */
export function since(at: number, now: number): string {
  const m = Math.floor((now - at) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.floor(m / 60)} h ago`;
  return `${Math.floor(m / 1440)} d ago`;
}

/** When the numbers were taken. The desktop may answer from its own cache; a clock ahead of ours is ignored. */
export const takenAt = (said: number | undefined, savedAt: number) => (said && said < savedAt ? said : savedAt);
