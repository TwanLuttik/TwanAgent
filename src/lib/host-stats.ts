import { formatBytes } from "./usage.ts";

/** 0–1, never past either end. A missing total is an empty meter. */
export function usedShare(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(1, Math.max(0, used / total));
}

/** "live" once the line is the socket's recent samples, otherwise the stored day. */
/** Keep a live tail when a stored pull arrives, and do not paint an older row over a newer push. */
export function mergeHostPull<T extends { at: number }>(
  pulled: { latest: T | null; history: T[] },
  current: { latest: T | null; live?: T[] } | null | undefined,
): { latest: T | null; history: T[]; live: T[] } | null {
  const live = current?.live ?? [];
  const latest = newerSample(current?.latest ?? null, pulled.latest);
  if (!latest && live.length === 0) return null;
  return {
    latest: latest ?? live[live.length - 1] ?? null,
    history: pulled.history,
    live,
  };
}

function newerSample<T extends { at: number }>(left: T | null, right: T | null): T | null {
  if (!left) return right;
  if (!right) return left;
  return left.at >= right.at ? left : right;
}

/** Add one socket sample. An older push does not replace a newer reading. */
export function applyLiveSample<T extends { at: number }>(
  current: { latest: T | null; history: T[]; live?: T[] } | null | undefined,
  sample: T,
): { latest: T | null; history: T[]; live: T[] } {
  const live = appendHostSample(current?.live ?? [], sample);
  return {
    latest: newerSample(current?.latest ?? null, sample),
    history: current?.history ?? [],
    live,
  };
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
