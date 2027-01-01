import { useState } from "react";
import { forecastKey, LimitRow, spreadLimits } from "../../components/AccountForecast";
import { Symbol } from "../../components/Symbol";
import { Button } from "../../components/ui/button";
import { controlTransition, focusRing } from "../../components/ui/styles";
import type { AccountForecasts } from "../../hooks/useUsage";
import { cn } from "../../lib/cn";
import { formatTokenCount } from "../../lib/context";
import { formatDuration, formatUsd, usageShareLabel, type UsageMix } from "../../lib/usage";
import { sortUsage, USAGE_PROVIDER_COLORS, type UsageMetric, type UsageReport } from "../../lib/usage-report";
import { UsageBreakdown } from "./UsageBreakdown";
import { UsageChart, type UsageFocus } from "./UsageChart";
import { costLabel, Dot, plural, UsageSection } from "./UsageChrome";

export type CloudContext = { tokens: number; chats: number; projects: number };

export function UsageOverview({
  report,
  mix,
  metric,
  onMetric,
  cloud,
  forecasts,
  filtered,
  onProject,
  onLimits,
}: {
  report: UsageReport;
  mix: UsageMix;
  metric: UsageMetric;
  onMetric: (metric: UsageMetric) => void;
  cloud: CloudContext | null;
  forecasts: AccountForecasts;
  filtered: boolean;
  onProject: (path: string) => void;
  onLimits: () => void;
}) {
  const [focus, setFocus] = useState<UsageFocus | null>(null);
  const active = report.buckets.filter((bucket) => bucket.tokens > 0).length;
  const limits = spreadLimits(forecasts.rows).slice(0, 2);
  const side = (
    <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(220px,1fr))] content-start gap-8 @3xl:grid-cols-1">
      {limits.length ? (
        <UsageSection
          title="Plan limits"
          action={
            <button
              type="button"
              onClick={onLimits}
              className={cn("flex cursor-pointer items-center gap-0.5 rounded-[4px] hover:text-ink", controlTransition, focusRing)}
            >
              View all
              <Symbol name="chevron.right" className="size-3" />
            </button>
          }
        >
          <div className="grid gap-4">
            {limits.map((row) => (
              <LimitRow key={forecastKey(row)} row={row} nowMs={forecasts.nowMs} />
            ))}
          </div>
        </UsageSection>
      ) : null}
      {report.tokens > 0 ? <TokenMix mix={mix} /> : null}
      {cloud ? (
        <UsageSection title="Cloud context" action={<span className="font-medium text-ink tabular-nums">{formatTokenCount(cloud.tokens)}</span>}>
          <p className="m-0 text-[12px] leading-relaxed text-muted">
            Latest context of {plural(cloud.chats, "open chat")} in {plural(cloud.projects, "project")}, outside the totals above.
          </p>
        </UsageSection>
      ) : null}
    </div>
  );

  if (report.tokens <= 0) {
    return (
      <div className="@container grid gap-6">
        <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
          <span className="mb-1 text-muted">
            <Symbol name="chart.bars" className="size-6" />
          </span>
          <p className="m-0 text-[14px] font-medium">No usage in the last {report.range === "24h" ? "24 hours" : `${report.range} days`}</p>
          <p className="m-0 max-w-xs text-[12px] leading-relaxed text-muted">
            {filtered ? "This project has nothing recorded in this range." : "Spend and tokens show up here after you send messages."}
          </p>
          {filtered ? (
            <Button variant="link" className="!mt-2" onClick={() => onProject("")}>
              Show all projects
            </Button>
          ) : null}
        </div>
        {side}
      </div>
    );
  }

  return (
    <div className="@container grid gap-9 px-1.5">
      <section className="min-w-0" aria-label="Summary">
        <div className="relative -mx-3 grid grid-cols-4">
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 w-1/4 rounded-[10px] bg-wash transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
            style={{ transform: `translateX(${metric === "tokens" ? 100 : 0}%)` }}
          />
          <Metric
            label="Estimated spend"
            value={formatUsd(report.usd)}
            hint={report.unpricedTokens > 0 ? `${formatTokenCount(report.unpricedTokens)} tokens unpriced` : "At API list price"}
            on={metric === "usd"}
            onClick={() => onMetric("usd")}
          />
          <Metric
            label="Tokens"
            value={formatTokenCount(report.tokens)}
            hint={`Across ${plural(report.chats.length, "chat")}`}
            on={metric === "tokens"}
            onClick={() => onMetric("tokens")}
          />
          <Stat
            label={report.range === "24h" ? "Active hours" : "Active days"}
            value={
              <>
                {active}
                <span className="ml-1 text-[13px] font-normal tracking-normal text-muted">of {report.buckets.length}</span>
              </>
            }
            hint={`${usageShareLabel(active, report.buckets.length)} of this range`}
          />
          <Stat
            label="Average turn"
            value={report.avgDurationMs == null ? "—" : formatDuration(report.avgDurationMs)}
            hint={report.avgDurationMs == null ? "No timing recorded" : "Response time"}
          />
        </div>
        <div className="pt-7">
          <UsageChart key={`${report.range}`} report={report} metric={metric} focus={focus} />
          <div className="mt-3 -ml-1.5 flex flex-wrap gap-x-1 gap-y-1" onMouseLeave={() => setFocus(null)}>
            {sortUsage(report.providers, metric).map((provider) => (
              <button
                key={provider.key}
                type="button"
                onMouseEnter={() => setFocus({ provider: provider.provider })}
                onFocus={() => setFocus({ provider: provider.provider })}
                onBlur={() => setFocus(null)}
                className={cn(
                  "flex items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-[11px]",
                  controlTransition,
                  focusRing,
                  focus?.provider === provider.provider ? "bg-wash" : focus ? "opacity-50" : "",
                )}
              >
                <Dot color={USAGE_PROVIDER_COLORS[provider.provider]} />
                <span className="text-muted">{provider.name}</span>
                <span className="tabular-nums">{metric === "usd" ? costLabel(provider) : formatTokenCount(provider.tokens)}</span>
              </button>
            ))}
          </div>
        </div>
      </section>
      <div className="grid grid-cols-1 items-start gap-9 @3xl:grid-cols-[minmax(0,1fr)_250px] @3xl:gap-12">
        <UsageBreakdown report={report} metric={metric} onFocus={setFocus} filtered={filtered} onProject={onProject} />
        {side}
      </div>
    </div>
  );
}

const cell = "relative min-w-0 px-3 py-3 text-left";

function Figure({ label, value, hint }: { label: string; value: React.ReactNode; hint: string }) {
  return (
    <>
      <span className="block truncate text-[12px] text-muted">{label}</span>
      <span className="mt-1.5 block truncate text-[20px] leading-none @3xl:text-[24px] font-semibold tracking-tight text-ink tabular-nums">{value}</span>
      <span className="mt-2 block truncate text-[11px] text-muted" title={hint}>
        {hint}
      </span>
    </>
  );
}

export function Stat(props: { label: string; value: React.ReactNode; hint: string }) {
  return (
    <div className={cell}>
      <Figure {...props} />
    </div>
  );
}

function Metric({ on, onClick, ...props }: { label: string; value: string; hint: string; on: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={`Show ${props.label.toLowerCase()} in the chart`}
      onClick={onClick}
      className={cn(cell, controlTransition, focusRing, "cursor-pointer rounded-[10px]", !on && "hover:bg-ink/[0.03]")}
    >
      <Figure {...props} />
    </button>
  );
}

function TokenMix({ mix }: { mix: UsageMix }) {
  const parts = [
    { label: "Input", value: mix.fresh, color: "color-mix(in srgb, var(--color-ink) 75%, transparent)" },
    { label: "Cached input", value: mix.cached, color: "color-mix(in srgb, var(--color-ink) 30%, transparent)" },
    { label: "Output", value: mix.completion, color: "var(--color-accent)" },
  ];
  return (
    <UsageSection
      title="Token mix"
      action={mix.savedUsd > 0 ? <span className="text-ok tabular-nums">Cache saved {formatUsd(mix.savedUsd)}</span> : null}
    >
      <div className="mb-3 flex h-2 gap-0.5 overflow-hidden rounded-full">
        {parts
          .filter((part) => part.value > 0)
          .map((part) => (
            <span key={part.label} className="min-w-0.5 basis-0" style={{ flexGrow: part.value, background: part.color }} />
          ))}
      </div>
      <div className="grid gap-2">
        {parts.map((part) => (
          <div key={part.label} className="flex items-center gap-2 text-[12px]">
            <Dot color={part.color} />
            <span className="flex-1 text-muted">{part.label}</span>
            <span className="tabular-nums">{formatTokenCount(part.value)}</span>
            <span className="w-10 text-right text-[11px] tabular-nums text-muted">{usageShareLabel(part.value, mix.total)}</span>
          </div>
        ))}
      </div>
    </UsageSection>
  );
}
