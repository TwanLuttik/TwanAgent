import { cn } from "../../lib/cn";
import type { ProviderId } from "../../lib/provider";
import type { UsageBar, UsageView } from "../../lib/provider-overview";
import { USAGE_PROVIDER_COLORS } from "../../lib/usage-report";

const toneColor = { warn: "var(--color-warn)", err: "var(--color-err)" };
const toneText = { normal: "text-ink", warn: "text-warn", err: "text-err" };

/** Every limit on one login, side by side. */
export function UsageBars({ provider, bars }: { provider: ProviderId; bars: UsageBar[] }) {
  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-4 @md:grid-cols-2">
      {bars.map((bar, index) => (
        <div key={`${bar.id}:${index}`} className="grid min-w-0 gap-1.5" title={bar.resetTitle || undefined}>
          <div className="flex items-baseline justify-between gap-3 text-[12px] leading-4">
            <span className="truncate text-ink/80">{bar.label}</span>
            <span className={cn("shrink-0 font-medium tabular-nums", toneText[bar.tone])}>{bar.text}</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-ink/[0.09]"
            role="meter"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(bar.used)}
            aria-label={`${bar.label}: ${bar.text}`}
          >
            <div
              className="h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none"
              style={{
                width: `${bar.used}%`,
                minWidth: bar.used > 0 ? 6 : 0,
                background: bar.tone === "normal" ? USAGE_PROVIDER_COLORS[provider] : toneColor[bar.tone],
              }}
            />
          </div>
          <div className="truncate text-[11px] leading-4 text-muted tabular-nums">{bar.reset}</div>
        </div>
      ))}
    </div>
  );
}

/** A credit balance, for the right side of a row. */
export function UsageCredit({ view }: { view: Extract<UsageView, { kind: "credit" }> }) {
  return (
    <span className="flex shrink-0 items-baseline gap-1.5 text-[12px] whitespace-nowrap">
      <span className={cn("font-medium tabular-nums", toneText[view.tone])}>{view.value}</span>
      <span className="text-muted">{view.label}</span>
    </span>
  );
}

/** Holds the place of the limits while they load. */
export function UsageLoading() {
  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-4 @md:grid-cols-2" aria-busy="true" aria-label="Loading usage">
      {[0, 1].map((slot) => (
        <div key={slot} className="grid animate-pulse gap-2 motion-reduce:animate-none">
          <div className="h-2.5 w-24 rounded-full bg-ink/[0.07]" />
          <div className="h-1.5 rounded-full bg-ink/[0.09]" />
          <div className="h-2 w-16 rounded-full bg-ink/[0.05]" />
        </div>
      ))}
    </div>
  );
}
