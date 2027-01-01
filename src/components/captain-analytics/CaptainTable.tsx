import { useState } from "react";
import { CAPTAIN_COLOR, count, endedRuns, MEMBER_COLOR, percent, rowTokens, runLength, type CaptainRow } from "../../lib/captain-analytics";
import { formatTokenCount } from "../../lib/context";
import { folderName } from "../../lib/core";
import { usageShareLabel } from "../../lib/usage";
import { CaptainAvatar } from "../CaptainAvatar";

const LIMIT = 8;
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_3.5rem_3rem] @2xl:grid-cols-[minmax(0,1fr)_8rem_3.5rem_3.5rem_3.5rem_3.5rem_4rem_4rem] items-center gap-x-3";
const WIDE = "hidden @2xl:block";

export function CaptainTable({
  rows,
  total,
  fixed,
  onOpen,
  onFocus,
}: {
  rows: CaptainRow[];
  total: number;
  /** The captain already open, whose own row leads nowhere. */
  fixed?: string;
  onOpen: (id: string) => void;
  onFocus: (id: string | null) => void;
}) {
  const [all, setAll] = useState(false);
  const peak = Math.max(1, total);
  const shown = all ? rows : rows.slice(0, LIMIT);
  return (
    <div className="-mx-2" onMouseLeave={() => onFocus(null)}>
      <div className={`${COLUMNS} px-2 pb-1 text-right text-[11px] text-muted`}>
        <span />
        <span className={WIDE}>Share</span>
        <span className={WIDE}>Captain</span>
        <span className={WIDE}>Team</span>
        <span>Tokens</span>
        <span>Runs</span>
        <span className={WIDE}>Finished</span>
        <span className={WIDE}>Median</span>
      </div>
      {shown.map((row) => {
        const tokens = rowTokens(row);
        const ended = endedRuns(row.runs);
        const sub = [
          folderName(row.home),
          row.parent && `child of ${row.parent}`,
          row.children > 0 && `incl. ${count(row.children, "child", "children")}`,
        ]
          .filter(Boolean)
          .join(" · ");
        const cells = (
          <>
            <span className="flex min-w-0 items-center gap-2.5">
              <CaptainAvatar still seed={row.seed} color={row.color || "blue"} className="size-6 shrink-0 [image-rendering:pixelated]" />
              <span className="min-w-0">
                <span className="block truncate text-[13px] leading-5 font-medium text-ink">{row.name || "Captain"}</span>
                {sub ? <span className="block truncate text-[11px] leading-4 text-muted">{sub}</span> : null}
              </span>
            </span>
            <span className="hidden items-center gap-2 @2xl:flex">
              <span className="flex h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-wash" title="Captain and team tokens">
                <span style={{ width: `${(row.captain_tokens / peak) * 100}%`, background: CAPTAIN_COLOR }} />
                <span style={{ width: `${(row.member_tokens / peak) * 100}%`, background: MEMBER_COLOR }} />
              </span>
              <span className="w-9 shrink-0 text-right text-[11px] text-muted tabular-nums">{usageShareLabel(tokens, total)}</span>
            </span>
            <Cell wide>{formatTokenCount(row.captain_tokens)}</Cell>
            <Cell wide>{formatTokenCount(row.member_tokens)}</Cell>
            <Cell strong>{formatTokenCount(tokens)}</Cell>
            <Cell>{ended + row.runs.running}</Cell>
            <Cell wide>{ended ? percent(row.runs.done / ended) : "—"}</Cell>
            <Cell wide>{runLength(row.runs.median_ms)}</Cell>
          </>
        );
        const hover = { onMouseEnter: () => onFocus(row.id) };
        return row.id === fixed ? (
          <div key={row.id} className={`${COLUMNS} px-2 py-2`} {...hover}>
            {cells}
          </div>
        ) : (
          <button
            key={row.id}
            type="button"
            title={`Show only ${row.name}`}
            onClick={() => {
              onFocus(null);
              onOpen(row.id);
            }}
            onFocus={() => onFocus(row.id)}
            onBlur={() => onFocus(null)}
            {...hover}
            className={`${COLUMNS} w-full cursor-pointer rounded-[8px] px-2 py-2 text-left outline-none hover:bg-wash focus-visible:bg-wash`}
          >
            {cells}
          </button>
        );
      })}
      {rows.length > LIMIT ? (
        <button
          type="button"
          onClick={() => setAll((open) => !open)}
          className="mt-1 w-full cursor-pointer rounded-[8px] py-1.5 text-[12px] text-muted hover:bg-wash hover:text-ink"
        >
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      ) : null}
    </div>
  );
}

function Cell({ children, wide, strong }: { children: React.ReactNode; wide?: boolean; strong?: boolean }) {
  return <span className={`${wide ? WIDE : ""} text-right text-[12px] tabular-nums ${strong ? "font-medium text-ink" : "text-muted"}`}>{children}</span>;
}
