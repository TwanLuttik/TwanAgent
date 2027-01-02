import { memo, useState, type CSSProperties } from "react";
import { useFold } from "../../../hooks/useStoryPane";
import type { Plan } from "../../../lib/captain-cards";
import { briefMarkdown, plainPreview, type MemberReport } from "../../../lib/captain-member";
import { planFill, planStepState } from "../../../lib/captain-member-view";
import type { CaptainProfile } from "../../../lib/captain-profile";
import type { EntryState } from "../../../lib/captain-story-view";
import { cn } from "../../../lib/cn";
import { formatMessageTime } from "../../../lib/relative-time";
import { CaptainAvatar } from "../../CaptainAvatar";
import { ChatMarkdown } from "../../ChatMarkdown";
import { Symbol } from "../../Symbol";
import { Chevron } from "../FeedBits";
import { PlanBar } from "../PlanCard";
import { Empty, FoldBox, Glyph, stagger } from "../story/StoryBits";
import { CopyButton, PAGE_TEXT, Section } from "./MemberParts";

const TITLE = "m-0 min-w-0 flex-1 text-[13px] leading-5 font-semibold text-ink";

export const ReportSection = memo(function ReportSection({ report, at }: { report: MemberReport; at: string }) {
  const failed = report.outcome === "failed";
  const stopped = report.outcome === "stopped";
  const bare = /^(stopped|done)\.?$/i.test(report.text);
  const time = at ? formatMessageTime(at) : "";
  return (
    <section className="story-event" data-tone={failed ? "err" : stopped ? undefined : "ok"}>
      <span className="story-node" aria-hidden />
      <div className="flex items-center gap-1.5">
        <h3 className={TITLE}>{failed ? "Failed" : stopped ? "Stopped" : "Report"}</h3>
        {time ? <span className="text-[11.5px] text-muted tabular-nums">{time}</span> : null}
        {bare ? null : <CopyButton text={report.text} label="Copy report" className="-my-0.5 -mr-1" />}
      </div>
      <div className="channel-panel member-card mt-1.5" data-compact="" data-tone={failed ? "err" : undefined}>
        {bare ? (
          <p className="m-0 text-[13px] leading-[1.55] text-muted">{stopped ? "This member was stopped before writing a report." : "Finished without a written report."}</p>
        ) : failed ? (
          <p className="m-0 text-[13px] leading-[1.55] whitespace-pre-wrap text-ink/85 [overflow-wrap:anywhere]">{report.text}</p>
        ) : (
          <ChatMarkdown text={report.text} className={PAGE_TEXT} />
        )}
      </div>
    </section>
  );
});

/** The member's checklist, drawn like an unfolded request. */
export const PlanSection = memo(function PlanSection({ plan, state, moving }: { plan: Plan; state: EntryState; moving: boolean }) {
  const [open, setOpen] = useState(true);
  const fold = useFold(open);
  const current = plan.steps.find((step) => step.status === "active");
  return (
    <section
      className="story-event"
      data-active={moving ? "" : undefined}
      data-tone={state === "waiting" ? "warn" : undefined}
      style={moving ? ({ "--story-fill-to": planFill(plan) } as CSSProperties) : undefined}
    >
      <span className="story-node" aria-hidden />
      <div className="story-top relative -mx-1.5 -my-1 rounded-[8px] px-1.5 py-1 hover:bg-wash">
        <div className="flex items-center gap-1.5">
          <button type="button" aria-expanded={open} title={plan.title} onClick={() => setOpen(!open)} className="story-hit flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left">
            <span className={cn(TITLE, "flex-initial! [overflow-wrap:anywhere]", open ? "line-clamp-2" : "truncate")}>{plan.title}</span>
            <Chevron open={open} className="text-muted" />
          </button>
          <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
            {moving ? "" : "Paused · "}
            {plan.done}/{plan.steps.length}
          </span>
        </div>
        {!open && current ? <p className="m-0 truncate text-[12px] leading-[18px] text-muted">{current.text}</p> : null}
      </div>
      <div className="mt-2">
        <PlanBar plan={plan} />
      </div>
      <FoldBox fold={fold}>
        <ol className="channel-panel story-cluster mt-2!" data-compact="" aria-label={plan.title}>
          {plan.steps.map((step, i) => {
            const now = planStepState(step.status, state);
            const lead = step.status === "active";
            return (
              <li key={i} className="story-row flex items-start gap-2" style={stagger(i)} data-now={lead ? "" : undefined} data-tone={now === "waiting" ? "warn" : undefined}>
                <Glyph state={now} />
                <span className="sr-only">{step.status === "done" ? "Done:" : step.status === "skipped" ? "Skipped:" : lead ? (moving ? "In progress:" : "Paused:") : "To do:"}</span>
                <span className={cn("min-w-0 flex-1 text-[12.5px] leading-[18px] [overflow-wrap:anywhere]", lead ? "font-medium text-ink" : step.status === "todo" ? "text-ink/75" : "text-muted", step.status === "skipped" && "line-through")}>
                  {step.text}
                </span>
                {step.member ? <span className="max-w-[40%] shrink-0 truncate text-[11.5px] leading-[18px] text-muted">{step.member}</span> : null}
              </li>
            );
          })}
        </ol>
      </FoldBox>
    </section>
  );
});

const From = ({ captain }: { captain: CaptainProfile }) => (
  <CaptainAvatar still color={captain.color} seed={captain.seed} className="size-4 shrink-0 [image-rendering:pixelated]" />
);

export const TaskPreview = memo(function TaskPreview({ task, captain, name, onOpen }: { task: string; captain: CaptainProfile; name: string; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="story-card member-preview group/task" data-tone="ghost">
      <span className="mb-1 flex items-center gap-1.5 text-[11.5px] leading-4 font-medium text-ink/70">
        <From captain={captain} />
        <span className="min-w-0 flex-1 truncate">Task from {name}</span>
        <span className="flex shrink-0 items-center gap-1 font-normal text-muted transition-colors group-hover/task:text-ink">
          <span className="@max-[16.25rem]/story:sr-only">Read all</span>
          <Symbol name="chevron.right" className="size-2.5" />
        </span>
      </span>
      <span className="line-clamp-2 text-[12.5px] leading-[1.5] text-muted [overflow-wrap:anywhere]">{plainPreview(task)}</span>
    </button>
  );
});

export const TaskView = memo(function TaskView({ task, captain, name, started }: { task: string; captain: CaptainProfile; name: string; started: string }) {
  if (!task) return <Empty icon="text.lines" title="No task" text="The task for this member isn't available." />;
  return (
    <section>
      <Section title={`From ${name}`} count={<span className="@max-[16.25rem]/story:hidden">{started}</span>} lead={<From captain={captain} />}>
        <CopyButton text={task} label="Copy task" />
      </Section>
      <div className="channel-panel member-card" data-compact="">
        <ChatMarkdown text={briefMarkdown(task)} className={PAGE_TEXT} />
      </div>
    </section>
  );
});

export const DecisionList = memo(function DecisionList({ rows }: { rows: { allowed: boolean; what: string; at: string }[] }) {
  if (!rows.length) return null;
  return (
    <section>
      <Section title="Your decisions" count={rows.length} />
      <ul className="channel-panel story-cluster" data-compact="">
        {rows.map((row, i) => (
          <li key={i} className="story-row flex items-start gap-2">
            <span className="flex h-[18px] w-4 shrink-0 items-center justify-center">
              <Symbol name={row.allowed ? "checkmark" : "xmark"} className={cn("size-3", row.allowed ? "text-ok" : "text-muted")} />
            </span>
            <span className="sr-only">{row.allowed ? "Approved" : "Skipped"}</span>
            <span className={cn("min-w-0 flex-1 font-mono text-[11px] leading-[18px] [overflow-wrap:anywhere]", row.allowed ? "text-ink/80" : "text-muted line-through")}>{row.what}</span>
            {row.at ? <span className="shrink-0 text-[11px] leading-[18px] text-muted/80 tabular-nums">{formatMessageTime(row.at)}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
});
