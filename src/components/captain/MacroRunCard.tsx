import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCaptainSelect } from "../../hooks/useCaptainSelect";
import { useMacroAction } from "../../hooks/useMacros";
import {
  alreadyDone,
  approvalDetail,
  canResume,
  declinedPartway,
  doneSoFar,
  formatTokens,
  formatTook,
  isLive,
  macroApproval,
  needsAction,
  RESOLUTION,
  RUN_WORD,
  runFocus,
  runHeadline,
  runProgress,
  runView,
  stepAside,
  type MacroRun,
  type MacroStepRun,
} from "../../lib/captain-macros";
import { answerCaptainApproval } from "../../lib/captain-store";
import { cn } from "../../lib/cn";
import { handMacroToBuilder, retryMacro, stopMacro } from "../../lib/macro-store";
import { tip } from "../../lib/tooltip";
import { RiseSwap } from "../RiseSwap";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui/button";
import { focusRing } from "../ui/styles";
import { Chevron, FeedError, Panel, Pill, Quiet } from "./FeedBits";
import { MACRO_ICON, MacroBar, MacroGlyph, MacroTag, MacroTile, MacroTrack, StepTag } from "./MacroBits";

export const LOG = "m-0 max-h-44 overflow-auto rounded-[9px] bg-[var(--bubble-well,var(--color-wash))] px-3 py-2 font-mono text-[11px] leading-4 whitespace-pre-wrap text-ink/70 [overflow-wrap:anywhere]";
const AI_OUTPUT = "macro-ai-output my-1 max-h-48 overflow-auto rounded-[8px] px-2.5 py-1.5 leading-[18px] whitespace-pre-wrap text-ink/90 [overflow-wrap:anywhere]";
const GLYPH = "size-[15px]";

/** Its own clock, so a tick redraws only this text. */
const Elapsed = memo(function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [since]);
  return <>{formatTook(now - since)}</>;
});

function Log({ text, command, follow }: { text: string; command?: string; follow?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node && follow && stuck.current) node.scrollTop = node.scrollHeight;
  }, [text, follow]);
  return (
    <pre
      ref={ref}
      className={cn(LOG, "my-1")}
      onScroll={(e) => {
        const n = e.currentTarget;
        stuck.current = n.scrollHeight - n.scrollTop - n.clientHeight < 24;
      }}
    >
      {command ? <span className="block text-ink">$ {command}</span> : null}
      {text}
    </pre>
  );
}

function RunStep({ step, last, over, review }: { step: MacroStepRun; last: boolean; over: boolean; review: string }) {
  const [open, setOpen] = useState(false);
  const running = step.status === "running";
  const broke = step.status === "failed" || step.status === "interrupted";
  const ai = step.type === "ai" && step.status === "done";
  const command = step.type === "shell" || step.type === "script" ? step.detail : "";
  const canOpen = !running && !broke && !ai && Boolean(step.output) && step.status !== "skipped";
  const aside = review ? "" : stepAside(step);
  const took = review ? "" : running ? <Elapsed since={step.started_at} /> : step.carried ? "earlier" : step.status === "pending" ? (over ? "Not run" : "Pending") : step.status === "skipped" ? "Skipped" : step.duration_ms ? formatTook(step.duration_ms) : "";
  const line = (
    <>
      <span className={cn(review ? "min-w-0 [overflow-wrap:anywhere]" : "max-w-[60%] shrink-0 truncate", review || running ? "font-medium text-ink" : broke ? "font-medium text-err" : step.status === "pending" ? "text-ink/55" : "text-ink/75")}>{step.title}</span>
      {step.tokens ? (
        <MacroTag icon="sparkles" tone="ai">
          {formatTokens(step.tokens)}
        </MacroTag>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{aside}</span>
      {review ? <StepTag type={step.type} /> : <span className="min-w-12 shrink-0 text-right text-[11.5px] text-muted tabular-nums">{took}</span>}
    </>
  );
  return (
    <li data-current={running || broke || step.status === "stopped" ? "" : undefined} className="relative flex gap-2.5 py-[2px] text-[12.5px] leading-5">
      {last ? null : <span aria-hidden className="absolute top-[21px] -bottom-[3px] left-[6.5px] w-px bg-ink/10" />}
      <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">
        <MacroGlyph status={step.status} />
      </span>
      <div className="min-w-0 flex-1">
        {canOpen ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn("flex w-full cursor-pointer items-center gap-2 rounded-[5px] text-left", focusRing)}>
            {line}
          </button>
        ) : (
          <div className="flex items-center gap-2">{line}</div>
        )}
        {review ? <pre className={cn(LOG, "my-1 mb-2 max-h-80 text-ink/90")}>{review}</pre> : null}
        {ai ? <div className={AI_OUTPUT}>{step.output}</div> : null}
        {step.status === "stopped" && step.error && step.error !== "Stopped." ? <div className="text-[12px] text-muted">{step.error}</div> : null}
        {broke && step.error ? <div className="text-[12px] text-err [overflow-wrap:anywhere]">{step.error}</div> : null}
        {running && step.error ? <div className="text-[12px] text-warn">{step.error}</div> : null}
        {running && (command || step.output) ? <Log command={command} text={step.output} follow /> : null}
        {running && !command && !step.output ? <div className="truncate text-[12px] text-muted">{step.type === "ai" ? "Asking the model…" : step.detail}</div> : null}
        {(broke || open) && step.output ? <Log command={command} text={step.output} follow /> : null}
      </div>
    </li>
  );
}

function Params({ run, className }: { run: MacroRun; className?: string }) {
  const params = Object.entries(run.params);
  if (!params.length) return null;
  const waiting = run.status === "waiting";
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {params.map(([name, value]) => {
        const flag = run.spec?.params?.find((p) => p.name === name)?.type === "bool";
        return (
          <span key={name} title={value} className={cn("inline-flex max-w-full gap-1.5 rounded-[7px] bg-ink/[0.05] px-2.5 text-[12px] text-muted", waiting ? "min-h-6 items-baseline py-[3px]" : "h-6 items-center")}>
            {name}
            {flag ? <span className={value === "true" ? "text-ok" : ""}>{value === "true" ? "on" : "off"}</span> : <b className={cn("font-mono text-[11.5px] font-medium text-ink", waiting ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate")}>{value}</b>}
          </span>
        );
      })}
    </div>
  );
}

/** Every step. A long list scrolls and opens at the step that matters. */
function StepList({ run }: { run: MacroRun }) {
  const ref = useRef<HTMLOListElement>(null);
  const waiting = run.status === "waiting";
  useLayoutEffect(() => {
    const list = ref.current;
    const row = list?.querySelector<HTMLElement>("[data-current]");
    if (!list || !row) return;
    // Start on a whole row, a few above the current one.
    const rows = [...list.children] as HTMLElement[];
    const most = list.scrollHeight - list.clientHeight;
    const top = rows.slice(0, rows.indexOf(row) + 1).find((r) => row.offsetTop - r.offsetTop <= 80) ?? row;
    const fits = rows.filter((r) => r.offsetTop <= Math.min(top.offsetTop, most)).pop();
    list.scrollTop = fits?.offsetTop ?? 0;
  }, []);
  return (
    <ol ref={ref} className={cn("relative m-0 list-none", waiting ? "border-t border-ink/[0.07] px-4 py-2" : "max-h-[24rem] overflow-auto px-3 pb-2")}>
      {run.steps.map((step, i) => (
        <RunStep key={i} step={step} last={i === run.steps.length - 1} over={!isLive(run)} review={approvalDetail(run, i)} />
      ))}
    </ol>
  );
}

/** The one step a compact card shows. Its height never changes. */
function Focus({ run }: { run: MacroRun }) {
  const focus = runFocus(run);
  const running = run.status === "running";
  const step = run.steps[focus.index] as MacroStepRun | undefined;
  const answer = !running && focus.status === "done" && step?.type === "ai" ? step.output : "";
  const took = running ? (focus.since ? <Elapsed since={focus.since} /> : "") : step?.duration_ms ? formatTook(step.duration_ms) : "";
  return (
    <>
      <div className="mt-1 flex h-6 items-center gap-2">
        <span className="flex w-5 shrink-0 justify-center">
          <MacroGlyph status={focus.status} />
        </span>
        <span className={cn("grid shrink-0", focus.retry ? "max-w-[45%]" : "max-w-[65%]", "grid-cols-[minmax(0,1fr)] overflow-hidden font-medium text-ink")} aria-live="polite">
          <RiseSwap value={focus.title} title={focus.title} className="col-start-1 row-start-1 truncate" />
        </span>
        {focus.retry ? (
          <MacroTag icon="team.retry" tone="warn">
            {focus.retry}
          </MacroTag>
        ) : null}
        <span title={answer ? undefined : focus.line || undefined} className={cn("min-w-0 flex-1 truncate", focus.tone === "code" ? "font-mono text-[11px] text-muted" : focus.tone === "warn" ? "text-[12px] text-warn" : "text-[12px] text-muted")}>
          {answer ? "" : focus.line}
        </span>
        <span className="min-w-10 shrink-0 text-right text-[11.5px] text-muted tabular-nums">{took}</span>
      </div>
      {answer ? <div className={cn(AI_OUTPUT, "mt-1.5 mb-0 max-h-24!")}>{answer}</div> : null}
    </>
  );
}

/** One run, live while it works. `captain` is who sends a builder after a failure. */
export function MacroRunCard({ run, captain = "", folded = false }: { run: MacroRun; captain?: string; folded?: boolean }) {
  const live = isLive(run);
  const [toggled, setToggled] = useState<boolean | null>(null);
  // A run watched live keeps its compact shape when it ends.
  const [watched, setWatched] = useState(live);
  if (live && !watched) setWatched(true);
  const { busy, error, run: act } = useMacroAction();
  const approval = useCaptainSelect((view) => (run.status === "waiting" ? macroApproval(run, view.approvals.filter((a) => a.captain_id === run.captain_id)) : undefined));
  const asking = needsAction(run);
  const view = runView(run, { toggled, watched, folded });
  const { done, total, at } = runProgress(run);
  const resumable = canResume(run);
  const bad = run.status === "failed" || run.status === "interrupted";
  const step = run.steps[at] as MacroStepRun | undefined;
  const stepFailed = step && step.status !== "pending" && step.error;
  const after = RESOLUTION[run.resolution] ?? "";
  const waiting = run.status === "waiting";
  const running = run.status === "running";
  const unstarted = run.status === "declined" && !declinedPartway(run);
  const tone = bad ? "text-err" : waiting ? "text-warn" : "text-muted";
  const stop = () => void act(() => stopMacro(run));

  if (view === "folded") {
    return (
      <Panel compact className="w-fit max-w-full min-w-[min(100%,22rem)]">
        <button type="button" aria-expanded={false} onClick={() => setToggled(true)} className={cn("flex h-9 w-full cursor-pointer items-center gap-2 rounded-[12px] px-3 text-left", focusRing)}>
          <MacroGlyph status={run.status} />
          <span className="min-w-0 truncate font-medium text-ink">{run.name}</span>
          <span className={cn("min-w-0 flex-1 truncate pr-2 text-[12px]", tone)}>{after || runHeadline(run)}</span>
          <MacroBar mini steps={run.steps} label={run.name} />
          <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
            {done}/{total}
          </span>
          <Chevron open={false} className="text-muted" />
        </button>
      </Panel>
    );
  }

  if (waiting) {
    const answer = (allow: boolean) => approval && void act(() => answerCaptainApproval(approval, allow));
    return (
      <Panel tone="warn">
        <div className="px-4 py-3">
          <div className="flex items-center gap-2.5">
            <MacroTile small />
            <span className="min-w-0 truncate font-semibold text-ink">{run.name}</span>
            <span className={cn("min-w-0 flex-1 truncate text-[12px] tabular-nums", tone)} aria-live="polite">
              {runHeadline(run)}
            </span>
            {approval ? null : (
              <Pill icon="stop.fill" disabled={busy} onClick={stop}>
                Stop
              </Pill>
            )}
          </div>
          <Params run={run} className="mt-2.5" />
          {run.asking_step ? (
            <div className="mt-3">
              <MacroBar steps={run.steps} label={run.name} />
            </div>
          ) : null}
        </div>
        <StepList run={run} />
        {approval ? (
          <div className="flex gap-1.5 border-t border-ink/[0.07] px-4 py-3">
            <Pill solid onClick={() => answer(true)}>
              {run.asking_step ? "Run step" : "Run"}
            </Pill>
            <Pill onClick={() => answer(false)}>Don't run</Pill>
          </div>
        ) : null}
        <FeedError text={error} className="px-4 pb-3" />
      </Panel>
    );
  }

  const full = view === "full";
  const halted = !running && run.status !== "done" && run.status !== "declined";
  // A step that broke keeps its error and output in view.
  const broke = !running && step && (step.status === "failed" || step.status === "interrupted");
  const toggleLabel = full ? "Hide steps" : "Show all steps";
  return (
    <Panel compact tone={asking ? "err" : undefined} className={cn("@container", folded && "max-w-[min(36rem,max(calc(100%-7.5rem),min(100%,26rem)))]")}>
      <div className="px-3 pt-2 pb-3">
        <div className="flex h-7 items-center gap-2">
          <span className="flex w-5 shrink-0 justify-center">
            {running ? (
              <span className="flex size-5 items-center justify-center rounded-[6px] bg-accent/15 text-accent">
                <Symbol name={MACRO_ICON} className="size-3" />
              </span>
            ) : (
              <MacroGlyph status={run.status} className={GLYPH} />
            )}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate text-[13px] font-semibold text-ink" title={run.name}>
              {run.name}
            </span>
            <span className={cn("truncate text-[12px] tabular-nums", running ? "shrink-0" : "min-w-0", tone)}>
              {running ? (
                <>
                  <span aria-live="polite">
                    <span className="@max-xs:hidden">Step </span>
                    {Math.min(at + 1, total)} of {total}
                  </span>
                  {" · "}
                  <Elapsed since={run.started_at} />
                </>
              ) : (
                <span aria-live="polite">{after || (!full && broke ? `${RUN_WORD[run.status]} at step ${at + 1} of ${total}` : runHeadline(run))}</span>
              )}
            </span>
          </span>
          <span className="-mr-1.5 flex shrink-0 items-center gap-0.5">
            {running ? (
              <Quiet label={`Stop ${run.name}`} disabled={busy} onClick={stop} className="rounded-full! bg-ink/[0.07] pr-2.5! pl-2! text-[11.5px]! text-ink/80 hover:bg-err/15! hover:text-err! @max-xs:px-1.5!">
                <Symbol name="stop.fill" className="size-3 shrink-0" />
                <span className="@max-xs:hidden">Stop</span>
              </Quiet>
            ) : null}
            {unstarted ? null : (
              <IconButton tone="flat" label={toggleLabel} title="" aria-expanded={full} onClick={() => setToggled(!full)} {...tip(toggleLabel, { side: "top" })}>
                <Symbol name="team.expand" className={cn(GLYPH, "transition-transform duration-150 motion-reduce:transition-none", full && "rotate-180")} />
              </IconButton>
            )}
          </span>
        </div>
        {full || unstarted || broke || (!running && run.status !== "done" && !step) ? null : <Focus run={run} />}
        {unstarted ? null : (
          <div className="mt-2 pl-[3px]">
            <MacroTrack steps={run.steps} status={run.status} label={run.name} />
          </div>
        )}
        {!full && broke ? (
          <ol className="m-0 mt-2 list-none p-0 pl-[3px]">
            <RunStep step={step} last over review="" />
          </ol>
        ) : null}
      </div>
      {full && !unstarted ? (
        <div className="border-t border-ink/[0.07] pt-2">
          <Params run={run} className="px-3 pb-2" />
          <StepList run={run} />
        </div>
      ) : null}
      {halted ? (
        <div className={cn("grid gap-2 px-3 pb-3 text-[12.5px]", full && "border-t border-ink/[0.07] pt-2.5")}>
          <p className="m-0 [overflow-wrap:anywhere]">
            {!stepFailed && run.error ? <span className="text-ink">{run.error} </span> : null}
            <span className="text-muted">{full ? alreadyDone(run) : doneSoFar(run)}</span>
            {after ? <span className="text-muted"> {after}.</span> : null}
          </p>
          {resumable ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Pill solid={asking} icon="arrow.clockwise" disabled={busy} onClick={() => void act(() => retryMacro(run))}>
                {run.status === "stopped" ? "Resume" : "Retry step"}
              </Pill>
              {captain ? (
                <Pill icon="wrench" disabled={busy} onClick={() => void act(() => handMacroToBuilder(run, captain))}>
                  Hand to a builder
                </Pill>
              ) : null}
              {asking ? (
                <Pill disabled={busy} onClick={stop}>
                  Stop
                </Pill>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <FeedError text={error} className="px-3 pb-2.5" />
    </Panel>
  );
}
