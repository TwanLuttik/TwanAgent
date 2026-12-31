import { useMemo, useState } from "react";
import { cn } from "../../../lib/cn";
import type { ContextPanelModel } from "../../../lib/context-panel";
import { contextBreakdown, contextGrowth } from "../../../lib/context-view";
import { surface } from "./bits";
import { ContextBreakdown } from "./ContextBreakdown";
import { ContextCache } from "./ContextCache";
import { ContextHelp } from "./ContextHelp";
import { ContextHistory } from "./ContextHistory";
import { ContextOverview } from "./ContextOverview";

export const contextColumn = "@container mx-auto flex w-full max-w-[640px] flex-col gap-7 px-3 pt-3 pb-8";

export function ContextView({ panel, onNewChat }: { panel: ContextPanelModel; onNewChat?: () => void }) {
  const breakdown = useMemo(() => contextBreakdown(panel), [panel]);
  const growth = useMemo(() => contextGrowth(panel.history, panel.recorded), [panel]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [hover, setHover] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string; n: number } | null>(null);

  function toggle(id: string) {
    const next = new Set(open);
    if (!next.delete(id)) next.add(id);
    setOpen(next);
  }

  function pick(id: string) {
    if (breakdown.fresh) return;
    setOpen(new Set(open).add(id));
    setReveal((prev) => ({ id, n: (prev?.n ?? 0) + 1 }));
  }

  return (
    <div className={contextColumn}>
      <ContextOverview panel={panel} rows={breakdown.rows} hover={hover} onHover={setHover} onPick={pick} onNewChat={onNewChat} />
      <ContextBreakdown panel={panel} breakdown={breakdown} open={open} hover={hover} reveal={reveal} onToggle={toggle} onHover={setHover} />
      {growth.steps.length > 1 ? <ContextHistory panel={panel} growth={growth} /> : null}
      {panel.measured ? <ContextCache panel={panel} growth={growth} /> : null}
      <ContextHelp panel={panel} />
    </div>
  );
}

export function ContextSkeleton() {
  const block = "animate-pulse rounded-full bg-ink/[0.07] motion-reduce:animate-none";
  return (
    <div className={contextColumn} role="status" aria-label="Loading context">
      <div className={cn(surface, "flex flex-col gap-3 p-4")}>
        <span className={cn(block, "h-2.5 w-24")} />
        <span className={cn(block, "h-7 w-20 rounded-[8px]")} />
        <span className={cn(block, "h-3.5 w-full")} />
        <span className={cn(block, "h-2.5 w-40 max-w-full")} />
      </div>
      <div className={cn(surface, "flex flex-col gap-5 p-4")}>
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex flex-col gap-2">
            <span className={cn(block, "h-2.5 w-28")} />
            <span className={cn(block, "h-2 w-full")} />
          </div>
        ))}
      </div>
    </div>
  );
}
