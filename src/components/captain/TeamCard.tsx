import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMemberRuns } from "../../hooks/useCaptainMember";
import type { CaptainApproval, LiveCaptainMember } from "../../lib/captain-settings";
import { shareRows } from "../../lib/captain-share";
import { teammateRole } from "../../lib/captain";
import { briefMarkdown, formatSpan, memberActivity, memberWork, plainPreview, QUEUED_STATUS, reportLead, RESUME_TEXT, RETRY_TEXT, type MemberNote, type MemberReport, type RunSummary } from "../../lib/captain-member";
import { answerCaptainApproval, stopCaptain } from "../../lib/captain-store";
import { summaryFor, type MemberRun } from "../../lib/captain-timeline";
import { TURN_FAILURE_PREFIX } from "../../lib/chat-types";
import { cn } from "../../lib/cn";
import { shotInfoFor } from "../../lib/page-shot";
import { tip } from "../../lib/tooltip";
import { ChatMarkdown } from "../ChatMarkdown";
import { PromptImages } from "../PromptImages";
import { RiseSwap } from "../RiseSwap";
import { RunningElapsed } from "../RunningElapsed";
import { Symbol } from "../Symbol";
import { LineChangeCounts } from "../ToolBody";
import { Spinner } from "../ui/spinner";
import { controlTransition, focusRing } from "../ui/styles";
import { Chevron, FeedError, Panel, Pill, useFeed, useFeedAction, useFeedLive, useLatch, type FeedLive } from "./FeedBits";
import { ChangedFile, StepList } from "./MemberActivity";
import { MemberIcon, MemberMark } from "./MemberBits";
import { PlanBar, PlanSteps } from "./PlanCard";
import { DataCard } from "./ResultCards";

const TEXT = "member-text text-[12.5px] leading-[1.5] text-ink/85";
/** Ends where the captain's bubbles end, until the feed gets narrow. */
const WIDTH = "@container/card max-w-[min(36rem,max(calc(100%-7.5rem),min(100%,26rem)))]";
const DRAWER = "channel-enter overflow-auto rounded-[8px]";
/** A member just assigned may not be listed as live yet. */
const GRACE_MS = 20_000;

type State = "queued" | "working" | "waiting" | "done" | "stopped" | "failed" | "lost";
type Wait = { key: string; what: string; answer: (allow: boolean) => Promise<void> };

type Shell = NonNullable<FeedLive["shell"]>;

/** The part of the live feed one run reads. */
type RunNow = { key: string; live: LiveCaptainMember | undefined; approvals: CaptainApproval[]; shell: Shell | null; busy: boolean; signal: string };

const NO_APPROVALS: CaptainApproval[] = [];

function runNow(run: MemberRun, feed: FeedLive): RunNow {
  const signal = feed.signals.get(run.id) ?? "";
  const open = Boolean(run.id) && !run.report && !run.later;
  const live = open ? feed.live.find((row) => row.id === run.id) : undefined;
  const approvals = open ? feed.approvals.filter((row) => row.member_id === run.id) : NO_APPROVALS;
  const shell = open && !approvals.length && feed.shell && shellFor(run, feed.shell) ? feed.shell : null;
  // Only a run that hasn't started depends on whether the captain is mid-turn.
  const busy = feed.busy && !run.report && !run.later && !live && (!run.id || !run.started);
  return { key: run.key, live, approvals: approvals.length ? approvals : NO_APPROVALS, shell, busy, signal };
}

function waitsFor(now: RunNow, answerShell: (approved: boolean, chatId: string) => void): Wait[] {
  const rows: Wait[] = now.approvals.map((row) => ({ key: row.id, what: row.action, answer: (allow) => answerCaptainApproval(row, allow) }));
  const shell = now.shell;
  if (!rows.length && shell) rows.push({ key: "shell", what: shell.command, answer: async (allow) => answerShell(allow, shell.chatId) });
  return rows;
}

export function shellFor(run: MemberRun, shell: { chatId: string; command: string }): boolean {
  if (!run.id || run.report || run.later) return false;
  return run.id === shell.chatId || Boolean(run.asking && shell.command && run.asking.includes(shell.command));
}

function stateOf(run: MemberRun, now: RunNow, report: MemberReport | null, mountedAt: number): State {
  if (now.approvals.length || now.shell) return "waiting";
  const live = now.live;
  if (live) return live.status === QUEUED_STATUS ? "queued" : "working";
  if (report) return report.outcome;
  if (run.later) return "lost";
  if (!run.id) return now.busy ? "working" : "lost";
  const since = Date.parse(run.startedAt) || mountedAt;
  return Date.now() - since < GRACE_MS || (!run.started && now.busy) ? "working" : "lost";
}

const runKey = (now: RunNow) => now.key;

const active = (state: State) => state === "queued" || state === "working" || state === "waiting";

export function TeamCard({ runs }: { runs: MemberRun[] }) {
  const feed = useFeedLive();
  const [mountedAt] = useState(() => Date.now());
  const [, expire] = useState(false);
  const held = useRef<RunNow[]>(undefined);
  const now = useMemo(() => (held.current = shareRows(held.current, runs.map((run) => runNow(run, feed)), runKey)), [runs, feed]);
  const unsettled = runs.some((run, i) => !run.report && !now[i].live);
  useEffect(() => {
    if (!unsettled) return;
    const id = window.setTimeout(() => expire(true), GRACE_MS + 500);
    return () => window.clearTimeout(id);
  }, [unsettled]);
  if (runs.length === 1) {
    const state = stateOf(runs[0], now[0], runs[0].report, mountedAt);
    return (
      <Panel compact className={WIDTH} tone={state === "waiting" ? "warn" : undefined}>
        <Run run={runs[0]} now={now[0]} grouped={false} mountedAt={mountedAt} shown={state} />
      </Panel>
    );
  }
  const states = runs.map((run, i) => stateOf(run, now[i], run.report, mountedAt));
  const finished = states.filter((state) => !active(state)).length;
  const working = states.filter((state) => state === "working").length;
  const queued = states.filter((state) => state === "queued").length;
  const waiting = states.filter((state) => state === "waiting").length;
  const facts = [working ? `${working} working` : "", queued ? `${queued} queued` : "", waiting ? `${waiting} waiting on you` : ""].filter(Boolean).join(" · ");
  return (
    <Panel compact className={WIDTH} tone={waiting ? "warn" : undefined}>
      <div className="flex min-h-8 items-center gap-2 border-b border-ink/[0.07] px-3 text-[11.5px] text-muted">
        <span className="flex w-5 shrink-0 justify-center">
          <Symbol name="team.members" className="size-[15px]" />
        </span>
        <span className="font-medium text-ink/85">{runs.length} members</span>
        <span className="min-w-0 flex-1 truncate">{facts}</span>
        <span className="flex w-12 gap-0.5" aria-hidden>
          {states.map((state, i) => (
            <span key={i} className={cn("h-[3px] flex-1 rounded-full", state === "done" ? "bg-ok" : state === "failed" ? "bg-err" : state === "waiting" ? "bg-warn" : state === "working" ? "bg-accent" : active(state) ? "bg-ink/10" : "bg-ink/30")} />
          ))}
        </span>
        <span className="shrink-0 tabular-nums">
          {finished}/{runs.length} done
        </span>
      </div>
      <div className="divide-y divide-ink/[0.07]">
        {runs.map((run, i) => (
          <Run key={run.key} run={run} now={now[i]} grouped mountedAt={mountedAt} shown={states[i]} />
        ))}
      </div>
    </Panel>
  );
}

/** True once the element has come near the screen. */
function useNear<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const watch = new IntersectionObserver((seen) => seen.some((row) => row.isIntersecting) && setNear(true), { rootMargin: "600px 0px" });
    watch.observe(el);
    return () => watch.disconnect();
  }, [near]);
  return [ref, near] as const;
}

const workingLabel = (label: string) => <span className="channel-working">{label}</span>;

const OUTCOME: Record<string, { label: string; icon: string; tone: string }> = {
  done: { label: "Done", icon: "team.done", tone: "text-ok" },
  failed: { label: "Failed", icon: "team.failed", tone: "text-err" },
  stopped: { label: "Stopped", icon: "team.stopped", tone: "text-muted" },
  lost: { label: "Interrupted", icon: "team.paused", tone: "text-muted" },
};

/** Size shared by every icon on the right of a row. */
const GLYPH = "size-[15px]";

type Drawer = "" | "task" | "steps" | "files" | "plan" | `check:${string}`;

/** `shown` is the card's reading of this run, so the run renders again when its grace period ends. */
const Run = memo(function Run({ run, now, grouped, mountedAt }: { run: MemberRun; now: RunNow; grouped: boolean; mountedAt: number; shown: State }) {
  const feed = useFeed();
  const [ref, near] = useNear<HTMLDivElement>();
  const live = now.live;
  const waits = waitsFor(now, feed.answerShell);
  const data = useMemberRuns({
    captainId: feed.chatId,
    home: feed.home,
    id: run.id,
    remote: feed.remote,
    working: Boolean(live) && live?.status !== QUEUED_STATUS,
    enabled: near,
    signal: now.signal,
  });
  const summary = data ? summaryFor(run, data.runs) : null;
  // A report saved by the member counts when its post never arrived.
  const report = run.report ?? (!live && !waits.length && summary?.report && !run.later ? summary.report : null);
  const state = stateOf(run, now, report, mountedAt);
  const on = active(state);
  const role = teammateRole(run.role || live?.role || data?.instructions || run.name);
  const task = run.task || summary?.task || "";
  const byUser = run.resumed && !run.task && summary?.from === "";
  const [drawer, setDrawer] = useState<Drawer>("");
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  const [writing, setWriting] = useState(false);
  const [pending, setPending] = useState<string[]>([]);
  const { busy, error, run: act } = useFeedAction();
  const toggle = (next: Drawer) => setDrawer(drawer === next ? "" : next);

  // Review findings wait for the user's pick, so a group opens to show them.
  const choosing = role.id === "reviewer" && run.after?.state === "open" && Boolean(summary?.cards.some(({ card }) => card.kind === "findings"));
  const body = !grouped || (unfolded ?? (state === "waiting" || choosing || (run.fresh && feed.reportsStand)));
  const span = run.startedAt && run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : -1;
  const activity = state === "queued" ? "Waiting for a free slot" : !live && !run.started ? "Starting" : memberActivity(live?.status ?? "", summary);
  const full = report ? (report.text.startsWith(TURN_FAILURE_PREFIX) ? report.text.slice(TURN_FAILURE_PREFIX.length) : report.text) : "";
  const bare = /^(stopped|done|failed)\.?$/i.test(full);
  const { lead, more } = useMemo(() => reportLead(full), [full]);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const showAll = expanded ?? (grouped ? Boolean(unfolded) || (run.fresh && feed.reportsStand) : run.fresh && feed.reportsStand);

  const notes: MemberNote[] = summary?.notes.length ? summary.notes : run.notes.map((text) => ({ text, from: feed.captain }));
  const unsent = on ? pending.filter((text) => !notes.some((note) => !note.from && note.text === text)) : [];
  const canWrite = Boolean(feed.messageMember && run.id && !run.later);
  const canReply = Boolean(feed.reply && full && !bare);
  const write = async (text: string) => {
    const ok = await act(() => feed.messageMember!(run.id, text));
    if (ok) {
      setWriting(false);
      if (on) {
        setPending((now) => [...now, text]);
        setUnfolded(true);
      }
    }
    return ok;
  };
  const outcome = OUTCOME[state];
  const plan = summary?.plan ?? null;
  const current = plan?.steps.find((step) => step.status === "active");

  const reporting = !(on || !report || bare);
  const tag = byUser ? "Continued by you" : run.resumed ? "Continued" : role.id && role.label !== run.name ? role.label : "";
  // A lone card keeps its status beside the title when there is room. Rows in a group put it underneath.
  const beside = !grouped && on && !run.resumed;
  const status =
    state === "working" || state === "queued" ? (
      <span className={cn("grid grid-cols-[minmax(0,1fr)] overflow-hidden text-[12px] leading-[17px] text-muted", beside && "min-w-0 @md/card:flex-1")} aria-live="polite">
        <RiseSwap value={activity} title={activity} className="col-start-1 row-start-1 truncate" render={state === "working" ? workingLabel : undefined} />
      </span>
    ) : state === "waiting" ? (
      <span className={cn("block truncate text-[12px] leading-[17px] font-medium text-warn", beside && "shrink-0")}>Needs your approval</span>
    ) : !body ? (
      <span className="block truncate text-[12px] leading-[17px] text-muted">{bare || !full ? (outcome?.label ?? "") : plainPreview(lead, 200)}</span>
    ) : null;

  const title = (
    <>
      <MemberMark small member={{ role: role.id, roleLabel: role.id ? role.label : run.name }} />
      <span className="min-w-0 flex-1">
        <span className={cn("flex min-w-0", beside ? "flex-col @md/card:flex-row @md/card:items-center @md/card:gap-2" : "items-baseline gap-2")}>
          <span className={cn("truncate text-[12.5px] leading-5 font-medium text-ink", beside && "@md/card:max-w-[60%]")}>{run.name}</span>
          {tag && !beside ? <span className="shrink-0 text-[11.5px] text-muted">{tag}</span> : null}
          {beside ? status : null}
        </span>
        {beside ? null : status}
      </span>
    </>
  );
  const head = cn("flex min-w-0 flex-1 items-center gap-2 rounded-[6px] text-left", focusRing);

  return (
    <div ref={ref} role="group" aria-label={run.name} className={cn("group/run px-3", grouped ? "py-1.5" : "py-2")}>
      <div className="flex min-h-6 items-center gap-2">
        {grouped ? (
          <button type="button" aria-expanded={body} onClick={() => setUnfolded(!body)} className={cn(head, "cursor-pointer")}>
            {title}
          </button>
        ) : run.id ? (
          <button type="button" title={`Open ${run.name}`} onClick={() => feed.openMember(run.id)} className={cn(head, "cursor-pointer")}>
            {title}
          </button>
        ) : (
          <div className={head}>{title}</div>
        )}
        {!body && summary ? <Glance summary={summary} /> : null}
        {on ? (
          <>
            {live && state !== "queued" ? <RunningElapsed startedAt={live.started_at} className="shrink-0 text-[11.5px] text-muted tabular-nums" /> : null}
            {state === "working" ? <Spinner className={cn(GLYPH, "text-accent")} label="Working" /> : state === "queued" ? <Symbol name="team.queued" className={cn(GLYPH, "text-muted")} /> : null}
          </>
        ) : outcome ? (
          <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted tabular-nums" title={outcome.label}>
            {span >= 1000 ? <span className={grouped ? "@max-md:hidden" : ""}>{formatSpan(span)}</span> : null}
            {state !== "done" ? <span className={state === "failed" ? "text-err" : ""}>{outcome.label}</span> : <span className="sr-only">Done</span>}
            <Symbol name={outcome.icon} className={cn(GLYPH, outcome.tone)} />
          </span>
        ) : null}
        <span className="-my-0.5 -mr-1.5 -ml-1 flex shrink-0 items-center empty:hidden">
          {canWrite && on ? <MemberIcon icon="team.message" iconClass={GLYPH} label={`Message ${run.name}`} side="top" pressed={writing} onClick={() => setWriting(!writing)} /> : null}
          {live ? <StopControl name={run.name} onStop={() => act(() => stopCaptain(feed.chatId, run.id, feed.home))} /> : null}
          {grouped ? (
            <button type="button" tabIndex={-1} aria-hidden onClick={() => setUnfolded(!body)} className={cn("flex size-7 cursor-pointer items-center justify-center rounded-[6px] text-muted hover:bg-wash hover:text-ink", controlTransition)}>
              <Symbol name="team.expand" className={cn(GLYPH, "transition-transform duration-150 motion-reduce:transition-none", body && "rotate-180")} />
            </button>
          ) : run.id ? (
            <MemberIcon icon="team.details" iconClass={GLYPH} label="Open details" side="top" onClick={() => feed.openMember(run.id)} />
          ) : null}
        </span>
      </div>

      {waits.map((wait) => (
        <Approval key={wait.key} wait={wait} />
      ))}

      {!body && plan && on ? (
        <div className="mt-0.5 mb-0.5 flex items-center gap-2 pl-7 text-[11px] text-muted" title={current?.text ?? plan.title}>
          <PlanBar plan={plan} mini />
          <span className="tabular-nums">
            {plan.done}/{plan.steps.length}
          </span>
          <span className="min-w-0 truncate">{current?.text}</span>
        </div>
      ) : null}

      {body ? (
        <div className={cn("mt-1 flex flex-col gap-1.5", grouped && "pb-0.5")}>
          {!reporting ? (
            task ? (
              drawer === "task" ? (
                <div>
                  <ChatMarkdown text={briefMarkdown(task)} className="member-text text-[12.5px] leading-[1.5] text-ink/75" />
                  <Chip expanded onClick={() => setDrawer("")} className="mt-0.5 -ml-1.5">
                    <Chevron open />
                    Show less
                  </Chip>
                </div>
              ) : (
                <button type="button" onClick={() => setDrawer("task")} className={cn("cursor-pointer rounded-[6px] text-left text-[12.5px] leading-[1.45] text-muted hover:text-ink/80", focusRing)}>
                  <span className="line-clamp-2 [overflow-wrap:anywhere]">{plainPreview(task, 320)}</span>
                </button>
              )
            ) : null
          ) : (
            <div>
              {byUser && task ? <NoteLine note={{ text: task, from: "" }} /> : null}
              {state === "failed" ? (
                <p className="m-0 whitespace-pre-wrap text-ink/85 [overflow-wrap:anywhere]">{showAll || !more ? full : plainPreview(lead, 300)}</p>
              ) : (
                <ChatMarkdown text={showAll ? full : lead} className={TEXT} />
              )}
            </div>
          )}

          {(on || showAll || !more) && (notes.length || unsent.length) ? (
            <div className="flex flex-col gap-1">
              {notes.map((note, i) => (
                <NoteLine key={i} note={note} />
              ))}
              {unsent.map((note, i) => (
                <NoteLine key={`p${i}`} note={{ text: note, from: "" }} pending />
              ))}
            </div>
          ) : null}

          {plan && on ? (
            <div className="rounded-[8px] bg-ink/[0.04] px-2">
              <button type="button" aria-expanded={drawer === "plan"} onClick={() => toggle("plan")} className={cn("flex h-7 w-full cursor-pointer items-center gap-2 rounded-[4px] text-left text-[12px]", focusRing)}>
                <Symbol name="checklist" className="size-3.5 shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-ink/85">{drawer === "plan" || !current ? plan.title : current.text}</span>
                <PlanBar plan={plan} mini />
                <span className="text-[11.5px] text-muted tabular-nums">
                  {plan.done}/{plan.steps.length}
                </span>
                <Chevron open={drawer === "plan"} className="text-muted" />
              </button>
              {drawer === "plan" ? (
                <div className="pb-1.5">
                  <PlanSteps plan={plan} moving compact />
                </div>
              ) : null}
            </div>
          ) : null}

          {summary?.cards.map(({ id, card }) => (
            <DataCard key={id} id={`${run.id}:${id}`} card={card} from={run.name} after={run.after} nested />
          ))}

          <Results
            summary={summary}
            run={run}
            drawer={drawer}
            toggle={toggle}
            working={on}
            task={report && !bare ? task : ""}
            lead={
              reporting && more ? (
                <Chip expanded={showAll} onClick={() => setExpanded(!showAll)}>
                  <Chevron open={showAll} className="mx-px" />
                  {showAll ? "Show less" : "Full report"}
                </Chip>
              ) : null
            }
          >
          {!on && (canWrite || canReply || (grouped && run.id)) && !writing ? (
            <span className="ml-auto flex min-w-0 items-center">
              {canWrite && state !== "done" ? (
                <Chip icon={state === "failed" ? "team.retry" : "team.resume"} tone="strong" disabled={busy} onClick={() => void write(state === "failed" ? RETRY_TEXT : RESUME_TEXT)}>
                  {state === "failed" ? "Retry" : "Resume"}
                </Chip>
              ) : null}
              {canWrite ? <Action icon="team.message" label="Follow up" onClick={() => setWriting(true)} /> : null}
              {canReply ? <Action icon="team.reply" label={canWrite ? `Ask ${feed.captain}` : "Reply"} onClick={() => feed.reply?.({ who: run.name, text: plainPreview(full, 240) })} /> : null}
              {grouped && run.id ? <Action icon="team.details" label="Details" bare onClick={() => feed.openMember(run.id)} /> : null}
            </span>
          ) : null}
          </Results>
        </div>
      ) : null}

      {writing ? <Composer name={run.name} working={on} busy={busy} onSend={write} onClose={() => setWriting(false)} /> : null}
      <FeedError text={error} className="mt-1.5" />
    </div>
  );
});

const Glance = memo(function Glance({ summary }: { summary: RunSummary }) {
  const check = summary.checks.find((row) => !row.ok) ?? summary.checks[summary.checks.length - 1];
  const findings = summary.cards.reduce((n, { card }) => n + (card.kind === "findings" ? card.findings.length : 0), 0);
  return (
    <span className="flex shrink-0 items-center gap-2 text-[11.5px] text-muted @max-md:hidden">
      {findings ? <span>{findings} {findings === 1 ? "finding" : "findings"}</span> : null}
      {summary.changed.length ? <LineChangeCounts additions={summary.additions} deletions={summary.deletions} /> : null}
      {check ? <span className={check.ok ? "text-ok" : "text-err"}>{check.label}</span> : null}
    </span>
  );
});

const CHIP = cn("inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium whitespace-nowrap tabular-nums disabled:cursor-default disabled:opacity-50", controlTransition, focusRing);

const CHIP_TONE = {
  plain: ["text-muted hover:bg-wash hover:text-ink", "bg-ink/[0.1] text-ink"],
  strong: ["text-ink/85 hover:bg-wash hover:text-ink", "bg-ink/[0.1] text-ink"],
  ok: ["text-ok hover:bg-ok/10", "bg-ok/15 text-ok"],
  err: ["text-err hover:bg-err/10", "bg-err/15 text-err"],
};

/** A quiet control under a card. `open` marks the drawer it shows. */
function Chip({ icon, children, open, expanded, onClick, tone = "plain", disabled, className }: { icon?: string; children: ReactNode; open?: boolean; expanded?: boolean; onClick: () => void; tone?: keyof typeof CHIP_TONE; disabled?: boolean; className?: string }) {
  return (
    <button type="button" aria-expanded={open ?? expanded} disabled={disabled} onClick={onClick} className={cn(CHIP, CHIP_TONE[tone][open ? 1 : 0], className)}>
      {icon ? <Symbol name={icon} className={icon.startsWith("team.") ? "size-[13px]" : "size-3"} /> : null}
      {children}
    </button>
  );
}

/** True when the row under a card has no room for every action's words. */
const Crowded = createContext(false);

/** An action that shows only its icon when the row is crowded. */
function Action({ icon, label, onClick, bare = false }: { icon: string; label: string; onClick: () => void; bare?: boolean }) {
  const crowded = useContext(Crowded);
  const iconOnly = bare || crowded;
  return (
    <button type="button" aria-label={label} onClick={onClick} {...tip(iconOnly ? label : undefined, { side: "top" })} className={cn(CHIP, CHIP_TONE.plain[0])}>
      <Symbol name={icon} className={iconOnly ? "size-3.5" : "size-[13px]"} />
      {iconOnly ? null : <span className="max-w-32 truncate">{label}</span>}
    </button>
  );
}

function Results({ summary, run, drawer, toggle, working, task, lead, children }: { summary: RunSummary | null; run: MemberRun; drawer: Drawer; toggle: (next: Drawer) => void; working: boolean; task: string; lead?: ReactNode; children?: ReactNode }) {
  const { openFile } = useFeed();
  const check = summary?.checks.find((row) => drawer === `check:${row.kind}`);
  const steps = useMemo(() => (drawer === "steps" && summary ? memberWork(summary.messages).steps.filter((step, i) => !(i === 0 && step.kind === "steer")) : []), [drawer, summary]);
  const files = summary?.changed.length ?? 0;
  const shots = useMemo(() => {
    const images = summary?.shots.slice(-3) ?? [];
    return { images, info: shotInfoFor(images, summary?.messages ?? []) };
  }, [summary]);
  const any = summary && (files || summary.checks.length || summary.toolCount || summary.shots.length);
  if (!any && !task && !lead && !children) return null;
  // Roughly how many controls share the row. A file count is about twice as wide.
  const load = (lead ? 1 : 0) + (files ? 2 : 0) + (summary?.checks.length ?? 0) * 1.5 + (summary?.toolCount ? 1 : 0) + (task ? 1 : 0);
  return (
    <div className="flex flex-col gap-1.5">
      {shots.images.length ? <PromptImages images={shots.images} info={shots.info} frame="page" /> : null}
      <div className="-mx-1.5 -mb-0.5 flex flex-wrap items-center gap-x-0.5 empty:hidden">
        {lead}
        {summary && files ? (
          <Chip icon="pencil" open={drawer === "files"} onClick={() => toggle("files")}>
            {files} {files === 1 ? "file" : "files"}
            <LineChangeCounts additions={summary.additions} deletions={summary.deletions} />
          </Chip>
        ) : null}
        {summary?.checks.map((row) => (
          <Chip key={row.kind} icon={row.ok ? "checkmark" : "xmark"} tone={row.ok ? "ok" : "err"} open={drawer === `check:${row.kind}`} onClick={() => toggle(`check:${row.kind}`)}>
            {row.label}
          </Chip>
        ))}
        {summary?.toolCount ? (
          <Chip icon="list.bullet" open={drawer === "steps"} onClick={() => toggle("steps")}>
            {summary.toolCount} {summary.toolCount === 1 ? "step" : "steps"}
          </Chip>
        ) : null}
        {task ? (
          <Chip open={drawer === "task"} onClick={() => toggle("task")}>
            Task
          </Chip>
        ) : null}
        <Crowded value={load > 4}>{children}</Crowded>
      </div>
      {drawer === "task" && task ? (
        <div className={cn(DRAWER, "max-h-72 bg-ink/[0.04] px-2.5 py-2")}>
          <ChatMarkdown text={briefMarkdown(task)} className="member-text text-[12px] leading-[1.55] text-ink/75" />
        </div>
      ) : null}
      {drawer === "files" && summary && files ? (
        <ul className={cn(DRAWER, "m-0 flex max-h-96 list-none flex-col bg-ink/[0.04] p-1")}>
          {summary.changed.map((file) => (
            <ChangedFile key={file.path} file={file} onOpen={openFile} />
          ))}
        </ul>
      ) : null}
      {check ? (
        <pre className={cn(DRAWER, "m-0 max-h-72 bg-(--bubble-well) px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink/80 [overflow-wrap:anywhere]")}>
          <span className="text-muted">$ {check.command}</span>
          {"\n\n"}
          {check.output || "(no output)"}
        </pre>
      ) : null}
      {drawer === "steps" && steps.length ? (
        <div className={cn(DRAWER, "max-h-96 bg-ink/[0.04] px-2.5 py-2")}>
          <StepList id={`${run.id}:card`} steps={steps} working={working} />
        </div>
      ) : null}
    </div>
  );
}

function NoteLine({ note, pending = false }: { note: MemberNote; pending?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" onClick={() => setOpen(!open)} className={cn("mb-0.5 flex w-full cursor-pointer items-start gap-2 rounded-[4px] border-l-2 pl-2 text-left text-[12px] leading-[17px]", note.from ? "border-ink/15" : "border-accent/60", focusRing)}>
      <span className={cn("min-w-0 text-muted [overflow-wrap:anywhere]", open ? "whitespace-pre-wrap" : "line-clamp-2")}>
        <span className="mr-1.5 font-medium text-ink/80">{note.from || "You"}</span>
        {open ? note.text : plainPreview(note.text, 240)}
        {pending ? <span className="ml-1.5 text-muted/70">· reads this next</span> : null}
      </span>
    </button>
  );
}

function Approval({ wait }: { wait: Wait }) {
  const { busy, error, run } = useFeedAction();
  return (
    <div className="my-1.5 rounded-[8px] bg-warn/[0.08] p-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <pre className="m-0 max-h-40 min-w-0 flex-1 basis-56 overflow-auto rounded-[6px] bg-(--bubble-well) px-2 py-1 font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap text-ink/85">{wait.what}</pre>
        <div className="ml-auto flex shrink-0 gap-1">
          <Pill solid disabled={busy} onClick={() => void run(() => wait.answer(true))}>Approve</Pill>
          <Pill disabled={busy} onClick={() => void run(() => wait.answer(false))}>Skip</Pill>
        </div>
      </div>
      <FeedError text={error} className="mt-1.5 px-1" />
    </div>
  );
}

/** The first click asks, the second stops. */
function StopControl({ name, onStop }: { name: string; onStop: () => Promise<boolean> }) {
  const [asking, setAsking] = useState(false);
  const [stopping, latch] = useLatch(15000);
  useEffect(() => {
    if (!asking) return;
    const id = window.setTimeout(() => setAsking(false), 4000);
    return () => window.clearTimeout(id);
  }, [asking]);
  if (stopping) return <span className="px-1.5 text-[12px] text-muted">Stopping…</span>;
  if (!asking) return <MemberIcon icon="team.stop" iconClass={GLYPH} label={`Stop ${name}`} side="top" onClick={() => setAsking(true)} className="hover:bg-err/15! hover:text-err!" />;
  return (
    <button
      type="button"
      autoFocus
      aria-label={`Confirm stopping ${name}`}
      onBlur={() => setAsking(false)}
      onKeyDown={(event) => event.key === "Escape" && setAsking(false)}
      onClick={() => {
        setAsking(false);
        latch();
        void onStop();
      }}
      className={cn("mx-1 h-[22px] cursor-pointer rounded-[6px] bg-err px-2 text-[11.5px] font-medium text-white", focusRing)}
    >
      Stop
    </button>
  );
}

function Composer({ name, working, busy, onSend, onClose }: { name: string; working: boolean; busy: boolean; onSend: (text: string) => Promise<boolean>; onClose: () => void }) {
  const [value, setValue] = useState("");
  const ready = Boolean(value.trim()) && !busy;
  const send = () => ready && void onSend(value.trim());
  return (
    <div className="channel-enter mt-1.5 flex items-end gap-1.5 rounded-[8px] bg-ink/[0.06] py-1 pr-1 pl-2.5 focus-within:ring-2 focus-within:ring-accent/30">
      <textarea
        autoFocus
        rows={Math.min(5, value.split("\n").length)}
        value={value}
        maxLength={8000}
        aria-label={`Message ${name}`}
        placeholder={working ? `Tell ${name} what to change…` : `Ask ${name} to continue…`}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            send();
          } else if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
        }}
        className="block min-w-0 flex-1 resize-none bg-transparent py-0.5 text-[12.5px] leading-5 text-ink outline-none placeholder:text-muted"
      />
      <button type="button" aria-label={`Send to ${name}`} disabled={!ready} onClick={send} className={cn("flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full disabled:cursor-default", ready ? "bg-ink text-canvas hover:opacity-85" : "text-muted/60", focusRing)}>
        <Symbol name="arrow.up" className="size-3" />
      </button>
    </div>
  );
}
