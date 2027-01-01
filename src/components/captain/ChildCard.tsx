import { useMemo, useState } from "react";
import { useChildCard, useChildToggle } from "../../hooks/useChildCaptain";
import { plainPreview, reportLead } from "../../lib/captain-member";
import type { FeedItem } from "../../lib/captain-timeline";
import { cn } from "../../lib/cn";
import { ChatMarkdown } from "../ChatMarkdown";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { ChildFace, ChildGlyph, childLabel } from "./ChildBits";
import { Chevron, FeedError, Panel, Pill, Quiet, useFeed } from "./FeedBits";

/** Matches the width of team cards. */
export const CHILD_WIDTH = "@container/card max-w-[min(36rem,max(calc(100%-7.5rem),min(100%,26rem)))]";

/** A child captain in its parent's chat. */
export function ChildCard({ item }: { item: Extract<FeedItem, { kind: "child" }> }) {
  const feed = useFeed();
  const { card, board } = useChildCard(item);
  const toggle = useChildToggle(card.record);
  const [expanded, setExpanded] = useState(false);
  const { lead, more } = useMemo(() => reportLead(card.summary), [card.summary]);
  const open = card.record ? feed.openCaptain?.(card.id, card.name) : undefined;
  const members = card.record ? board.members.filter((row) => row.captain_id === card.id).length : 0;
  const task = item.task || card.record?.settings.job || "";
  const gone = card.status === "deleted";
  const faded = gone || card.status === "closed";
  const label = childLabel(card.status);

  const head = (
    <>
      <ChildFace face={card.record} name={card.name} moving={card.status === "working"} className={cn("size-6", faded && "opacity-50")} />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className={cn("truncate text-[12.5px] leading-5 font-medium", faded ? "text-ink/70" : "text-ink")}>{card.name}</span>
        <span className="shrink-0 text-[11.5px] text-muted @max-sm/card:hidden">
          {members ? `${members} ${members === 1 ? "member" : "members"} working` : "Child captain"}
        </span>
      </span>
      <span className={cn("flex shrink-0 items-center gap-1.5 text-[11.5px]", card.status === "needs you" ? "font-medium text-warn" : "text-muted")} aria-live="polite">
        <span className={card.status === "working" ? "channel-working" : undefined}>{label}</span>
        <ChildGlyph status={card.status} />
      </span>
      {open ? <Symbol name="chevron.right" className="size-2.5 shrink-0 text-muted/70" /> : null}
    </>
  );
  const row = "flex min-h-6 w-full min-w-0 items-center gap-2 rounded-[6px] text-left";

  return (
    <Panel compact className={cn(CHILD_WIDTH, "px-3 py-2")} tone={card.status === "needs you" ? "warn" : undefined}>
      {open ? (
        <button type="button" title={`Open ${card.name}`} onClick={open} className={cn(row, "cursor-pointer", focusRing, controlTransition)}>
          {head}
        </button>
      ) : (
        <div className={row}>{head}</div>
      )}
      {card.summary ? (
        <div className="mt-1.5">
          <ChatMarkdown text={expanded ? card.summary : lead} className="member-text text-[12.5px] leading-[1.5] text-ink/85" />
          {more ? (
            <Quiet expanded={expanded} onClick={() => setExpanded(!expanded)} className="mt-0.5 -ml-1.5 text-[11.5px]">
              <Chevron open={expanded} className="mx-px" />
              {expanded ? "Show less" : "Full summary"}
            </Quiet>
          ) : null}
        </div>
      ) : task ? (
        <p
          onClick={open}
          className={cn("m-0 mt-1 line-clamp-2 text-[12.5px] leading-[1.45] text-muted [overflow-wrap:anywhere]", open && "cursor-pointer hover:text-ink/80")}
        >
          {plainPreview(task, 320)}
        </p>
      ) : null}
      {gone ? <p className="m-0 mt-1 text-[11.5px] text-muted">This child captain was deleted.</p> : null}
      {card.status === "needs you" && open ? (
        <Pill solid className="mt-2" onClick={open}>
          Open to answer
        </Pill>
      ) : null}
      {card.status === "closed" && toggle.allowed ? (
        <Pill icon="arrow.clockwise" className="mt-2" disabled={toggle.busy} onClick={() => void toggle.reopen()}>
          Reopen
        </Pill>
      ) : null}
      <FeedError text={toggle.error} className="mt-1.5" />
    </Panel>
  );
}
