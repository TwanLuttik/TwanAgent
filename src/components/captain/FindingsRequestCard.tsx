import { memo, useState } from "react";
import type { FindingsRequest } from "../../lib/captain-cards";
import { Symbol } from "../Symbol";
import { Chevron, FEED_TEXT, FileChip, Quiet } from "./FeedBits";

const FEW = 5;

const ICONS: [RegExp, string][] = [
  [/^(fix|repair|resolve|patch|address|build|implement)/, "wrench"],
  [/^(add|create)/, "plus"],
  [/^(remove|delete|drop|clean)/, "trash"],
  [/^(investigate|look|check|review|inspect|explore|verify|test)/, "magnifyingglass"],
  [/^(improve|polish|update|refactor|apply)/, "sparkles"],
];

const iconFor = (action: string) => ICONS.find(([words]) => words.test(action.toLowerCase()))?.[1] ?? "checklist";

/** What the user asked for from a findings card, drawn in place of their bubble. */
export const FindingsRequestCard = memo(function FindingsRequestCard({ request }: { request: FindingsRequest }) {
  const [all, setAll] = useState(false);
  const { action, source, from, items } = request;
  const count = items.length;
  const summary = `${action[0].toUpperCase()}${action.slice(1)} ${count} ${count === 1 ? "item" : "items"}`;
  // Hiding a single row saves nothing.
  const folds = count > FEW + 1;
  const rows = folds && !all ? items.slice(0, FEW) : items;
  return (
    <div role="group" aria-label={summary} data-mine="" data-single={count === 1 ? "" : undefined} className={`channel-bubble channel-request min-w-0 ${FEED_TEXT}`}>
      <div className="channel-request-head flex items-center gap-2.5 px-3.5 py-2.5">
        <span className="channel-request-badge flex size-7 shrink-0 items-center justify-center rounded-[8px]">
          <Symbol name={iconFor(action)} className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="m-0 text-[13px] leading-[18px] font-semibold text-ink">{summary}</p>
          <p className="channel-request-source m-0 flex min-w-0 items-center gap-1.5 text-[12px] leading-4">
            <span className="truncate" title={source}>
              {source}
            </span>
            {from ? (
              <>
                <span aria-hidden className="shrink-0 opacity-60">·</span>
                <span className="max-w-[50%] shrink-0 truncate" title={from}>
                  {from}
                </span>
              </>
            ) : null}
          </p>
        </div>
      </div>
      <ul className="m-0 flex list-none flex-col px-3.5 py-1">
        {rows.map((row, i) => (
          <li key={i} className="channel-request-row flex items-start gap-2.5 py-2">
            <span aria-hidden className="flex h-5 w-7 shrink-0 items-center justify-center">
              <span className="channel-request-mark size-1.5 rounded-full" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col items-start gap-x-3 gap-y-1 @lg:flex-row">
              <span className="min-w-0 flex-1 text-[13px] leading-5 whitespace-pre-wrap text-ink/90">{row.title}</span>
              {row.path ? <FileChip path={row.path} className="@lg:max-w-[40%] @lg:shrink-0" /> : null}
            </div>
          </li>
        ))}
      </ul>
      {folds ? (
        <div className="channel-request-row mx-3.5 py-1.5">
          <Quiet onClick={() => setAll(!all)} expanded={all} className="ml-0.5">
            <span className="mr-3.5 flex w-3 justify-center">
              <Chevron open={all} />
            </span>
            {all ? "Show less" : `Show ${count - FEW} more`}
          </Quiet>
        </div>
      ) : null}
    </div>
  );
});
