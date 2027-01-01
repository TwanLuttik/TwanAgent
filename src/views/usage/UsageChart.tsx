import { useState, type KeyboardEvent } from "react";
import { formatTokenCount } from "../../lib/context";
import { chartCeiling, formatUsd, type UsageRange } from "../../lib/usage";
import type { UsageBucket, UsageMetric, UsageProvider, UsageReport } from "../../lib/usage-report";
import { amountLabel, Dot, providerColor } from "./UsageChrome";

/** A provider or one model picked out in the breakdown. */
export type UsageFocus = { provider: UsageProvider; model?: string };

function focused(bucket: UsageBucket, focus: UsageFocus, metric: UsageMetric): number {
  const part = focus.model != null ? bucket.byModel.get(focus.model) : bucket.byProvider[focus.provider];
  return part?.[metric] ?? 0;
}

function hourLabel(atMs: number, exact = false): string {
  return new Date(atMs).toLocaleTimeString(undefined, exact ? { hour: "numeric", minute: "2-digit" } : { hour: "numeric" });
}

export function bucketLabel(range: UsageRange, atMs: number): string {
  if (range === "24h") return `${hourLabel(atMs, true)} – ${hourLabel(atMs + 3_600_000, true)}`;
  return new Date(atMs).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function axisLabel(metric: UsageMetric, value: number): string {
  if (metric === "tokens") return formatTokenCount(value);
  if (value < 1) return formatUsd(value);
  return Number.isInteger(value) ? `$${value.toLocaleString("en-US")}` : formatUsd(value);
}

/**
 * One stacked bar per hour or day. The scale stays on the busiest bar,
 * so picking out a model does not stretch it.
 */
export function UsageChart({ report, metric, focus }: { report: UsageReport; metric: UsageMetric; focus: UsageFocus | null }) {
  const { buckets, providers, range } = report;
  const [hover, setHover] = useState<number | null>(null);
  const count = buckets.length;
  const peak = Math.max(0, ...buckets.map((bucket) => bucket[metric]));
  const ceiling = chartCeiling(peak) || 1;
  const busiest = buckets.find((bucket) => bucket[metric] === peak);
  const active = hover != null ? buckets[hover] : undefined;
  const gap = count > 60 ? "gap-px" : count > 20 ? "gap-[3px]" : "gap-3";
  const radius = count > 60 ? "rounded-t-[1.5px]" : "rounded-t-[2px]";

  function onKey(event: KeyboardEvent) {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    setHover((prev) => Math.max(0, Math.min(count - 1, (prev ?? count) + step)));
  }

  return (
    <div>
      <div className="mb-3 flex h-5 items-center gap-3 text-[12px] text-muted" aria-live="polite">
        {active ? (
          <>
            <span className="shrink-0">
              {bucketLabel(range, active.atMs)}{" "}
              <span className="ml-1 font-medium text-ink tabular-nums">
                {active.tokens > 0 ? `${formatTokenCount(active.tokens)} tokens · ${formatUsd(active.usd)}` : "No usage"}
              </span>
            </span>
            <span className="ml-auto flex min-w-0 items-center gap-3 overflow-hidden">
              {providers
                .filter((row) => (active.byProvider[row.provider]?.[metric] ?? 0) > 0)
                .sort((a, b) => (active.byProvider[b.provider]?.[metric] ?? 0) - (active.byProvider[a.provider]?.[metric] ?? 0))
                .slice(0, 4)
                .map((row) => (
                  <span key={row.key} className="flex shrink-0 items-center gap-1.5">
                    <Dot color={providerColor(row.provider)} />
                    {row.name}
                    <span className="text-ink tabular-nums">{amountLabel(metric, active.byProvider[row.provider]![metric])}</span>
                  </span>
                ))}
            </span>
          </>
        ) : busiest && peak > 0 ? (
          <>
            <span>
              Busiest {range === "24h" ? "hour" : "day"}{" "}
              <span className="text-ink">{bucketLabel(range, busiest.atMs)}</span>
              <span className="ml-1.5 tabular-nums">({amountLabel(metric, peak)})</span>
            </span>
            <span className="ml-auto tabular-nums">
              Avg {amountLabel(metric, report[metric] / count)} / {range === "24h" ? "hour" : "day"}
            </span>
          </>
        ) : (
          <span>No usage</span>
        )}
      </div>

      <div className="flex gap-3">
        <div
          className={`relative flex h-40 min-w-0 flex-1 items-end rounded-[4px] outline-none focus-visible:ring-2 focus-visible:ring-accent/30 ${gap}`}
          role="img"
          tabIndex={0}
          aria-label={`${amountLabel(metric, report[metric])} over time. Use the arrow keys to inspect each bar.`}
          onMouseMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const at = Math.floor(((event.clientX - box.left) / box.width) * count);
            setHover(Math.max(0, Math.min(count - 1, at)));
          }}
          onMouseLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={onKey}
        >
          {buckets.map((bucket, index) => {
            const value = bucket[metric];
            const lit = focus ? focused(bucket, focus, metric) : 0;
            return (
              <div key={bucket.atMs} className="relative flex h-full min-w-0 flex-1 items-end justify-center">
                {hover === index ? <span className="absolute inset-y-0 -inset-x-px rounded-[3px] bg-ink/[0.06]" /> : null}
                {value > 0 ? (
                  <div
                    className={`relative flex w-full max-w-12 flex-col-reverse overflow-hidden transition-[height,opacity] duration-300 ease-out motion-reduce:transition-none ${radius} ${
                      hover != null && hover !== index ? "opacity-45" : ""
                    }`}
                    style={{ height: `max(2px, ${(value / ceiling) * 100}%)` }}
                  >
                    {focus ? (
                      <>
                        <span className="absolute inset-0 bg-ink/10" />
                        <span
                          className="relative w-full"
                          style={{ height: `${(lit / value) * 100}%`, background: providerColor(focus.provider) }}
                        />
                      </>
                    ) : (
                      providers.map((row) => {
                        const part = bucket.byProvider[row.provider]?.[metric] ?? 0;
                        return part > 0 ? (
                          <span key={row.key} className="w-full" style={{ height: `${(part / value) * 100}%`, flexShrink: 0, background: providerColor(row.provider) }} />
                        ) : null;
                      })
                    )}
                  </div>
                ) : (
                  // Empty slots keep a stub, so the row of days reads without a baseline.
                  <span className="h-0.5 w-full max-w-12 rounded-full bg-ink/[0.08]" />
                )}
              </div>
            );
          })}
        </div>
        <div className="relative h-40 w-9 shrink-0 text-right text-[10px] text-muted tabular-nums" aria-hidden>
          {[1, 0.5, 0].map((t) => (
            <span key={t} className="absolute right-0 -translate-y-1/2 whitespace-nowrap" style={{ top: `${(1 - t) * 100}%` }}>
              {t === 0 ? (metric === "usd" ? "$0" : "0") : axisLabel(metric, ceiling * t)}
            </span>
          ))}
        </div>
      </div>
      <Axis buckets={buckets} range={range} />
    </div>
  );
}

export function Axis({ buckets, range }: { buckets: { atMs: number }[]; range: UsageRange }) {
  const count = buckets.length;
  if (range === 7) {
    return (
      <div className="mt-2 mr-12 flex gap-3 text-center text-[11px] text-muted">
        {buckets.map((bucket, i) => {
          const d = new Date(bucket.atMs);
          return (
            <span key={bucket.atMs} className="min-w-0 flex-1 truncate">
              {i === count - 1 ? "Today" : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}
            </span>
          );
        })}
      </div>
    );
  }
  const marks = 5;
  return (
    <div className="mt-2 mr-12 flex justify-between text-[11px] text-muted tabular-nums">
      {Array.from({ length: marks }, (_, i) => {
        const bucket = buckets[Math.round((i / (marks - 1)) * (count - 1))];
        if (!bucket) return null;
        const label =
          range === "24h"
            ? i === marks - 1
              ? "Now"
              : hourLabel(bucket.atMs)
            : new Date(bucket.atMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
        return <span key={bucket.atMs}>{label}</span>;
      })}
    </div>
  );
}
