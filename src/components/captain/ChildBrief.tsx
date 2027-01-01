import { useMemo, useState } from "react";
import { useCaptainBoard, useChildToggle } from "../../hooks/useChildCaptain";
import { childClosed } from "../../lib/captain-children";
import { briefMarkdown } from "../../lib/captain-member";
import type { FeedItem } from "../../lib/captain-timeline";
import { cn } from "../../lib/cn";
import { ChatMarkdown } from "../ChatMarkdown";
import { Symbol } from "../Symbol";
import { focusRing } from "../ui/styles";
import { ChildFace } from "./ChildBits";
import { CHILD_WIDTH } from "./ChildCard";
import { Chevron, FeedError, Panel, Pill, Quiet, useFeed } from "./FeedBits";

const LONG_CHARS = 420;
const LONG_LINES = 7;

/** The job a child captain was started with. */
export function ChildBrief({ item }: { item: Extract<FeedItem, { kind: "brief" }> }) {
  const feed = useFeed();
  const board = useCaptainBoard();
  const parent = item.id ? board.captains.find((row) => row.id === item.id) : undefined;
  const name = parent?.name || item.name;
  const open = parent ? feed.openCaptain?.(parent.id, name) : undefined;
  const [expanded, setExpanded] = useState(false);
  const long = item.text.length > LONG_CHARS || item.text.split("\n").length > LONG_LINES;
  const body = useMemo(() => briefMarkdown(item.text), [item.text]);
  const from = (
    <>
      <ChildFace face={parent} name={name} className="size-5" />
      <span className="truncate text-[12px] text-muted">
        Started by <span className="font-medium text-ink/90">{name}</span>
      </span>
    </>
  );
  return (
    <Panel compact className={cn(CHILD_WIDTH, "px-3 py-2.5")}>
      {open ? (
        <button type="button" title={`Open ${name}`} onClick={open} className={cn("-mx-1 flex max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-full px-1 hover:bg-wash", focusRing)}>
          {from}
          <Symbol name="chevron.right" className="mr-1 size-2.5 shrink-0 text-muted/70" />
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2">{from}</div>
      )}
      {item.text ? (
        <div inert={long && !expanded} className={cn("mt-1.5", long && !expanded && "max-h-[6.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}>
          <ChatMarkdown text={body} className="member-text text-[12.5px] leading-[1.5] text-ink/85" />
        </div>
      ) : null}
      {long ? (
        <Quiet expanded={expanded} onClick={() => setExpanded(!expanded)} className="mt-1 -ml-1.5 text-[11.5px]">
          <Chevron open={expanded} className="mx-px" />
          {expanded ? "Show less" : "Show full brief"}
        </Quiet>
      ) : null}
    </Panel>
  );
}

/** Under the feed of a closed child. */
export function ChildClosed({ chatId }: { chatId: string }) {
  const board = useCaptainBoard();
  const row = board.captains.find((captain) => captain.id === chatId);
  const toggle = useChildToggle(row);
  if (!childClosed(board, chatId)) return null;
  return (
    <Panel compact className={cn(CHILD_WIDTH, "mt-3.5 px-3 py-2")}>
      <div className="flex items-center gap-2.5">
        <Symbol name="team.stopped" className="size-[15px] shrink-0 text-muted" />
        <p className="m-0 min-w-0 flex-1 text-muted">This child captain is closed and hidden from the sidebar.</p>
        {toggle.allowed ? (
          <Pill solid icon="arrow.clockwise" className="shrink-0" disabled={toggle.busy} onClick={() => void toggle.reopen()}>
            Reopen
          </Pill>
        ) : null}
      </div>
      <FeedError text={toggle.error} className="mt-1.5" />
    </Panel>
  );
}
