import { formatBytes } from "./usage.ts";

/** 0–1, never past either end. A missing total is an empty meter. */
export function usedShare(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(1, Math.max(0, used / total));
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Five minutes of pushes. */
export const LIVE_CAP = 150;

type HostState<T, D> = { latest: T | null; history: T[]; live?: T[]; hour?: T[]; details?: D | null };
type HostView<T, D> = { latest: T | null; history: T[]; live: T[]; hour: T[]; details: D | null };

/** Keep a live tail when a stored pull arrives, and do not paint an older row over a newer push. */
export function mergeHostPull<T extends { at: number }, D = unknown>(
  pulled: HostState<T, D>,
  current: (Omit<HostState<T, D>, "history"> & { history?: T[] }) | null | undefined,
): HostView<T, D> | null {
  const byTime = new Map<number, T>();
  for (const row of [...(pulled.live ?? []), ...(current?.live ?? [])]) byTime.set(row.at, row);
  const live = [...byTime.values()].sort((a, b) => a.at - b.at).slice(-LIVE_CAP);
  const latest = newerSample(current?.latest ?? null, pulled.latest);
  if (!latest && live.length === 0) return null;
  return {
    latest: latest ?? live[live.length - 1] ?? null,
    history: pulled.history,
    live,
    hour: pulled.hour ?? [],
    details: (latest !== pulled.latest && current?.details) || pulled.details || current?.details || null,
  };
}

function newerSample<T extends { at: number }>(left: T | null, right: T | null): T | null {
  if (!left) return right;
  if (!right) return left;
  return left.at >= right.at ? left : right;
}

/** Add one socket sample. An older push does not replace a newer reading. */
export function applyLiveSample<T extends { at: number }, D = unknown>(
  current: HostState<T, D> | null | undefined,
  sample: T,
  details?: D | null,
): HostView<T, D> {
  const live = appendHostSample(current?.live ?? [], sample, LIVE_CAP);
  return {
    latest: newerSample(current?.latest ?? null, sample),
    // Stored rows are pulled once. Extend them so longer ranges keep moving.
    history: extendStored(current?.history ?? [], sample, 5 * MINUTE, DAY),
    live,
    hour: extendStored(current?.hour ?? [], sample, 30_000, HOUR),
    details: details ?? current?.details ?? null,
  };
}

function extendStored<T extends { at: number }>(rows: T[], sample: T, every: number, keep: number): T[] {
  const last = rows[rows.length - 1];
  if (last && sample.at - last.at < every) return rows;
  return [...rows.filter((row) => row.at >= sample.at - keep), sample];
}

export function seriesNote(rows: { at: number }[]): string {
  if (rows.length < 2) return "";
  const span = rows[rows.length - 1].at - rows[0].at;
  if (span <= 0) return "";
  return span < 15 * 60 * 1000 ? "live" : "24h";
}

/** Keep the newest samples. A repeat of the same timestamp replaces the older row. */
export function appendHostSample<T extends { at: number }>(rows: T[], sample: T, cap = 60): T[] {
  const next = rows.filter((row) => row.at !== sample.at);
  next.push(sample);
  next.sort((a, b) => a.at - b.at);
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** The moving line once two live samples have arrived. Until then, the stored day. */
export function sparkSeries<T>(host: { history: T[]; live?: T[] }): T[] {
  if ((host.live?.length ?? 0) > 1) return host.live ?? [];
  return host.history;
}

/** "4.1 GB / 16 GB". One side when the total was not recorded. */
export function usedOf(used: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return formatBytes(Math.max(0, used));
  return `${formatBytes(Math.max(0, used))} / ${formatBytes(total)}`;
}

/**
 * Polyline points for a sparkline. Y is scaled to `scaleMax`, not the series max,
 * so a quiet CPU does not draw as a full-height line.
 */
export function sparkPoints(values: number[], width: number, height: number, scaleMax: number): string {
  if (width <= 0 || height <= 0 || values.length === 0) return "";
  const scale = scaleMax > 0 ? scaleMax : 1;
  const yOf = (value: number) => {
    const clamped = Math.min(scale, Math.max(0, value));
    return height - (clamped / scale) * (height - 1) - 0.5;
  };
  if (values.length === 1) {
    const y = yOf(values[0]).toFixed(1);
    return `0,${y} ${width},${y}`;
  }
  return values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * width;
      return `${x.toFixed(1)},${yOf(value).toFixed(1)}`;
    })
    .join(" ");
}

export type HostRange = "live" | "hour" | "day";

export const HOST_RANGES: { id: HostRange; label: string; span: number }[] = [
  { id: "live", label: "Live", span: 5 * MINUTE },
  { id: "hour", label: "1h", span: HOUR },
  { id: "day", label: "24h", span: DAY },
];

/** Readings inside one range, oldest first. The range ends at the newest reading, so clock drift does not matter. */
export function hostRangeSeries<T extends { at: number }>(host: HostState<T, unknown>, range: HostRange): T[] {
  const span = HOST_RANGES.find((row) => row.id === range)?.span ?? DAY;
  let rows: T[];
  if (range === "live") rows = host.live ?? [];
  else {
    const hour = host.hour ?? [];
    const stored = range === "hour" && hour.length ? hour : host.history;
    const last = stored[stored.length - 1]?.at ?? -Infinity;
    rows = host.latest && host.latest.at > last ? [...stored, host.latest] : stored;
  }
  const end = rows[rows.length - 1]?.at ?? 0;
  return rows.filter((row) => row.at >= end - span);
}

export function seriesSummary(values: readonly number[]): { avg: number; peak: number } {
  if (!values.length) return { avg: 0, peak: 0 };
  let sum = 0;
  let peak = 0;
  for (const value of values) {
    sum += value;
    if (value > peak) peak = value;
  }
  return { avg: sum / values.length, peak };
}

export type HostTone = "ok" | "warn" | "err";

/** How worrying a 0–1 share is. */
export function hostTone(share: number): HostTone {
  if (share >= 0.92) return "err";
  if (share >= 0.8) return "warn";
  return "ok";
}

export function percentLabel(share: number): string {
  return `${Math.round(Math.min(1, Math.max(0, share)) * 100)}%`;
}

/** `3d 4h`, `5h 12m`, `8m`. */
export function formatUptime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "Under a minute";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${minutes}m`;
}

/** Signed change in bytes over a series. Empty when it barely moved. */
export function growthLabel(first: number, last: number): string {
  const delta = last - first;
  if (!Number.isFinite(delta) || Math.abs(delta) < 50 * 1024 * 1024) return "";
  return `${delta > 0 ? "+" : "−"}${formatBytes(Math.abs(delta))}`;
}

/** Line and fill for 0–1 values placed by time. A lone point draws flat. */
export function timeChartPath(
  points: readonly { at: number; value: number }[],
  width: number,
  height: number,
): { line: string; area: string } {
  if (!points.length) return { line: "", area: "" };
  const first = points[0].at;
  const span = points[points.length - 1].at - first;
  const y = (value: number) => (1 + (1 - Math.min(1, Math.max(0, value))) * (height - 2)).toFixed(2);
  const coords =
    span <= 0
      ? [`0 ${y(points[0].value)}`, `${width} ${y(points[0].value)}`]
      : points.map((point) => `${(((point.at - first) / span) * width).toFixed(2)} ${y(point.value)}`);
  const line = `M${coords.join(" L")}`;
  return { line, area: `${line} L${width} ${height} L0 ${height} Z` };
}

/** Index of the reading nearest a 0–1 position across the chart. */
export function nearestPoint(points: readonly { at: number }[], share: number): number {
  if (!points.length) return -1;
  const first = points[0].at;
  const at = first + (points[points.length - 1].at - first) * Math.min(1, Math.max(0, share));
  let best = 0;
  for (let i = 1; i < points.length; i++) {
    if (Math.abs(points[i].at - at) < Math.abs(points[best].at - at)) best = i;
  }
  return best;
}
