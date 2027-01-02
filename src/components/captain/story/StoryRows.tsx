import { memo, useContext, type ReactNode } from "react";
import { useLiveMember, useMemberApprovals } from "../../../hooks/useCaptainStories";
import { useMemberRuns } from "../../../hooks/useCaptainMember";
import { useChildCard, useChildToggle } from "../../../hooks/useChildCaptain";
import { useMacroSelect } from "../../../hooks/useMacros";
import { teammateRole } from "../../../lib/captain";
import { runFocus, runHeadline, runProgress } from "../../../lib/captain-macros";
import { memberActivity, plainPreview, reportLead, RESUME_TEXT, RETRY_TEXT } from "../../../lib/captain-member";
import { STEP_NOTE } from "../../../lib/captain-progress";
import type { StoryChild, StoryMacro, StoryMember } from "../../../lib/captain-story";
import { isActive, shortSpan, type EntryState, type StoryRow } from "../../../lib/captain-story-view";
import { briefFor, briefOf, count, headline, totals, type RunBrief } from "../../../lib/captain-summary";
import { answerCaptainApproval } from "../../../lib/captain-store";
import { summaryFor } from "../../../lib/captain-timeline";
import { TURN_FAILURE_PREFIX } from "../../../lib/chat-types";
import { cn } from "../../../lib/cn";
import { RiseSwap } from "../../RiseSwap";
import { RunningElapsed } from "../../RunningElapsed";
import { Symbol } from "../../Symbol";
import { LineChangeCounts } from "../../ToolBody";
import { ChildFace, ChildGlyph, childLabel } from "../ChildBits";
import { FeedError, useFeedAction } from "../FeedBits";
import { MACRO_ICON, MacroBar } from "../MacroBits";
import { PlanBar } from "../PlanCard";
import { useBriefs } from "../../../hooks/useTeamSummary";
import { Glyph, Pill, RoleMark, stagger, STATE_WORD, StoryShellCtx, toneClass, useStory } from "./StoryBits";

type Props<T> = { entry: T & { state: EntryState }; index: number };

const WRAP = {
  narrow: ["@max-[22rem]/story:flex-wrap", "@max-[22rem]/story:hidden", "@max-[22rem]/story:w-full"],
  tight: ["@max-[16.25rem]/story:flex-wrap", "@max-[16.25rem]/story:hidden", "@max-[16.25rem]/story:w-full"],
};

/** One line of an unfolded story. */
function Row({ index, glyph, title, mark, right, wrap, action, sub, children, onOpen, label, tone }: { index: number; glyph: ReactNode; title: string; mark?: ReactNode; right?: ReactNode; /** In narrow panes `right` moves under the name. */ wrap?: "narrow" | "tight"; action?: ReactNode; sub?: ReactNode; children?: ReactNode; onOpen?: () => void; label?: string; tone?: "warn" }) {
  const name = <span className="truncate text-[12.5px] leading-[18px] font-medium text-ink">{title}</span>;
  return (
    <div className="story-row flex items-start gap-2" style={stagger(index)} data-tone={tone}>
      {glyph}
      <div className="min-w-0 flex-1">
        <div className={cn("flex min-h-[18px] items-center gap-x-1.5", wrap && WRAP[wrap][0])}>
          {onOpen ? (
            <button type="button" data-nav="" title={label ?? title} onClick={onOpen} className="story-hit flex min-w-0 cursor-pointer items-center gap-1.5 text-left">
              {name}
              {mark}
            </button>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5" title={label ?? title}>
              {name}
              {mark}
            </span>
          )}
          <span className={cn("flex-1", wrap && WRAP[wrap][1])} />
          {right ? <span className={cn("flex shrink-0 items-center gap-1.5 text-[11.5px] whitespace-nowrap text-muted tabular-nums", wrap && WRAP[wrap][2])}>{right}</span> : null}
          {action}
        </div>
        {sub ? <div className="truncate text-[12px] leading-[17px] text-muted">{sub}</div> : null}
        {children}
      </div>
    </div>
  );
}

const shimmer = (label: string) => <span className="channel-working">{label}</span>;

export function Result({ brief, role }: { brief: RunBrief | null; role: string }) {
  if (!brief) return null;
  const sum = totals([brief]);
  const fact = headline(sum, role);
  const diff = sum.additions || sum.deletions ? <LineChangeCounts additions={sum.additions} deletions={sum.deletions} /> : null;
  if (fact && diff)
    return (
      <>
        <span className="hidden @[26rem]/story:flex">{diff}</span>
        <span className={toneClass(fact.tone)}>{fact.text}</span>
      </>
    );
  if (fact) return <span className={toneClass(fact.tone)}>{fact.text}</span>;
  if (diff) return diff;
  return brief.read ? <span>{count(brief.read, "file")} read</span> : null;
}

function reportText(text: string): string {
  const body = (text.startsWith(TURN_FAILURE_PREFIX) ? text.slice(TURN_FAILURE_PREFIX.length) : text).replace(/^failed:\s*/i, "").trim();
  return /^(stopped|done|failed)\.?$/i.test(body) ? "" : plainPreview(reportLead(body).lead, 200);
}

export const MemberRow = memo(function MemberRow({ entry, step, index, verbose }: Props<StoryMember> & { step: string; verbose: boolean }) {
  const act = useStory();
  const asking = useContext(StoryShellCtx);
  const known = useBriefs((briefs) => briefs.get(entry.id));
  const { busy, error, run: perform } = useFeedAction();
  const { run, state } = entry;
  const on = isActive(state);
  const live = useLiveMember(on ? entry.id : "");
  const approvals = useMemberApprovals(state === "waiting" ? entry.id : "");
  const signal = `${run.key}|${run.started}|${run.report ? 1 : 0}|${run.notes.length}|${run.decisions.length}`;
  // Shares the read the chat's card already makes.
  const data = useMemberRuns({ captainId: act.chatId, home: act.home, id: entry.id, remote: act.remote, working: Boolean(live) && state !== "queued", enabled: false, signal });
  const full = data ? summaryFor(run, data.runs) : null;
  const brief = (known && briefFor(run, known.runs)) || (full && !on ? briefOf(full) : null);
  const role = teammateRole(entry.role || live?.role || known?.role || data?.instructions || "").id;
  const mark = <RoleMark role={role} name={entry.name} />;
  const open = entry.id ? () => act.openMember(entry.id) : undefined;
  const label = `Open ${entry.name}${step && step !== entry.name ? ` · ${step}` : ""}`;
  const base = { index, glyph: <Glyph of={state} />, title: entry.name, mark, onOpen: open, label };

  if (state === "waiting") {
    const waits = approvals.map((a) => ({ key: a.id, what: a.action, answer: (allow: boolean) => answerCaptainApproval(a, allow) }));
    const shell = asking;
    if (!waits.length && shell?.chatId === entry.id) waits.push({ key: "shell", what: shell.command, answer: async (allow) => act.answerShell(allow, shell.chatId) });
    return (
      <Row {...base} tone="warn" wrap="tight" right={<span className="font-medium text-warn">Needs approval</span>} sub={waits.length ? undefined : run.asking}>
        {waits.map((w) => (
          <div key={w.key} className="story-above mt-1.5 flex flex-wrap items-center justify-end gap-1.5">
            <code title={w.what} className="max-h-24 min-w-0 flex-1 basis-36 overflow-auto rounded-[6px] bg-(--bubble-well) px-2 py-1 font-mono text-[11.5px] leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap text-ink/80">
              {w.what}
            </code>
            <span className="flex flex-wrap justify-end gap-1">
              <Pill solid disabled={busy} onClick={() => void perform(() => w.answer(true))}>Approve</Pill>
              <Pill disabled={busy} onClick={() => void perform(() => w.answer(false))}>Skip</Pill>
            </span>
          </div>
        ))}
        <FeedError text={error} className="mt-1" />
      </Row>
    );
  }

  if (on) {
    const doing = state === "queued" ? "Waiting for a free slot" : !live && !run.started ? "Starting" : memberActivity(live?.status ?? "", full);
    const plan = full?.plan;
    const current = plan?.steps.find((s) => s.status === "active");
    return (
      <Row
        {...base}
        right={state === "queued" ? "Queued" : live ? <RunningElapsed startedAt={live.started_at} className="@max-[16.25rem]/story:hidden" /> : null}
        sub={
          <span className="grid grid-cols-[minmax(0,1fr)] overflow-hidden">
            <RiseSwap value={doing} className="col-start-1 row-start-1 truncate" render={state === "working" ? shimmer : undefined} />
          </span>
        }
      >
        {plan && state === "working" ? (
          <div className="mt-1 flex items-center gap-1.5 text-[11.5px] leading-4 text-muted">
            <PlanBar plan={plan} mini />
            <span className="shrink-0 tabular-nums">{plan.done}/{plan.steps.length}</span>
            <span className="truncate">{current?.text ?? plan.title}</span>
          </div>
        ) : null}
      </Row>
    );
  }

  // A report the member saved counts when its post never arrived.
  const saved = !run.report && !run.later ? brief?.report : null;
  const shown: EntryState = saved ? saved.outcome : state;
  const said = reportText(run.report?.text ?? saved?.text ?? (entry.outside?.preview ?? ""));
  const span = run.startedAt && run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : 0;
  const glyph = <Glyph of={shown} />;

  if (shown === "failed" || shown === "stopped" || shown === "lost") {
    const retry = act.messageMember && entry.id && !run.later && !entry.outside;
    const failed = shown === "failed";
    return (
      <Row
        {...base}
        glyph={glyph}
        action={retry ? <Pill small icon={failed ? "team.retry" : "team.resume"} title={failed ? "Retry" : "Resume"} className="story-pill-icon -my-0.5" disabled={busy} onClick={() => void perform(() => act.messageMember!(entry.id, failed ? RETRY_TEXT : RESUME_TEXT))}><span>{failed ? "Retry" : "Resume"}</span></Pill> : null}
        sub={
          <>
            <span className={failed ? "text-err" : ""}>{STATE_WORD[shown]}</span>
            {said || step ? ` · ${said || step}` : ""}
          </>
        }
      >
        <FeedError text={error} className="mt-1" />
      </Row>
    );
  }

  const result = brief && (brief.files || brief.checks.length || brief.findings || brief.read) ? <Result brief={brief} role={role} /> : null;
  return (
    <Row
      {...base}
      glyph={glyph}
      wrap={result ? "narrow" : undefined}
      right={result ?? (span >= 1000 ? shortSpan(span) : shown === "idle" ? "Waiting" : null)}
      sub={verbose || run.resumed ? said || step || plainPreview(run.task, 160) : undefined}
    />
  );
});

export const ChildRow = memo(function ChildRow({ entry, index }: Props<StoryChild>) {
  const act = useStory();
  const { card, members } = useChildCard(entry);
  const toggle = useChildToggle(card.record);
  const open = card.record?.home ? () => act.openCaptain(card.id) : undefined;
  const waiting = card.status === "needs you";
  const status = card.status === "working" && members ? `${members} working` : childLabel(card.status);
  return (
    <Row
      index={index}
      tone={waiting ? "warn" : undefined}
      glyph={<span className="flex h-[18px] w-4 shrink-0 items-center justify-center"><ChildFace face={card.record} name={card.name} moving={card.status === "working"} className="size-4" /></span>}
      title={card.name}
      onOpen={open}
      wrap="tight"
      label={open ? `Open child captain ${card.name}` : card.name}
      right={
        <>
          <span className="hidden @[24rem]/story:inline">Child captain ·</span>
          <span className={waiting ? "font-medium text-warn" : card.status === "working" ? "channel-working" : ""}>{status}</span>
          {card.status !== "working" && !waiting ? <ChildGlyph status={card.status} className="size-[13px]" /> : null}
          {open ? <Symbol name="chevron.right" className="size-2.5" /> : null}
        </>
      }
      sub={plainPreview(card.summary || entry.task, 180) || "Child captain"}
    >
      {card.status === "closed" && toggle.allowed ? (
        <Pill small icon="arrow.clockwise" className="mt-1.5" disabled={toggle.busy} onClick={() => void toggle.reopen()}>Reopen</Pill>
      ) : null}
      <FeedError text={toggle.error} className="mt-1" />
    </Row>
  );
});

export const MacroRow = memo(function MacroRow({ entry, index }: Props<StoryMacro>) {
  const act = useStory();
  const run = useMacroSelect(act.scope, (board) => board.runs.find((r) => r.id === entry.id));
  const on = isActive(entry.state);
  const progress = run ? runProgress(run) : null;
  return (
    <Row
      index={index}
      tone={entry.state === "waiting" ? "warn" : undefined}
      glyph={<Glyph of={entry.state} />}
      title={run?.name || entry.name}
      mark={<Symbol name={MACRO_ICON} className="size-3 shrink-0 text-muted" />}
      wrap="tight"
      onOpen={act.jump && entry.card ? () => act.jump!(entry.card) : undefined}
      label={`Show macro ${entry.name} in chat`}
      right={run && progress ? (on ? <><MacroBar steps={run.steps} label={run.name} mini />{progress.done}/{progress.total}</> : runHeadline(run)) : "Macro"}
      sub={run && on ? (entry.state === "waiting" ? <span className="text-warn">{runHeadline(run)}</span> : <span className="channel-working">{runFocus(run).title}</span>) : undefined}
    />
  );
});

export function StepRow({ row, index }: { row: Extract<StoryRow, { kind: "step" }>; index: number }) {
  const act = useStory();
  const quiet = row.state === "todo" || row.state === "done" || row.state === "skipped";
  return (
    <div className="story-row flex items-start gap-2" style={stagger(index)}>
      <Glyph state={row.state} />
      <div className="min-w-0 flex-1 text-[12.5px] leading-[18px]">
        <div className="flex items-baseline gap-2">
          <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", quiet ? "text-ink/70" : "font-medium text-ink", row.state === "skipped" && "line-through")}>{row.text}</span>
          {row.member ? (
            row.id ? (
              <button type="button" data-nav="" onClick={() => act.openMember(row.id)} className="story-hit max-w-[40%] shrink-0 cursor-pointer truncate text-[11.5px] text-muted">{row.member}</button>
            ) : (
              <span className="max-w-[40%] shrink-0 truncate text-[11.5px] text-muted">{row.member}</span>
            )
          ) : null}
        </div>
        {!quiet && STEP_NOTE[row.state] && row.state !== "paused" ? <div className="text-[12px] text-muted">{STEP_NOTE[row.state]}</div> : null}
      </div>
    </div>
  );
}
