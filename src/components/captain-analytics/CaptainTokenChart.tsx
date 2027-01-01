import { useState, type KeyboardEvent } from "react";
import type { ChartSeries } from "../../lib/captain-analytics";
import { cn } from "../../lib/cn";
import { formatTokenCount } from "../../lib/context";
import { chartCeiling, type UsageRange } from "../../lib/usage";
import { Axis, bucketLabel } from "../../views/usage/UsageChart";
import { Dot } from "../../views/usage/UsageChrome";
import { controlTransition, focusRing } from "../ui/styles";

/** Stacked token bars in the style of the usage overview. */
export function CaptainTokenChart({
  starts,
  series,
  range,
  focus,
}: {
  starts: number[];
  series: ChartSeries[];
  range: UsageRange;
  /** A series picked out elsewhere on the page. */
  focus?: string | null;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [own, setOwn] = useState<string | null>(null);
  const lit = series.find((row) => row.key === (own ?? focus));
  const count = starts.length;
  const totals = starts.map((_, i) => series.reduce((sum, row) => sum + (row.values[i] ?? 0), 0));
  const total = totals.reduce((sum, v) => sum + v, 0);
  const peak = Math.max(0, ...totals);
  const ceiling = chartCeiling(peak) || 1;
  const unit = range === "24h" ? "hour" : "day";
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
        {hover != null && starts[hover] != null ? (
          <>
            <span className="shrink-0">
              {bucketLabel(range, starts[hover])}{" "}
              <span className="ml-1 font-medium text-ink tabular-nums">{totals[hover] ? `${formatTokenCount(totals[hover])} tokens` : "No usage"}</span>
            </span>
            <span className="ml-auto flex min-w-0 items-center gap-3 overflow-hidden">
              {series
                .filter((row) => (row.values[hover] ?? 0) > 0)
                .slice(0, 4)
                .map((row) => (
                  <span key={row.key} className="flex shrink-0 items-center gap-1.5">
                    <Dot color={row.color} />
                    {row.label}
                    <span className="text-ink tabular-nums">{formatTokenCount(row.values[hover] ?? 0)}</span>
                  </span>
                ))}
            </span>
          </>
        ) : peak > 0 ? (
          <>
            <span>
              Busiest {unit} <span className="text-ink">{bucketLabel(range, starts[totals.indexOf(peak)]!)}</span>
              <span className="ml-1.5 tabular-nums">({formatTokenCount(peak)})</span>
            </span>
            <span className="ml-auto tabular-nums">
              Avg {formatTokenCount(total / count)} / {unit}
            </span>
          </>
        ) : (
          <span>No tokens recorded</span>
        )}
      </div>
      <div className="flex gap-3">
        <div
          className={`relative flex h-40 min-w-0 flex-1 items-end rounded-[4px] outline-none focus-visible:ring-2 focus-visible:ring-accent/30 ${gap}`}
          role="img"
          tabIndex={0}
          aria-label={`${formatTokenCount(total)} tokens over time. Use the arrow keys to inspect each bar.`}
          onMouseMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            setHover(Math.max(0, Math.min(count - 1, Math.floor(((event.clientX - box.left) / box.width) * count))));
          }}
          onMouseLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={onKey}
        >
          {starts.map((at, i) => {
            const value = totals[i]!;
            return (
              <div key={at} className="relative flex h-full min-w-0 flex-1 items-end justify-center">
                {hover === i ? <span className="absolute inset-y-0 -inset-x-px rounded-[3px] bg-ink/[0.06]" /> : null}
                {value > 0 ? (
                  <div
                    className={`relative flex w-full max-w-12 flex-col-reverse overflow-hidden transition-[height,opacity] duration-300 ease-out motion-reduce:transition-none ${radius} ${
                      hover != null && hover !== i ? "opacity-45" : ""
                    }`}
                    style={{ height: `max(2px, ${(value / ceiling) * 100}%)` }}
                  >
                    {lit ? (
                      <>
                        <span className="absolute inset-0 bg-ink/10" />
                        <span className="relative w-full" style={{ height: `${((lit.values[i] ?? 0) / value) * 100}%`, background: lit.color }} />
                      </>
                    ) : (
                      series.map((row) => {
                        const part = row.values[i] ?? 0;
                        return part > 0 ? (
                          <span key={row.key} className="w-full shrink-0" style={{ height: `${(part / value) * 100}%`, background: row.color }} />
                        ) : null;
                      })
                    )}
                  </div>
                ) : (
                  <span className="h-0.5 w-full max-w-12 rounded-full bg-ink/[0.08]" />
                )}
              </div>
            );
          })}
        </div>
        <div className="relative h-40 w-9 shrink-0 text-right text-[10px] text-muted tabular-nums" aria-hidden>
          {[1, 0.5, 0].map((t) => (
            <span key={t} className="absolute right-0 -translate-y-1/2 whitespace-nowrap" style={{ top: `${(1 - t) * 100}%` }}>
              {t === 0 ? "0" : formatTokenCount(ceiling * t)}
            </span>
          ))}
        </div>
      </div>
      <Axis buckets={starts.map((atMs) => ({ atMs }))} range={range} />
      <div className="mt-3 -ml-1.5 flex flex-wrap gap-1" onMouseLeave={() => setOwn(null)}>
        {series.map((row) => (
          <button
            key={row.key}
            type="button"
            onMouseEnter={() => setOwn(row.key)}
            onFocus={() => setOwn(row.key)}
            onBlur={() => setOwn(null)}
            className={cn(
              "flex items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-[11px]",
              controlTransition,
              focusRing,
              lit?.key === row.key ? "bg-wash" : lit ? "opacity-50" : "",
            )}
          >
            <Dot color={row.color} />
            <span className="text-muted">{row.label}</span>
            <span className="tabular-nums">{formatTokenCount(row.total)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
