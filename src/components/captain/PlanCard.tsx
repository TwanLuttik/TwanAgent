import { memo, useState } from "react";
import { useMemberRuns } from "../../hooks/useCaptainMember";
import type { Plan, PlanStep } from "../../lib/captain-cards";
import { memberActivity } from "../../lib/captain-member";
import { continuePlanText, STEP_NOTE, type PlanView, type StepState, type StepView } from "../../lib/captain-progress";
import { summaryFor } from "../../lib/captain-timeline";
import { cn } from "../../lib/cn";
import { Symbol } from "../Symbol";
import { Spinner } from "../ui/spinner";
import { controlTransition, focusRing } from "../ui/styles";
import { Panel, Quiet, useFeed, useFeedLiveSelect, useLatch } from "./FeedBits";

export const BAR: Record<StepState, string> = {
  done: "bg-ok",
  skipped: "bg-ink/25",
  todo: "bg-ink/10",
  working: "bg-accent",
  checking: "bg-accent",
  queued: "bg-accent/40",
  waiting: "bg-warn",
  failed: "bg-err",
  stopped: "bg-ink/35",
  paused: "bg-ink/35",
};

const SAID: Record<StepState, string> = {
  done: "Done:",
  skipped: "Skipped:",
  todo: "To do:",
  working: "In progress:",
  checking: "Checking:",
  queued: "Queued:",
  waiting: "Needs approval:",
  failed: "Failed:",
  stopped: "Stopped:",
  paused: "Paused:",
};

const GLYPH: Record<Exclude<StepState, "working" | "checking">, [string, string]> = {
  done: ["team.done", "text-ok"],
  skipped: ["team.skipped", "text-muted/60"],
  todo: ["team.todo", "text-ink/25"],
  queued: ["team.queued", "text-muted"],
  waiting: ["team.failed", "text-warn"],
  failed: ["team.failed", "text-err"],
  stopped: ["team.stopped", "text-muted"],
  paused: ["team.held", "text-muted"],
};

const NOTE_TONE: Partial<Record<StepState, string>> = { waiting: "text-warn", failed: "text-err" };

export const StepGlyph = memo(function StepGlyph({ state, className = "size-3.5" }: { state: StepState; className?: string }) {
  if (state === "working" || state === "checking") return <Spinner className={cn(className, "text-accent")} />;
  const [icon, tone] = GLYPH[state];
  return <Symbol name={icon} className={cn(className, tone)} />;
});

export const plainState = (step: PlanStep, moving: boolean): StepState => (step.status === "active" ? (moving ? "working" : "paused") : step.status);

/** `mini` is a short bar that sits beside a title. */
export const PlanBar = memo(function PlanBar({ plan, mini = false, view }: { plan: Plan; mini?: boolean; view?: PlanView }) {
  // Too many gaps would leave no bar.
  const joined = mini && plan.steps.length > 8;
  return (
    <span className={cn("flex", mini ? "h-[3px] w-12 shrink-0" : "h-1", joined ? "overflow-hidden rounded-full" : "gap-0.5")} role="progressbar" aria-label={plan.title} aria-valuemin={0} aria-valuemax={plan.steps.length} aria-valuenow={plan.done}>
      {plan.steps.map((step, i) => (
        <span key={i} className={cn("flex-1 transition-colors duration-300", !joined && "rounded-full", BAR[view?.steps[i]?.state ?? plainState(step, true)])} />
      ))}
    </span>
  );
});

/** What the member on this step is doing, and how far along its own checklist is. */
export function useStepWork(row: StepView) {
  const feed = useFeed();
  const id = row.run?.id ?? "";
  const working = row.state === "working";
  const live = useFeedLiveSelect((now) => (working ? now.live.find((m) => m.id === id) : undefined));
  const signal = useFeedLiveSelect((now) => (working ? (now.signals.get(id) ?? "") : ""));
  const on = working && Boolean(live);
  const data = useMemberRuns({ captainId: feed.chatId, home: feed.home, id, remote: feed.remote, working: on, enabled: false, signal });
  if (!on || !row.run) return null;
  const summary = data ? summaryFor(row.run, data.runs) : null;
  const plan = summary?.plan ?? null;
  return { text: plan?.steps.find((s) => s.status === "active")?.text || memberActivity(live!.status, summary), plan };
}

function StepDetail({ row }: { row: StepView }) {
  const work = useStepWork(row);
  const note = STEP_NOTE[row.state];
  if (work) {
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-4 font-normal text-muted">
        <span className="truncate">{work.text}</span>
        {work.plan ? (
          <span className="shrink-0 text-muted/80 tabular-nums">
            {work.plan.done}/{work.plan.steps.length}
          </span>
        ) : null}
      </span>
    );
  }
  return note && row.state !== "paused" ? <span className={cn("block text-[11.5px] leading-4 font-normal", NOTE_TONE[row.state] ?? "text-muted")}>{note}</span> : null;
}

type Row = { text: string; member: string; state: StepState; view?: StepView };

function Steps({ rows, large = false, onMember }: { rows: Row[]; large?: boolean; onMember?: (row: Row) => (() => void) | undefined }) {
  return (
    <ol className={cn("m-0 flex list-none flex-col p-0", large && "gap-0.5")}>
      {rows.map((row, i) => {
        const open = row.member ? onMember?.(row) : undefined;
        const lead = row.state !== "done" && row.state !== "skipped" && row.state !== "todo";
        const chip = "ml-2 max-w-[40%] shrink-0 truncate text-[11px]";
        return (
          <li key={i} className={cn("relative flex items-start", large ? "min-h-7 gap-2.5 py-1 text-[13px] leading-5" : "gap-2 py-[3px] text-[12px] leading-[18px]")}>
            {!large && i < rows.length - 1 ? <span aria-hidden className="absolute top-[20px] -bottom-[4px] left-[6.5px] w-px bg-ink/[0.1]" /> : null}
            <span className={cn("flex shrink-0 items-center justify-center", large ? "h-5 w-4" : "h-[18px] w-3.5")}>
              <StepGlyph state={row.state} className={large ? "size-4" : "size-[13px]"} />
            </span>
            <span className="sr-only">{SAID[row.state]}</span>
            <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", lead ? "font-medium text-ink" : row.state === "todo" ? "text-ink/70" : "text-muted", row.state === "skipped" && "line-through")}>
              {row.text}
              {row.view && lead ? <StepDetail row={row.view} /> : null}
            </span>
            {row.member ? (
              open ? (
                <button type="button" title={`Open ${row.member}`} onClick={open} className={cn(chip, "cursor-pointer rounded-[5px] bg-ink/[0.06] px-1.5 text-ink/70 hover:bg-ink/[0.12] hover:text-ink", controlTransition, focusRing)}>
                  {row.member}
                </button>
              ) : (
                <span className={cn(chip, "text-muted")}>{row.member}</span>
              )
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

/** A member's own checklist. */
export const PlanSteps = memo(function PlanSteps({ plan, moving, compact = false }: { plan: Plan; moving: boolean; compact?: boolean }) {
  return <Steps large={!compact} rows={plan.steps.map((step) => ({ text: step.text, member: step.member, state: plainState(step, moving) }))} />;
});

const namedIn = (now: { memberNamed: (name: string) => string }) => now.memberNamed;

/** The captain's plan, with each step's real state. */
export function LiveSteps({ view, onLeave }: { view: PlanView; onLeave?: () => void }) {
  const feed = useFeed();
  const memberNamed = useFeedLiveSelect(namedIn);
  return (
    <Steps
      rows={view.steps.map((row) => ({ text: row.step.text, member: row.step.member, state: row.state, view: row }))}
      onMember={(row) => {
        const id = row.view?.run?.id || memberNamed(row.member);
        return id
          ? () => {
              onLeave?.();
              feed.openMember(id);
            }
          : undefined;
      }}
    />
  );
}

export const ContinuePlan = memo(function ContinuePlan({ view, onLeave }: { view: PlanView; onLeave?: () => void }) {
  const { send } = useFeed();
  const [sent, latch] = useLatch(6000);
  if (!send || view.moving || view.plan.finished) return null;
  return (
    <Quiet
      disabled={sent}
      className="text-ink/85!"
      onClick={() => {
        latch();
        onLeave?.();
        send(continuePlanText(view.plan));
      }}
    >
      <Symbol name="team.resume" className="size-3" />
      Continue
    </Quiet>
  );
});

/** `view` is the plan read against its members. */
export function PlanCard({ plan, view, current }: { plan: Plan; view?: PlanView; current: boolean }) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (current && !plan.finished);
  return (
    <Panel compact className={cn("w-fit max-w-[min(100%,28rem)]", open && "min-w-[min(100%,22rem)]")}>
      <button type="button" aria-expanded={open} onClick={() => setToggled(!open)} className={cn("group/plan flex h-8 w-full cursor-pointer items-center gap-2 rounded-[12px] px-2.5 text-left", focusRing)}>
        {plan.finished ? <StepGlyph state="done" /> : <Symbol name="checklist" className="size-3.5 shrink-0 text-muted" />}
        <span className="min-w-0 flex-1 truncate pr-2 font-medium text-ink">{plan.title}</span>
        {current && view && !view.moving ? <span className="shrink-0 text-[11.5px] text-muted">Paused</span> : null}
        {plan.finished ? null : <PlanBar plan={plan} view={view} mini />}
        <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
          {plan.done}/{plan.steps.length}
        </span>
        <Symbol name="team.expand" className={cn("size-3.5 text-muted transition-transform group-hover/plan:text-ink motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {open ? (
        <div className="px-2.5 pb-2">
          {view ? <LiveSteps view={view} /> : <PlanSteps plan={plan} moving={false} compact />}
          {current && view && !view.moving ? (
            <div className="mt-1 -mb-0.5 flex justify-end empty:hidden">
              <ContinuePlan view={view} />
            </div>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
