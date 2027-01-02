import { memo, useState } from "react";
import { briefMarkdown, type MemberFile, type MemberStep } from "../../lib/captain-member";
import { cn } from "../../lib/cn";
import { formatMessageTime } from "../../lib/relative-time";
import { ChatMarkdown } from "../ChatMarkdown";
import { FileIcon } from "../FileIcon";
import { PromptImages } from "../PromptImages";
import { Symbol } from "../Symbol";
import { ThinkingTrace } from "../ThinkingTrace";
import { InlineEditDiff, LineChangeCounts } from "../ToolBody";
import { ToolTrail } from "../ToolTrail";
import { controlTransition, focusRing } from "../ui/styles";
import { MemberIcon } from "./MemberBits";

const MEMBER_TEXT = "member-text text-[13px] leading-[1.6] text-ink/85";

const QUIET_BUTTON = cn(
  "-mx-1.5 flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] text-muted hover:bg-wash hover:text-ink",
  controlTransition,
  focusRing,
);

const RECENT_CALLS = 8;

type Trail = NonNullable<Extract<MemberStep, { kind: "work" }>["trail"]>;

function tail(trail: Trail, count: number): Trail {
  const from = Math.max(0, trail.labels.length - count);
  return {
    ...trail,
    labels: trail.labels.slice(from),
    details: trail.details.slice(from),
    commands: trail.commands.slice(from),
    callIds: trail.callIds.slice(from),
  };
}

/** The newest calls of a working member, open so each one can be inspected. */
function RecentTrail({ trail, id }: { trail: Trail; id: string }) {
  const [all, setAll] = useState(false);
  const hidden = trail.labels.length - RECENT_CALLS;
  const shown = all || hidden <= 0 ? trail : tail(trail, RECENT_CALLS);
  return (
    <div>
      {hidden > 0 ? (
        <button type="button" aria-expanded={all} className={cn(QUIET_BUTTON, "mb-1")} onClick={() => setAll(!all)}>
          <Symbol name="chevron.right" className={cn("size-3 transition-transform motion-reduce:transition-none", all && "rotate-90")} />
          {all ? "Show latest" : `${hidden} earlier`}
        </button>
      ) : null}
      <ToolTrail labels={shown.labels} details={shown.details} commands={shown.commands} live={all || hidden <= 0} conversationId={id} expanded />
    </div>
  );
}

const Step = memo(function Step({
  step,
  id,
  recent,
  expanded,
}: {
  step: MemberStep;
  id: string;
  recent: boolean;
  expanded: boolean | undefined;
}) {
  if (step.kind === "note") return <ChatMarkdown text={step.text} className={MEMBER_TEXT} />;
  if (step.kind === "steer") {
    return (
      <div className={cn("rounded-[10px] px-3 py-2", step.from ? "bg-ink/[0.045]" : "bg-accent/10")}>
        <p className="m-0 mb-0.5 flex items-center gap-1.5 text-[12px] font-medium text-ink">
          <Symbol name="team.message" className="size-[13px] text-muted" />
          {step.from || "You"}
          {step.at ? <span className="font-normal text-muted tabular-nums">{formatMessageTime(step.at)}</span> : null}
        </p>
        <ChatMarkdown text={briefMarkdown(step.text)} className={MEMBER_TEXT} />
      </div>
    );
  }
  if (step.kind === "error") return <p className="m-0 text-[13px] leading-relaxed text-err [overflow-wrap:anywhere]">{step.text}</p>;
  if (step.kind === "compaction") {
    return (
      <div className="flex items-center gap-2 text-[11px] text-muted/70">
        <span className="h-px flex-1 bg-ink/10" />
        Context compacted
        <span className="h-px flex-1 bg-ink/10" />
      </div>
    );
  }
  const { trail, thought } = step;
  return (
    <div className="min-w-0 [&>*:last-child]:mb-0 [&_[aria-label='Tool_activity']]:mb-0">
      {thought ? <ThinkingTrace text={thought} /> : null}
      {trail ? (
        recent ? (
          <RecentTrail trail={trail} id={id} />
        ) : (
          <ToolTrail labels={trail.labels} details={trail.details} commands={trail.commands} live={false} conversationId={id} expanded={expanded} />
        )
      ) : null}
      {trail?.shots?.length ? (
        <div className="mt-2">
          <PromptImages images={trail.shots} info={trail.shotInfo} frame="page" />
        </div>
      ) : null}
    </div>
  );
});

/** Steps without a heading, for use inside the chat. */
export function StepList({ id, steps, working = false }: { id: string; steps: MemberStep[]; working?: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {steps.map((step, i) => (
        <Step key={i} step={step} id={id} recent={working && i === steps.length - 1} expanded={!working && steps.length === 1 ? true : undefined} />
      ))}
    </div>
  );
}

function FileName({ file }: { file: MemberFile }) {
  return (
    <>
      <FileIcon name={file.name} className="size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="max-w-full shrink-0 truncate text-[13px] text-ink">{file.name}</span>
        {file.folder ? <span className="min-w-0 truncate text-[11px] text-muted">{file.folder}</span> : null}
      </span>
    </>
  );
}

const FILE_ROW = cn("flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[8px] px-2 text-left", focusRing);

export function ChangedFile({ file, onOpen }: { file: MemberFile; onOpen?: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const change = file.change;
  const canOpen = Boolean(onOpen && file.open);
  return (
    <li className={cn("rounded-[10px]", open && "bg-ink/[0.04]")}>
      <div className="group/file relative flex items-center rounded-[10px] hover:bg-wash">
        <button type="button" title={file.path} aria-expanded={open} onClick={() => setOpen(!open)} className={cn(FILE_ROW, "cursor-pointer")}>
          <FileName file={file} />
          {change ? (
            <span className={cn("flex", canOpen && "group-hover/file:invisible group-has-[:focus-visible]/file:invisible")}>
              <LineChangeCounts additions={change.additions} deletions={change.deletions} />
            </span>
          ) : null}
        </button>
        {canOpen ? (
          <span className="absolute right-0.5 opacity-0 group-hover/file:opacity-100 group-has-[:focus-visible]/file:opacity-100">
            <MemberIcon icon="arrow.up.forward" label="Open file" side="left" onClick={() => onOpen?.(file.open)} />
          </span>
        ) : null}
      </div>
      {open && change ? (
        <div className="max-h-80 overflow-auto px-1.5 pb-2">
          <InlineEditDiff change={change} />
        </div>
      ) : null}
    </li>
  );
}
