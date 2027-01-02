import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useMemberRuns } from "../../hooks/useCaptainMember";
import { cornerOpen, useCorner, useCornerLink, useHostedCorner, type CornerLink, type CornerState } from "../../hooks/useCornerCard";
import { useLeaving } from "../../hooks/useCornerMotion";
import { useMacroSelect } from "../../hooks/useMacros";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { Plan } from "../../lib/captain-cards";
import { capJobs, cornerSummary, jobDetail, macroJobs, memberJobs, planStepsNow, type MacroJob, type MemberJob } from "../../lib/captain-corner";
import type { MacroRun } from "../../lib/captain-macros";
import { memberActivity } from "../../lib/captain-member";
import { STEP_NOTE, type PlanView, type StepState } from "../../lib/captain-progress";
import { keepSame } from "../../lib/keep-same";
import type { LiveCaptainMember } from "../../lib/captain-settings";
import { feedRow } from "../../lib/captain-link";
import { chatScrollerFor } from "../../lib/chat-scroller";
import { cn } from "../../lib/cn";
import type { MacroScope } from "../../lib/macro-store";
import { RunningElapsed } from "../RunningElapsed";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { CornerCard } from "./CornerCard";
import { CornerBar, FadeIn, Fold, Glyph, MovesCtx, Presence, Swap } from "./CornerMotion";
import { Chevron, Quiet, useFeed, useFeedLive, useFeedLiveSelect } from "./FeedBits";
import { ContinuePlan, LiveSteps, StepGlyph } from "./PlanCard";

/** Bridges the moment between a member finishing and the captain waking. */
const LINGER_MS = 5000;

function useLingering(on: boolean): boolean {
  const [held, setHeld] = useState(on);
  useEffect(() => {
    if (on) {
      setHeld(true);
      return;
    }
    const id = window.setTimeout(() => setHeld(false), LINGER_MS);
    return () => window.clearTimeout(id);
  }, [on]);
  return on || held;
}

const toggleOf = (s: CornerState) => s.toggle;
const bodyOf = (s: CornerState) => (s.fit === "full" ? s.body : s.pop);
const shownOf = (s: CornerState) => cornerOpen(s) && !(s.fit === "full" && s.dock);
const fitOf = (s: CornerState) => s.fit;
const NO_MACROS: MacroJob[] = [];

/** Live macros, held steady while only their output moves. */
function useMacroJobs(scope: MacroScope | null, captain: string): MacroJob[] {
  const held = useRef<{ runs: readonly MacroRun[] | null; captain: string; jobs: MacroJob[] }>({ runs: null, captain, jobs: NO_MACROS });
  return useMacroSelect(scope, (board) => {
    const was = held.current;
    if (was.runs !== board.runs || was.captain !== captain) {
      held.current = { runs: board.runs, captain, jobs: keepSame(was.jobs, board.runs.length ? macroJobs(board.runs, captain) : NO_MACROS) };
    }
    return held.current.jobs;
  });
}

type Props = {
  feedRef: RefObject<HTMLDivElement | null>;
  view: PlanView | null;
  asking: boolean;
  /** Feed key of the open question. */
  askKey?: string;
  macros?: MacroScope | null;
};

/** Progress of the work under way, inside the corner card. */
export const ProgressWidget = memo(function ProgressWidget({ feedRef, view, asking, askKey = "", macros = null }: Props) {
  const feed = useFeedLive();
  const { chatId } = useFeed();
  const runs = useMacroJobs(macros, chatId);
  const active = Boolean(view?.moving) || feed.live.length > 0 || runs.length > 0;
  const shown = useLingering(active) || (asking && Boolean(view));
  const visible = shown && (Boolean(view) || feed.live.length > 0 || runs.length > 0);

  const hosted = useHostedCorner();
  const own = useCornerLink();
  const link = hosted ?? own;
  const [stage, setStage] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!hosted) setStage(feedRef.current?.closest(".chat-scroll")?.parentElement ?? null);
  }, [feedRef, hosted]);
  useLayoutEffect(() => link.settle(), [link]);
  useLayoutEffect(() => {
    link.set({ active: visible });
    return () => link.set({ active: false, peek: false });
  }, [link, visible]);

  const jump = useStableCallback((key: string) => {
    if (link.read().fit === "compact") link.set({ peek: false });
    const scroller = feedRef.current?.closest<HTMLElement>(".chat-scroll");
    const row = feedRow(feedRef.current, key);
    if (!row || !scroller) return;
    const gap = link.landing.current;
    const control = chatScrollerFor(scroller);
    if (control) control.reveal(row, gap);
    else scroller.scrollTo({ top: scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - gap, behavior: "smooth" });
  });

  const held = useLeaving(visible, link.moves);
  if (!held || (!hosted && !visible)) return null;
  return (
    <MovesCtx.Provider value={link.moves}>
      {!hosted && stage ? createPortal(<CornerCard link={own} />, stage) : null}
      <Widget link={link} alone={!hosted} gone={!visible} view={view} asking={asking} askKey={askKey} runs={runs} onJump={jump} />
    </MovesCtx.Provider>
  );
});

type Job = { key: string; state: StepState; name: string } & ({ macro: MacroJob; member?: undefined } | { member: MemberJob<LiveCaptainMember>; macro?: undefined });

function Widget({ link, alone, gone, view: liveView, asking, askKey, runs, onJump }: { link: CornerLink; alone: boolean; gone: boolean; view: PlanView | null; asking: boolean; askKey: string; runs: MacroJob[]; onJump: (key: string) => void }) {
  const feed = useFeedLive();
  const toggle = useCorner(link, toggleOf);
  const body = useCorner(link, bodyOf);
  const open = useCorner(link, cornerOpen);
  const showing = useCorner(link, shownOf);
  const filled = useLeaving(showing, link.moves);
  const fit = useCorner(link, fitOf);
  const [all, setAll] = useState(false);

  const liveJobs = useMemo<Job[]>(() => {
    const waiting = [...feed.approvals.map((row) => row.member_id), feed.shell?.chatId ?? ""].filter(Boolean);
    const list: Job[] = [
      ...runs.map((macro): Job => ({ key: `m:${macro.id}`, state: macro.state, name: macro.name, macro })),
      ...memberJobs(feed.live, liveView, waiting).map((member): Job => ({ key: member.member.id, state: member.state, name: member.member.name, member })),
    ];
    return [...list.filter((job) => job.state === "waiting"), ...list.filter((job) => job.state !== "waiting")];
  }, [runs, feed.live, feed.approvals, feed.shell, liveView]);
  // Finished work keeps its last look while the card folds away.
  const last = useRef({ view: liveView, jobs: liveJobs, live: feed.live });
  if (!gone) last.current = { view: liveView, jobs: liveJobs, live: feed.live };
  const { view, jobs, live } = last.current;

  const leave = useStableCallback(() => {
    if (link.read().fit === "compact") link.set({ peek: false });
  });
  const blocked = feed.approvals.length > 0 || Boolean(feed.shell);
  const summary = cornerSummary(view, jobs, asking, blocked);
  const looseWait = blocked && !jobs.some((job) => job.state === "waiting");
  const first = jobs[0];
  const target = view?.key || (first?.macro ? first.macro.key : feed.cardOf(first?.member?.member.id ?? ""));
  const { shown, hidden, capped } = capJobs(jobs, all);
  const now = useMemo(() => planStepsNow(view, live), [view, live]);
  const nowKey = now.map((row) => view!.steps.indexOf(row)).join(",");
  const full = open && fit === "full";
  const wordy = alone && !full;

  return (
    <>
      {toggle && !gone
        ? createPortal(
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${open ? "Hide" : "Show"} progress. ${summary.label}`}
              title={open ? "Hide progress" : summary.text}
              onClick={() => link.show(!open)}
              className={cn("flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-1.5 text-[11.5px] whitespace-nowrap text-muted hover:bg-wash hover:text-ink", controlTransition, focusRing)}
            >
              {full ? (
                alone ? <FadeIn key="open" className="px-0.5 font-medium text-ink/70">In progress</FadeIn> : null
              ) : (
                <FadeIn key="shut" className="flex min-w-0 items-center gap-1.5">
                  <Glyph state={summary.state} />
                  {wordy ? <span className={cn("max-w-[11rem] min-w-0 truncate font-medium", asking ? "text-warn" : "text-ink")}>{summary.text}</span> : null}
                  {summary.count && !(wordy && !view) ? (
                    <Swap value={summary.count} className="tabular-nums">
                      {summary.count}
                    </Swap>
                  ) : null}
                </FadeIn>
              )}
              <Symbol name="team.expand" className={cn("size-3.5 shrink-0 transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none", open && "rotate-180")} />
            </button>,
            toggle,
          )
        : null}
      {body && filled
        ? createPortal(
            <>
              <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1.5">
                <Presence>
                {asking || looseWait ? (
                  <Fold key="ask">
                  <Row onClick={asking && askKey ? () => onJump(askKey) : undefined}>
                    <span className="flex items-center gap-2 text-[12px] leading-[18px] font-medium text-warn">
                      <StepGlyph state="waiting" />
                      {asking ? "Waiting for your answer" : STEP_NOTE.waiting}
                    </span>
                  </Row>
                  </Fold>
                ) : null}
                {view ? (
                  <Fold key="plan">
                  <PlanHead view={view} now={nowKey} onLeave={leave} />
                  </Fold>
                ) : null}
                </Presence>
                <ul aria-label="Active jobs" className={cn("m-0 flex list-none flex-col p-0 empty:hidden", view && "border-t border-ink/[0.08] pt-1")}>
                  <Presence>
                    {shown.map((job) => (
                      <Fold as="li" key={job.key}>
                        {job.macro ? (
                          <JobRow name={job.macro.name} text={job.macro.text} state={job.macro.state} plan={job.macro.plan} startedAt={job.macro.startedAt} macro target={job.macro.key} onOpen={onJump} />
                        ) : (
                          <MemberRow member={job.member.member} state={job.member.state} step={job.member.step} onLeave={leave} />
                        )}
                      </Fold>
                    ))}
                  </Presence>
                </ul>
                <Presence>
                  {capped ? (
                    <Fold key="more" className="-mx-1 px-1">
                      <Quiet expanded={all} onClick={() => setAll(!all)} className="my-0.5 w-full justify-center">
                        {all ? "Show fewer" : `${hidden} more`}
                      </Quiet>
                    </Fold>
                  ) : null}
                </Presence>
              </div>
              <div className="flex shrink-0 items-center justify-end gap-1 border-t border-ink/[0.08] px-1.5 py-1 empty:hidden">
                {view ? <ContinuePlan view={view} onLeave={leave} /> : null}
                {target ? <JumpButton target={target} onJump={onJump} /> : null}
              </div>
            </>,
            body,
          )
        : null}
    </>
  );
}

/** The plan in play. `now` lists the indexes of the steps worth showing while folded. */
const PlanHead = memo(function PlanHead({ view, now, onLeave }: { view: PlanView; now: string; onLeave: () => void }) {
  const [steps, setSteps] = useState(false);
  const rows = now ? now.split(",").map((i) => view.steps[Number(i)]).filter(Boolean) : [];
  return (
    <div className="px-1.5 pt-1 pb-2">
      <button type="button" aria-expanded={steps} title={steps ? "Hide steps" : "Show all steps"} onClick={() => setSteps(!steps)} className={cn("-mx-1 mb-1.5 flex w-[calc(100%+0.5rem)] cursor-pointer items-start gap-1.5 rounded-[6px] px-1 py-0.5 text-left hover:bg-wash", controlTransition, focusRing)}>
        <span className="line-clamp-2 min-w-0 flex-1 text-[12.5px] leading-[18px] font-semibold text-ink [overflow-wrap:anywhere]">{view.plan.title}</span>
        <Count plan={view.plan} className="text-[11.5px] leading-[18px]" />
        <span className="flex h-[18px] items-center">
          <Chevron open={steps} className="text-muted" />
        </span>
      </button>
      <CornerBar plan={view.plan} view={view} />
      <Presence>
        {steps ? (
          <Fold key="steps" className="-mx-1 px-1">
            <div className="pt-2 pb-0.5">
              <LiveSteps view={view} onLeave={onLeave} />
            </div>
          </Fold>
        ) : rows.length ? (
          <Fold key="now">
            <ul className="m-0 flex list-none flex-col gap-1 p-0 pt-2">
              {rows.map((row, i) => (
                <li key={i} className="flex items-start gap-2 text-[12px] leading-[18px] text-ink/85">
                  <span className="flex h-[18px] shrink-0 items-center">
                    <Glyph state={row.state} />
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <Swap value={row.step.text} className="block">
                      {row.step.text}
                    </Swap>
                    {STEP_NOTE[row.state] ? <span className={cn("block text-[11.5px] leading-4", row.state === "failed" ? "text-err" : row.state === "waiting" ? "text-warn" : "text-muted")}>{STEP_NOTE[row.state]}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          </Fold>
        ) : null}
      </Presence>
    </div>
  );
});

const JumpButton = memo(function JumpButton({ target, onJump }: { target: string; onJump: (key: string) => void }) {
  return (
    <Quiet onClick={() => onJump(target)}>
      <Symbol name="team.jump" className="size-3" />
      Show in chat
    </Quiet>
  );
});

const Count = memo(function Count({ plan, className }: { plan: Plan; className: string }) {
  const text = `${plan.done}/${plan.steps.length}`;
  return (
    <Swap value={text} className={cn("shrink-0 text-muted tabular-nums", className)}>
      {text}
    </Swap>
  );
});

function Row({ onClick, title, children }: { onClick?: () => void; title?: string; children: ReactNode }) {
  const look = "block w-full rounded-[8px] px-1.5 py-1.5 text-left";
  return onClick ? (
    <button type="button" title={title} onClick={onClick} className={cn(look, "cursor-pointer hover:bg-wash focus-visible:ring-inset", controlTransition, focusRing)}>
      {children}
    </button>
  ) : (
    <div className={look}>{children}</div>
  );
}

const MemberRow = memo(function MemberRow({ member, state, step, onLeave }: { member: LiveCaptainMember; state: MemberJob["state"]; step: string; onLeave: () => void }) {
  const feed = useFeed();
  const signal = useFeedLiveSelect((now) => now.signals.get(member.id) ?? "");
  const queued = state === "queued";
  const data = useMemberRuns({ captainId: feed.chatId, home: feed.home, id: member.id, remote: feed.remote, working: !queued, enabled: false, signal });
  const last = data?.runs[data.runs.length - 1];
  const summary = last && !last.report ? last : null;
  const plan = summary?.plan ?? null;
  const own = plan?.steps.find((s) => s.status === "active")?.text ?? "";
  return (
    <JobRow
      name={member.name}
      text={jobDetail({ state, step }, own, memberActivity(member.status, summary))}
      state={state}
      plan={plan}
      startedAt={queued ? 0 : member.started_at}
      target={member.id}
      onOpen={feed.openMember}
      onLeave={onLeave}
    />
  );
});

const JobRow = memo(function JobRow({ name, text, state, plan, startedAt, macro = false, target, onOpen, onLeave }: { name: string; text: string; state: StepState; plan: Plan | null; startedAt: number; macro?: boolean; target: string; onOpen: (target: string) => void; onLeave?: () => void }) {
  return (
    <Row
      onClick={() => {
        onLeave?.();
        onOpen(target);
      }} title={macro ? `Show ${name} in chat` : `Open ${name}`}>
      <span className="flex items-start gap-2">
        <span className="flex h-[18px] w-3.5 shrink-0 items-center justify-center">
          <Glyph state={state} />
        </span>
        <span className="block min-w-0 flex-1">
          <span className="flex items-start gap-2">
            <span className={cn("line-clamp-2 min-w-0 flex-1 text-[12.5px] leading-[18px] font-medium transition-colors duration-200 [overflow-wrap:anywhere] motion-reduce:transition-none", state === "queued" ? "text-ink/70" : "text-ink")}>
              {macro ? <Symbol name="bolt" className="mr-1 inline-block size-3 align-[-1px] text-muted" /> : null}
              {name}
            </span>
            <RunningElapsed startedAt={startedAt} className="shrink-0 text-[11px] leading-[18px] text-muted tabular-nums" />
          </span>
          <Swap value={text} className={cn("line-clamp-2 text-[11.5px] leading-4 [overflow-wrap:anywhere]", state === "waiting" ? "text-warn" : "text-muted")}>
            {text}
          </Swap>
          {plan ? (
            <span className="mt-1 flex items-center gap-2">
              <span className="block min-w-0 flex-1">
                <CornerBar plan={plan} />
              </span>
              <Count plan={plan} className="text-[11px] leading-4" />
            </span>
          ) : null}
        </span>
      </span>
    </Row>
  );
});
