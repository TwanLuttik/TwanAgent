import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../../lib/cn";
import { formatTokenCount } from "../../../lib/context";
import type { ContextPanelModel, ContextRow } from "../../../lib/context-panel";
import {
  breakdownSummary,
  itemView,
  largestItems,
  partHint,
  partInfo,
  SETUP_ID,
  wholePercent,
  type ContextBreakdown as Breakdown,
  type ContextItemView,
} from "../../../lib/context-view";
import { Symbol } from "../../Symbol";
import { Segmented } from "../../ui";
import { Amount, Chevron, exact, PartIcon, rowPress, Section, surface, TextButton } from "./bits";

const FIRST_ITEMS = 5;
const TOP_ITEMS = 10;

type View = "kinds" | "items";
const VIEWS = [
  { id: "kinds", label: "By type" },
  { id: "items", label: "Top items" },
] as const;

export function ContextBreakdown({
  panel,
  breakdown,
  open,
  hover,
  reveal,
  onToggle,
  onHover,
}: {
  panel: ContextPanelModel;
  breakdown: Breakdown;
  open: ReadonlySet<string>;
  hover: string | null;
  /** Changes each time a part is picked from the bar. */
  reveal: { id: string; n: number } | null;
  onToggle: (id: string) => void;
  onHover: (id: string | null) => void;
}) {
  const [view, setView] = useState<View>("kinds");
  const list = useRef<HTMLUListElement>(null);
  const largest = largestItems(panel, TOP_ITEMS);
  const canSwitch = largest.length >= 3;
  const shown: View = canSwitch ? view : "kinds";

  useEffect(() => {
    if (!reveal) return;
    setView("kinds");
    const frame = requestAnimationFrame(() => {
      const node = list.current?.querySelector(`[data-part="${CSS.escape(reveal.id)}"]`);
      node?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  if (breakdown.rows.length === 0) {
    return (
      <Section title="What's using it">
        <p className="px-0.5 text-[12px] text-muted">Nothing is in this chat's context yet.</p>
      </Section>
    );
  }

  const note = breakdown.fresh
    ? "Every chat starts with the agent's setup. Your conversation will show up here once you send a message."
    : shown === "items"
      ? "The individual files, commands, and images that take the most space."
      : breakdownSummary(breakdown.rows);

  return (
    <Section
      title="What's using it"
      note={note}
      aside={canSwitch ? <Segmented label="Breakdown view" look="flat" value={shown} options={VIEWS} onChange={setView} /> : null}
    >
      {shown === "items" ? (
        <ul className={cn(surface, "divide-y divide-ink/[0.05] overflow-hidden")}>
          {largest.map((item, index) => {
            const info = partInfo({ id: item.partId, label: item.partId });
            return (
              <li key={`${item.partId}-${item.full}-${index}`} className="flex items-center gap-3 px-3 py-2.5">
                <span title={info.name} className="@max-[20rem]:hidden">
                  <PartIcon icon={info.icon} color={info.color} />
                </span>
                <ItemText item={item} kind={item.kind || (item.partId === "shell" ? "Command" : "Image")} />
                <Amount stacked tokens={item.tokens} share={wholePercent(item.tokens, panel.used)} />
              </li>
            );
          })}
        </ul>
      ) : (
        <ul ref={list} className={cn(surface, "divide-y divide-ink/[0.05] overflow-hidden")}>
          {(breakdown.fresh ? breakdown.setup : breakdown.rows).map((row) => {
            const setup = row.id === SETUP_ID;
            return (
              <PartRow
                key={row.id}
                row={row}
                used={panel.used}
                open={open.has(row.id)}
                hot={hover === row.id}
                expandable={setup || row.items.length > 0}
                onToggle={() => onToggle(row.id)}
                onHover={breakdown.fresh ? undefined : onHover}
              >
                {setup ? (
                  <ul className="-mx-2 flex flex-col gap-0.5">
                    {breakdown.setup.map((part) => (
                      <SetupRow key={part.id} row={part} open={open.has(part.id)} onToggle={() => onToggle(part.id)} />
                    ))}
                  </ul>
                ) : (
                  <Items row={row} />
                )}
              </PartRow>
            );
          })}
        </ul>
      )}
      <p className="mt-2 px-0.5 text-[11px] leading-4 text-muted/80">
        {`Sizes are in tokens. Percentages are of the ${formatTokenCount(panel.used)} tokens in use.`}
      </p>
    </Section>
  );
}

function PartRow({
  row,
  used,
  open,
  hot,
  expandable,
  onToggle,
  onHover,
  children,
}: {
  row: ContextRow;
  used: number;
  open: boolean;
  hot: boolean;
  expandable: boolean;
  onToggle: () => void;
  onHover?: (id: string | null) => void;
  children: ReactNode;
}) {
  const info = partInfo(row);
  return (
    <li data-part={row.id} className="scroll-my-4">
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={onToggle}
        onMouseEnter={() => onHover?.(row.id)}
        onMouseLeave={() => onHover?.(null)}
        className={cn(rowPress, "px-3 py-2.5", hot && "bg-ink/[0.04]")}
      >
        <span className="flex items-start gap-3">
          <span className="mt-0.5 @max-[17rem]:hidden">
            <PartIcon icon={info.icon} color={info.color} />
          </span>
          <span className="block min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{info.name}</span>
              <Amount tokens={row.tokens} share={wholePercent(row.tokens, used)} />
              <span className={cn("flex w-2.5 shrink-0 self-center", !expandable && "invisible")}>
                <Chevron open={open} />
              </span>
            </span>
            <span className="mt-0.5 block text-[12px] leading-[17px] text-muted">{partHint(row)}</span>
            <span className="mt-2 mr-[18px] block h-1 overflow-hidden rounded-full bg-ink/[0.06]">
              <span className="block h-full min-w-[3px] rounded-full" style={{ width: `${row.width}%`, background: info.color }} />
            </span>
          </span>
        </span>
      </button>
      {open && expandable ? <div className="pr-3 pb-3 pl-3 @min-[22rem]:pl-[52px]">{children}</div> : null}
    </li>
  );
}

function SetupRow({ row, open, onToggle }: { row: ContextRow; open: boolean; onToggle: () => void }) {
  const info = partInfo(row);
  const expandable = row.items.length > 0;
  return (
    <li>
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={onToggle}
        className={cn(rowPress, "rounded-[8px] px-2 py-1.5")}
      >
        <span className="flex items-baseline gap-2">
          <Symbol name={info.icon} className="size-3.5 self-center text-muted" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink/90">{info.name}</span>
          <Amount tokens={row.tokens} />
          <span className={cn("flex w-2.5 shrink-0 self-center", !expandable && "invisible")}>
            <Chevron open={open} />
          </span>
        </span>
        <span className="mt-0.5 block pl-[22px] text-[12px] leading-[17px] text-muted">{partHint(row)}</span>
      </button>
      {open && expandable ? (
        <div className="mt-1 mr-2 mb-2 ml-[30px]">
          <Items row={row} />
        </div>
      ) : null}
    </li>
  );
}

function Items({ row }: { row: ContextRow }) {
  const [all, setAll] = useState(false);
  const skills = row.id === "skills";
  const limit = skills ? 12 : FIRST_ITEMS;
  // Hiding a single item behind a button saves nothing.
  const cut = !all && row.items.length > limit + 1;
  const items = (cut ? row.items.slice(0, limit) : row.items).map((item) => itemView(row.id, item));
  const more =
    row.items.length > limit + 1 ? (
      <div className="mt-1.5">
        <TextButton onClick={() => setAll((value) => !value)}>
          {all ? "Show fewer" : `Show ${row.items.length - limit} more`}
        </TextButton>
      </div>
    ) : null;

  if (skills) {
    return (
      <div>
        <ul className="flex flex-wrap gap-1">
          {items.map((item) => (
            <li key={item.full} className="max-w-full truncate rounded-[6px] bg-ink/[0.06] px-1.5 py-0.5 text-[11px] text-ink/80">
              {item.title}
            </li>
          ))}
        </ul>
        {more}
      </div>
    );
  }

  return (
    <div>
      <ul className="flex flex-col gap-2">
        {items.map((item, index) => (
          <li key={`${item.full}-${index}`} className="flex items-start gap-3">
            <ItemText item={item} kind={item.kind} />
            <span className="shrink-0 pr-[18px] text-[12px] leading-[18px] text-muted tabular-nums" title={exact(item.tokens)}>
              {formatTokenCount(item.tokens)}
            </span>
          </li>
        ))}
      </ul>
      {more}
    </div>
  );
}

function ItemText({ item, kind }: { item: ContextItemView; kind: string }) {
  const meta = [kind, item.times].filter(Boolean).join(" · ");
  return (
    <span className="block min-w-0 flex-1" title={item.full}>
      <span className="flex min-w-0 items-baseline gap-1.5 leading-[18px]">
        <span className={cn("min-w-0 truncate", item.mono ? "font-mono text-[11.5px]" : "text-[12px]", item.folded ? "text-muted" : "text-ink/90", item.detail && "max-w-[75%] shrink-0")}>
          {item.title}
        </span>
        {item.detail ? <span className="min-w-0 truncate text-[11px] text-muted/80">{item.detail}</span> : null}
      </span>
      {meta ? <span className="block truncate text-[11px] leading-4 text-muted">{meta}</span> : null}
    </span>
  );
}
