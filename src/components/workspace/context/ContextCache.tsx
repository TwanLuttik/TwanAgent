import { cn } from "../../../lib/cn";
import { formatTokenCount } from "../../../lib/context";
import type { ContextPanelModel } from "../../../lib/context-panel";
import { cacheSummary, wholePercent, type ContextGrowth } from "../../../lib/context-view";
import { exact, Section, surface } from "./bits";

export function ContextCache({ panel, growth }: { panel: ContextPanelModel; growth: ContextGrowth }) {
  const fresh = Math.max(0, panel.used - panel.cached);
  const share = panel.used > 0 ? (panel.cached / panel.used) * 100 : 0;
  const overall = growth.cacheOverall != null && panel.recorded > 1 ? wholePercent(growth.cacheOverall, 1) : "";
  return (
    <Section title="Reused from cache">
      <div className={cn(surface, "px-4 py-3.5")}>
        <p className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="flex items-baseline gap-1.5">
            <span className="text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink tabular-nums">
              {wholePercent(panel.cached, panel.used)}
            </span>
            <span className="text-[12px] text-muted">on the last step</span>
          </span>
          {overall ? <span className="text-[12px] text-muted tabular-nums">{`${overall} over the whole chat`}</span> : null}
        </p>
        <div className="mt-2 flex h-1.5 gap-[2px] overflow-hidden rounded-full bg-ink/[0.08]" aria-hidden>
          {share > 0 ? <span className="h-full min-w-[3px] rounded-full bg-ok/80" style={{ width: `${share}%` }} /> : null}
        </div>
        <div className="mt-2 flex flex-wrap justify-between gap-x-3 gap-y-1 text-[11px] text-muted tabular-nums">
          <span className="flex items-center gap-1.5" title={exact(panel.cached)}>
            <span className="size-1.5 rounded-full bg-ok/80" />
            {`${formatTokenCount(panel.cached)} reused`}
          </span>
          <span className="flex items-center gap-1.5" title={exact(fresh)}>
            <span className="size-1.5 rounded-full bg-ink/20" />
            {`${formatTokenCount(fresh)} read fresh`}
          </span>
        </div>
        <p className="mt-3 text-[12px] leading-[18px] text-muted">{cacheSummary(panel.cached)}</p>
      </div>
    </Section>
  );
}
