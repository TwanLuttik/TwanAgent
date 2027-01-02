import { memo, useState } from "react";
import { briefMarkdown, type MemberStep } from "../../../lib/captain-member";
import { count } from "../../../lib/captain-summary";
import { formatMessageTime } from "../../../lib/relative-time";
import { ChatMarkdown } from "../../ChatMarkdown";
import { PromptImages } from "../../PromptImages";
import { Symbol } from "../../Symbol";
import { ThinkingTrace } from "../../ThinkingTrace";
import { ToolTrail } from "../../ToolTrail";
import { Chevron, Quiet } from "../FeedBits";
import { PAGE_TEXT, Section, SmallIcon } from "./MemberParts";

const RECENT_STEPS = 6;
const RECENT_CALLS = 8;

type Trail = NonNullable<Extract<MemberStep, { kind: "work" }>["trail"]>;

function tail(trail: Trail, size: number): Trail {
  const from = Math.max(0, trail.labels.length - size);
  return { ...trail, labels: trail.labels.slice(from), details: trail.details.slice(from), commands: trail.commands.slice(from), callIds: trail.callIds.slice(from) };
}

/** The newest calls of a working member, open so each one can be inspected. */
function RecentTrail({ trail, id }: { trail: Trail; id: string }) {
  const [all, setAll] = useState(false);
  const hidden = trail.labels.length - RECENT_CALLS;
  const shown = all || hidden <= 0 ? trail : tail(trail, RECENT_CALLS);
  return (
    <div>
      {hidden > 0 ? (
        <div className="-mt-0.5 -ml-1.5 mb-0.5">
          <Quiet expanded={all} onClick={() => setAll(!all)}>
            <Chevron open={all} />
            {all ? "Show latest" : `${hidden} earlier`}
          </Quiet>
        </div>
      ) : null}
      <ToolTrail labels={shown.labels} details={shown.details} commands={shown.commands} live={all || hidden <= 0} conversationId={id} expanded />
    </div>
  );
}

function StepBody({ step, id, recent, expanded }: { step: MemberStep; id: string; recent: boolean; expanded: boolean | undefined }) {
  if (step.kind === "note") return <ChatMarkdown text={step.text} className={PAGE_TEXT} />;
  if (step.kind === "steer") {
    return (
      <div className="story-card py-2!" data-tone={step.from ? undefined : "mine"}>
        <p className="m-0 mb-0.5 flex items-center gap-1.5 text-[11.5px] leading-4 font-medium text-ink">
          <Symbol name="team.message" className={step.from ? "size-3 shrink-0 text-muted" : "story-accent size-3 shrink-0"} />
          <span className="min-w-0 truncate">{step.from || "You"}</span>
          {step.at ? <span className="ml-auto shrink-0 font-normal text-muted tabular-nums">{formatMessageTime(step.at)}</span> : null}
        </p>
        <ChatMarkdown text={briefMarkdown(step.text)} className={PAGE_TEXT} />
      </div>
    );
  }
  if (step.kind === "error") {
    return (
      <p className="story-card m-0 py-2! text-[12.5px] leading-[1.5] text-err [overflow-wrap:anywhere]" data-tone="err">
        {step.text}
      </p>
    );
  }
  if (step.kind === "compaction") {
    return (
      <div className="flex items-center gap-2 text-[11px] leading-4 text-muted/80">
        Context compacted
        <span className="h-px flex-1 bg-(--story-hair)" />
      </div>
    );
  }
  const { trail, thought } = step;
  return (
    <div className="min-w-0 [&>*:last-child]:mb-0 [&_[aria-label='Tool_activity']]:mb-0">
      {thought ? <ThinkingTrace text={thought} /> : null}
      {trail ? (
        recent ? <RecentTrail trail={trail} id={id} /> : <ToolTrail labels={trail.labels} details={trail.details} commands={trail.commands} live={false} conversationId={id} expanded={expanded} />
      ) : null}
      {trail?.shots?.length ? (
        <div className="mt-2">
          <PromptImages images={trail.shots} info={trail.shotInfo} frame="page" />
        </div>
      ) : null}
    </div>
  );
}

const Step = memo(function Step(props: { step: MemberStep; id: string; recent: boolean; expanded: boolean | undefined; live: boolean }) {
  const { step, live, ...rest } = props;
  return (
    <li className="member-step" data-kind={step.kind} data-live={live ? "" : undefined} data-mine={step.kind === "steer" && !step.from ? "" : undefined}>
      <StepBody step={step} {...rest} />
    </li>
  );
});

/** Everything the member did, oldest first, on one rail. */
export const MemberLog = memo(function MemberLog({ id, steps, toolCount, failedCount, working }: { id: string; steps: MemberStep[]; toolCount: number; failedCount: number; working: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [all, setAll] = useState(false);
  const hidden = working && !all ? Math.max(0, steps.length - RECENT_STEPS) : 0;
  const facts =
    toolCount || failedCount ? (
      <>
        {toolCount ? count(toolCount, "tool call") : ""}
        {toolCount && failedCount ? " · " : ""}
        {failedCount ? <span className="text-err">{failedCount} failed</span> : null}
      </>
    ) : undefined;
  return (
    <section>
      <Section title="Activity" count={facts}>
        {toolCount ? (
          <SmallIcon
            icon={expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"}
            label={expanded ? "Collapse tool calls" : "Expand all tool calls"}
            pressed={expanded}
            onClick={() => setExpanded(!expanded)}
          />
        ) : null}
      </Section>
      {hidden ? (
        <div className="-mt-1 mb-1.5 ml-4">
          <Quiet onClick={() => setAll(true)}>
            <Symbol name="chevron.up" className="size-2.5" />
            Show {count(hidden, "earlier step")}
          </Quiet>
        </div>
      ) : null}
      <ol className="m-0 list-none p-0">
        {steps.slice(hidden).map((step, i) => {
          const index = hidden + i;
          const last = working && index === steps.length - 1;
          return <Step key={index} step={step} id={id} live={last} recent={last && !expanded} expanded={expanded ? true : undefined} />;
        })}
      </ol>
    </section>
  );
});
