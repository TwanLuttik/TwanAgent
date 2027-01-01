import { memo, useState } from "react";
import { briefMarkdown, type MemberFile, type MemberReport, type MemberStep } from "../../lib/captain-member";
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
import { CopyIcon, MemberIcon, SectionHead } from "./MemberBits";

export const MEMBER_TEXT = "member-text text-[13px] leading-[1.6] text-ink/85";

const QUIET_BUTTON = cn(
  "-mx-1.5 flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] text-muted hover:bg-wash hover:text-ink",
  controlTransition,
  focusRing,
);

const RECENT_STEPS = 6;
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

export const MemberSteps = memo(function MemberSteps({
  id,
  steps,
  toolCount,
  failedCount,
  working,
}: {
  id: string;
  steps: MemberStep[];
  toolCount: number;
  failedCount: number;
  working: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [all, setAll] = useState(false);
  const hidden = working && !all ? Math.max(0, steps.length - RECENT_STEPS) : 0;
  const count = [toolCount ? `${toolCount} ${toolCount === 1 ? "tool call" : "tool calls"}` : "", failedCount ? `${failedCount} failed` : ""]
    .filter(Boolean)
    .join(" · ");
  return (
    <section>
      <SectionHead title="Activity" count={count}>
        {toolCount ? (
          <MemberIcon
            icon={expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"}
            label={expanded ? "Collapse tool calls" : "Expand all tool calls"}
            side="left"
            pressed={expanded}
            onClick={() => setExpanded(!expanded)}
          />
        ) : null}
      </SectionHead>
      {hidden ? (
        <button type="button" className={cn(QUIET_BUTTON, "mb-2")} onClick={() => setAll(true)}>
          <Symbol name="chevron.up" className="size-3" />
          Show {hidden} earlier {hidden === 1 ? "step" : "steps"}
        </button>
      ) : null}
      <div className="flex flex-col gap-3.5">
        {steps.slice(hidden).map((step, i) => {
          const index = hidden + i;
          return (
            <Step
              key={index}
              step={step}
              id={id}
              recent={working && !expanded && index === steps.length - 1}
              expanded={expanded ? true : undefined}
            />
          );
        })}
      </div>
    </section>
  );
});

export const ReportCard = memo(function ReportCard({ report, at }: { report: MemberReport; at: string }) {
  const failed = report.outcome === "failed";
  const stopped = report.outcome === "stopped";
  const bare = /^(stopped|done)\.?$/i.test(report.text);
  const title = failed ? "Failed" : stopped ? "Stopped" : "Report";
  const time = at ? formatMessageTime(at) : "";
  return (
    <section className={cn("rounded-[12px] px-3.5 pt-2 pb-3", failed ? "bg-err/[0.08]" : "bg-ink/[0.045]")}>
      <div className="-mr-1.5 flex min-h-7 items-center gap-1.5">
        <Symbol
          name={failed ? "team.failed" : stopped ? "team.stopped" : "team.done"}
          className={cn("size-[15px]", failed ? "text-err" : stopped ? "text-muted" : "text-ok")}
        />
        <h3 className="m-0 text-[12px] font-medium text-ink">{title}</h3>
        {time ? <span className="text-[12px] text-muted tabular-nums">{time}</span> : null}
        <span className="flex-1" />
        {bare ? null : <CopyIcon text={report.text} label="Copy report" />}
      </div>
      <div className="mt-1">
        {bare ? (
          <p className="m-0 text-[13px] leading-[1.6] text-muted">
            {stopped ? "This member was stopped before writing a report." : "Finished without a written report."}
          </p>
        ) : failed ? (
          <p className="m-0 text-[13px] leading-[1.6] whitespace-pre-wrap text-ink/85 [overflow-wrap:anywhere]">{report.text}</p>
        ) : (
          <ChatMarkdown text={report.text} className={MEMBER_TEXT} />
        )}
      </div>
    </section>
  );
});

export const Decisions = memo(function Decisions({ rows }: { rows: { allowed: boolean; what: string; at: string }[] }) {
  if (!rows.length) return null;
  return (
    <section>
      <SectionHead title="Your decisions" count={rows.length} />
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {rows.map((row, i) => (
          <li key={i} className="flex items-start gap-2 text-[12px] leading-5">
            <Symbol name={row.allowed ? "checkmark" : "xmark"} className={cn("mt-1 size-3", row.allowed ? "text-ok" : "text-muted")} />
            <span className="sr-only">{row.allowed ? "Approved" : "Skipped"}</span>
            <span className={cn("min-w-0 flex-1 font-mono text-[11px] [overflow-wrap:anywhere]", row.allowed ? "text-ink/80" : "text-muted line-through")}>
              {row.what}
            </span>
            {row.at ? <span className="shrink-0 text-[11px] text-muted/70 tabular-nums">{formatMessageTime(row.at)}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
});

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

export const MemberFiles = memo(function MemberFiles({
  changed,
  read,
  onOpen,
}: {
  changed: MemberFile[];
  read: MemberFile[];
  onOpen?: (path: string) => void;
}) {
  const additions = changed.reduce((sum, file) => sum + (file.change?.additions ?? 0), 0);
  const deletions = changed.reduce((sum, file) => sum + (file.change?.deletions ?? 0), 0);
  return (
    <div className="flex flex-col gap-5">
      {changed.length ? (
        <section>
          <SectionHead title="Changed" count={changed.length}>
            <span className="pr-1.5">
              <LineChangeCounts additions={additions} deletions={deletions} />
            </span>
          </SectionHead>
          <ul className="m-0 -mx-2 flex list-none flex-col gap-0.5 p-0">
            {changed.map((file) => (
              <ChangedFile key={file.path} file={file} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ) : null}
      {read.length ? (
        <section>
          <SectionHead title="Read" count={read.length} />
          <ul className="m-0 -mx-2 flex list-none flex-col p-0">
            {read.map((file) => (
              <li key={file.path} className="flex">
                <button
                  type="button"
                  title={file.path}
                  disabled={!onOpen || !file.open}
                  onClick={() => onOpen?.(file.open)}
                  className={cn(FILE_ROW, "group/read cursor-pointer hover:bg-wash disabled:cursor-default disabled:hover:bg-transparent")}
                >
                  <FileName file={file} />
                  {file.calls > 1 ? <span className="shrink-0 text-[11px] text-muted tabular-nums">×{file.calls}</span> : null}
                  {onOpen && file.open ? (
                    <Symbol name="arrow.up.forward" className="size-3 text-muted opacity-0 group-hover/read:opacity-100 group-focus-visible/read:opacity-100" />
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
});
