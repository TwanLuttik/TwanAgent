import { cn } from "../../../lib/cn";
import { formatTokenCount, type UsageTone } from "../../../lib/context";
import type { ContextPanelModel, ContextRow } from "../../../lib/context-panel";
import { contextStatus, partInfo, wholePercent } from "../../../lib/context-view";
import { Symbol } from "../../Symbol";
import { Button } from "../../ui";
import { exact, surface } from "./bits";

const PILL: Record<UsageTone, string> = {
  ok: "bg-ok/12 text-ok",
  warn: "bg-warn/12 text-warn",
  high: "bg-err/12 text-err",
};
const FIGURE: Record<UsageTone, string> = { ok: "text-ink", warn: "text-warn", high: "text-err" };

export function ContextOverview({
  panel,
  rows,
  hover,
  onHover,
  onPick,
  onNewChat,
}: {
  panel: ContextPanelModel;
  rows: ContextRow[];
  hover: string | null;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
  onNewChat?: () => void;
}) {
  const status = contextStatus(panel);
  const free = Math.max(0, panel.window - panel.used);
  const scale = Math.max(panel.window, panel.used, 1);
  const mark = panel.compactAt > 0 ? (panel.compactAt / scale) * 100 : null;
  const hovered = rows.find((row) => row.id === hover);
  // Slivers too thin to see would only add gaps and push the fill past its true end.
  const segments = rows.filter((row, index) => index === 0 || row.tokens / scale >= 0.008);

  return (
    <section className={cn(surface, "overflow-hidden")} aria-label="Context usage">
      <div className="px-4 pt-3.5 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[12px] text-muted">Context window</h2>
          <span className={cn("flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium", PILL[status.tone])}>
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
            {status.label}
          </span>
        </div>
        <p className="mt-1.5 flex items-baseline gap-1.5">
          <span className={cn("text-[32px] leading-9 font-semibold tracking-[-0.03em] tabular-nums", FIGURE[status.tone])}>
            {wholePercent(panel.used, panel.window)}
          </span>
          <span className="text-[14px] text-muted">full</span>
        </p>

        <div className="relative mt-4">
          <div
            role="meter"
            aria-label="Context used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={panel.percent}
            aria-valuetext={`${exact(panel.used)} of ${exact(panel.window)}`}
            className="h-3.5 w-full overflow-hidden rounded-[5px] bg-ink/[0.08]"
            onMouseLeave={() => onHover(null)}
          >
            {segments.length > 0 ? (
              <div className="flex h-full min-w-1 gap-[2px] overflow-hidden rounded-r-[3px]" style={{ width: `${(panel.used / scale) * 100}%` }}>
                {segments.map((row) => (
                  <span
                    key={row.id}
                    className="h-full min-w-[2px] basis-0 cursor-pointer transition-opacity duration-150 motion-reduce:transition-none"
                    style={{
                      flexGrow: row.tokens,
                      background: partInfo(row).color,
                      opacity: hovered && hovered.id !== row.id ? 0.3 : 1,
                    }}
                    onMouseEnter={() => onHover(row.id)}
                    onClick={() => onPick(row.id)}
                  />
                ))}
              </div>
            ) : null}
          </div>
          {mark != null ? (
            <span
              aria-hidden
              className="pointer-events-none absolute -inset-y-1 w-[2px] -translate-x-1/2 rounded-full bg-ink/70 ring-2 ring-canvas"
              style={{ left: `${mark}%` }}
            />
          ) : null}
        </div>

        {/* The resting line keeps its place while another is shown, so hovering never shifts the page. */}
        <div className="relative mt-2.5 text-[12px] leading-[18px] tabular-nums">
          <div className={cn("flex flex-wrap items-baseline justify-between gap-x-3", hovered && "invisible")}>
            <span className="text-muted" title={`${exact(panel.used)} of ${exact(panel.window)}`}>
              <span className="text-ink">{`${panel.measured ? "" : "≈ "}${formatTokenCount(panel.used)}`}</span>
              {` of ${formatTokenCount(panel.window)} tokens`}
            </span>
            <span className="text-muted" title={exact(free)}>{`${formatTokenCount(free)} left`}</span>
          </div>
          {hovered ? (
            <div className="absolute inset-x-0 top-0 flex items-center justify-between gap-3" aria-hidden>
              <span className="flex min-w-0 items-center gap-1.5 text-ink">
                <span className="size-2 shrink-0 rounded-full" style={{ background: partInfo(hovered).color }} />
                <span className="truncate">{partInfo(hovered).name}</span>
              </span>
              <span className="shrink-0 text-muted">
                <span className="text-ink">{formatTokenCount(hovered.tokens)}</span> tokens
              </span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex gap-2.5 border-t border-ink/[0.06] px-4 py-3">
        {mark != null && status.tone === "ok" ? (
          <span className="flex h-[18px] w-3.5 shrink-0 items-center justify-center" aria-hidden>
            <span className="h-3 w-[2px] rounded-full bg-ink/70" />
          </span>
        ) : (
          <Symbol
            name={status.tone === "ok" ? "info.circle" : "exclamationmark.triangle"}
            className={cn("mt-0.5 size-3.5", status.tone === "ok" ? "text-muted" : FIGURE[status.tone])}
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-[12px] leading-[18px] text-ink/75">{status.next}</p>
          {panel.compacted ? (
            <p className="mt-1 text-[12px] leading-[18px] text-muted">
              Earlier messages were already summarized. You still see them in the chat; the model only sees the summary.
            </p>
          ) : null}
          {status.offerNewChat && onNewChat ? (
            <div className="mt-2.5 text-[12px]">
              <Button size="sm" onClick={onNewChat}>
                <Symbol name="plus" className="size-3" />
                Start a new chat
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
