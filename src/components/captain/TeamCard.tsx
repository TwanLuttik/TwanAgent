import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMemberRuns } from "../../hooks/useCaptainMember";
import { teammateRole } from "../../lib/captain";
import { briefMarkdown, formatSpan, memberActivity, memberWork, plainPreview, QUEUED_STATUS, reportLead, RESUME_TEXT, RETRY_TEXT, type MemberNote, type MemberReport, type RunSummary } from "../../lib/captain-member";
import { answerCaptainApproval, stopCaptain } from "../../lib/captain-store";
import { summaryFor, type MemberRun } from "../../lib/captain-timeline";
import { TURN_FAILURE_PREFIX } from "../../lib/chat-types";
import { cn } from "../../lib/cn";
import { ChatMarkdown } from "../ChatMarkdown";
import { GridLoader } from "../GridLoader";
import { PromptImages } from "../PromptImages";
import { RiseSwap } from "../RiseSwap";
import { RunningElapsed } from "../RunningElapsed";
import { Symbol } from "../Symbol";
import { LineChangeCounts } from "../ToolBody";
import { controlTransition, focusRing } from "../ui/styles";
import { Chevron, FeedError, Panel, Pill, Quiet, useFeed, useFeedAction, useLatch, type FeedContext } from "./FeedBits";
import { ChangedFile, StepList } from "./MemberActivity";
import { MemberIcon, MemberMark } from "./MemberBits";
import { DataCard, PlanBar, PlanSteps } from "./ResultCards";

const TEXT = "member-text text-[13px] leading-[1.55] text-ink/85";
/** A member just assigned may not be listed as live yet. */
const GRACE_MS = 20_000;

type State = "queued" | "working" | "waiting" | "done" | "stopped" | "failed" | "lost";
type Wait = { key: string; what: string; answer: (allow: boolean) => Promise<void> };

function waitsFor(run: MemberRun, feed: FeedContext): Wait[] {
  if (!run.id || run.report || run.later) return [];
  const rows: Wait[] = feed.approvals.filter((row) => row.member_id === run.id).map((row) => ({ key: row.id, what: row.action, answer: (allow) => answerCaptainApproval(row, allow) }));
  const shell = feed.shell;
  if (!rows.length && shell && shellFor(run, shell)) rows.push({ key: "shell", what: shell.command, answer: async (allow) => feed.answerShell(allow, shell.chatId) });
  return rows;
}

export function shellFor(run: MemberRun, shell: { chatId: string; command: string }): boolean {
  if (!run.id || run.report || run.later) return false;
  return run.id === shell.chatId || Boolean(run.asking && shell.command && run.asking.includes(shell.command));
}

function liveFor(run: MemberRun, feed: FeedContext) {
  return run.id && !run.report && !run.later ? feed.live.find((row) => row.id === run.id) : undefined;
}

function stateOf(run: MemberRun, feed: FeedContext, report: MemberReport | null, mountedAt: number): State {
  if (waitsFor(run, feed).length) return "waiting";
  const live = liveFor(run, feed);
  if (live) return live.status === QUEUED_STATUS ? "queued" : "working";
  if (report) return report.outcome;
  if (run.later) return "lost";
  if (!run.id) return feed.busy ? "working" : "lost";
  const since = Date.parse(run.startedAt) || mountedAt;
  return Date.now() - since < GRACE_MS || (!run.started && feed.busy) ? "working" : "lost";
}

const active = (state: State) => state === "queued" || state === "working" || state === "waiting";

export function TeamCard({ runs }: { runs: MemberRun[] }) {
  const feed = useFeed();
  const [mountedAt] = useState(() => Date.now());
  const [, expire] = useState(false);
  const unsettled = runs.some((run) => !run.report && !liveFor(run, feed));
  useEffect(() => {
    if (!unsettled) return;
    const id = window.setTimeout(() => expire(true), GRACE_MS + 500);
    return () => window.clearTimeout(id);
  }, [unsettled]);
  if (runs.length === 1) {
    const state = stateOf(runs[0], feed, runs[0].report, mountedAt);
    return (
      <Panel tone={state === "waiting" ? "warn" : undefined}>
        <Run run={runs[0]} grouped={false} mountedAt={mountedAt} />
      </Panel>
    );
  }
  const states = runs.map((run) => stateOf(run, feed, run.report, mountedAt));
  const finished = states.filter((state) => !active(state)).length;
  const working = states.filter((state) => state === "working").length;
  const queued = states.filter((state) => state === "queued").length;
  const waiting = states.filter((state) => state === "waiting").length;
  const facts = [working ? `${working} working` : "", queued ? `${queued} queued` : "", waiting ? `${waiting} waiting on you` : ""].filter(Boolean).join(" · ");
  return (
    <Panel tone={waiting ? "warn" : undefined}>
      <div className="flex min-h-9 items-center gap-2 border-b border-ink/[0.07] px-3.5 py-1.5 text-[12px] text-muted">
        <Symbol name="person.2" className="size-3.5 shrink-0" />
        <span className="font-medium text-ink/85">{runs.length} members</span>
        <span className="min-w-0 flex-1 truncate">{facts}</span>
        <span className="flex w-16 gap-0.5" aria-hidden>
          {states.map((state, i) => (
            <span key={i} className={cn("h-1 flex-1 rounded-full", state === "done" ? "bg-ok" : state === "failed" ? "bg-err" : state === "waiting" ? "bg-warn" : state === "working" ? "bg-accent" : active(state) ? "bg-ink/10" : "bg-ink/30")} />
          ))}
        </span>
        <span className="shrink-0 tabular-nums">
          {finished}/{runs.length} done
        </span>
      </div>
      <div className="divide-y divide-ink/[0.07]">
        {runs.map((run) => (
          <Run key={run.key} run={run} grouped mountedAt={mountedAt} />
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
  done: { label: "Done", icon: "checkmark.circle.fill", tone: "text-ok" },
  failed: { label: "Failed", icon: "exclamationmark.triangle.fill", tone: "text-err" },
  stopped: { label: "Stopped", icon: "stop.fill", tone: "text-muted" },
  lost: { label: "Interrupted", icon: "pause", tone: "text-muted" },
};

type Drawer = "" | "task" | "steps" | "files" | "plan" | `check:${string}`;

function Run({ run, grouped, mountedAt }: { run: MemberRun; grouped: boolean; mountedAt: number }) {
  const feed = useFeed();
  const [ref, near] = useNear<HTMLDivElement>();
  const live = liveFor(run, feed);
  const waits = waitsFor(run, feed);
  const data = useMemberRuns({
    captainId: feed.chatId,
    home: feed.home,
    id: run.id,
    remote: feed.remote,
    working: Boolean(live) && live?.status !== QUEUED_STATUS,
    enabled: near,
    signal: feed.signals.get(run.id) ?? "",
  });
  const summary = data ? summaryFor(run, data.runs) : null;
  // A report saved by the member counts when its post never arrived.
  const report = run.report ?? (!live && !waits.length && summary?.report && !run.later ? summary.report : null);
  const state = stateOf(run, feed, report, mountedAt);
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

  const body = !grouped || (unfolded ?? (state === "waiting" || (run.fresh && feed.reportsStand)));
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

  const title = (
    <>
      <MemberMark member={{ role: role.id, roleLabel: role.id ? role.label : run.name }} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] leading-5 font-medium text-ink">{run.name}</span>
          <span className="shrink-0 text-[12px] text-muted">{byUser ? "Continued by you" : run.resumed ? "Continued" : role.id && role.label !== run.name ? role.label : ""}</span>
        </span>
        {state === "working" || state === "queued" ? (
          <span className="grid overflow-hidden text-[12px] leading-[18px] text-muted" aria-live="polite">
            <RiseSwap value={activity} title={activity} className="col-start-1 row-start-1 truncate" render={state === "working" ? workingLabel : undefined} />
          </span>
        ) : state === "waiting" ? (
          <span className="block truncate text-[12px] leading-[18px] font-medium text-warn">Needs your approval</span>
        ) : !body ? (
          <span className="block truncate text-[12px] leading-[18px] text-muted">{bare || !full ? (outcome?.label ?? "") : plainPreview(lead, 200)}</span>
        ) : null}
      </span>
    </>
  );
  const head = cn("flex min-w-0 flex-1 items-center gap-2.5 rounded-[8px] text-left", focusRing);

  return (
    <div ref={ref} role="group" aria-label={run.name} className="group/run px-3.5 py-2.5">
      <div className="flex min-h-8 items-center gap-2">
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
            {live && state !== "queued" ? <RunningElapsed startedAt={live.started_at} className="shrink-0 text-[12px] text-muted tabular-nums" /> : null}
            {state === "working" ? <GridLoader size={12} label="Working" /> : null}
          </>
        ) : outcome ? (
          <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted tabular-nums" title={outcome.label}>
            {span >= 1000 ? <span className={grouped ? "@max-md:hidden" : ""}>{formatSpan(span)}</span> : null}
            {state !== "done" ? <span className={state === "failed" ? "text-err" : ""}>{outcome.label}</span> : <span className="sr-only">Done</span>}
            <Symbol name={outcome.icon} className={cn("size-3.5", outcome.tone)} />
          </span>
        ) : null}
        <span className="-mr-1.5 flex shrink-0 items-center">
          {canWrite && on ? <MemberIcon icon="bubble.left" label={`Message ${run.name}`} side="top" pressed={writing} onClick={() => setWriting(!writing)} /> : null}
          {live ? <StopControl name={run.name} onStop={() => act(() => stopCaptain(feed.chatId, run.id, feed.home))} /> : null}
          {grouped ? (
            <button type="button" tabIndex={-1} aria-hidden onClick={() => setUnfolded(!body)} className="flex size-7 cursor-pointer items-center justify-center text-muted hover:text-ink">
              <Chevron open={body} />
            </button>
          ) : run.id ? (
            <MemberIcon icon="sidebar.right" label="Open details" side="top" onClick={() => feed.openMember(run.id)} />
          ) : null}
        </span>
      </div>

      {waits.map((wait) => (
        <Approval key={wait.key} wait={wait} />
      ))}

      {!body && plan && on ? (
        <div className="mt-2 flex items-center gap-2.5 pl-[34px] text-[11px] text-muted" title={current?.text ?? plan.title}>
          <div className="min-w-0 flex-1">
            <PlanBar plan={plan} />
          </div>
          <span className="max-w-[50%] truncate">{current?.text}</span>
          <span className="tabular-nums">
            {plan.done}/{plan.steps.length}
          </span>
        </div>
      ) : null}

      {body ? (
        <div className={cn("flex flex-col gap-2.5", grouped ? "mt-2" : "mt-2 pl-[34px] @max-md:pl-0")}>
          {on || !report || bare ? (
            task ? (
              drawer === "task" ? (
                <div>
                  <ChatMarkdown text={briefMarkdown(task)} className="member-text text-[13px] leading-[1.55] text-ink/75" />
                  <Quiet onClick={() => setDrawer("")} className="mt-1 -ml-1.5">Show less</Quiet>
                </div>
              ) : (
                <button type="button" onClick={() => setDrawer("task")} className={cn("cursor-pointer rounded-[6px] text-left text-[13px] leading-[1.5] text-muted hover:text-ink/80", focusRing)}>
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
              {more ? (
                <Quiet expanded={showAll} onClick={() => setExpanded(!showAll)} className="mt-1 -ml-1.5">
                  <Chevron open={showAll} />
                  {showAll ? "Show less" : "Full report"}
                </Quiet>
              ) : null}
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
            <div className="rounded-[10px] bg-ink/[0.04] px-3 py-2">
              <button type="button" aria-expanded={drawer === "plan"} onClick={() => toggle("plan")} className={cn("block w-full cursor-pointer rounded-[4px] text-left", focusRing)}>
                <span className="mb-1.5 flex items-center gap-2 text-[12px]">
                  <span className="min-w-0 flex-1 truncate text-ink/85">{drawer === "plan" || !current ? plan.title : current.text}</span>
                  <span className="text-muted tabular-nums">
                    {plan.done}/{plan.steps.length}
                  </span>
                  <Chevron open={drawer === "plan"} className="text-muted" />
                </span>
                <PlanBar plan={plan} />
              </button>
              {drawer === "plan" ? (
                <div className="mt-1.5">
                  <PlanSteps plan={plan} moving />
                </div>
              ) : null}
            </div>
          ) : null}

          {summary?.cards.map(({ id, card }) => (
            <DataCard key={id} id={`${run.id}:${id}`} card={card} from={run.name} nested />
          ))}

          <Results summary={summary} run={run} drawer={drawer} toggle={toggle} working={on} task={report && !bare ? task : ""}>
          {!on && (canWrite || canReply || (grouped && run.id)) && !writing ? (
            <span className="-mr-1.5 ml-auto flex items-center">
              {canWrite && state !== "done" ? (
                <Quiet disabled={busy} onClick={() => void write(state === "failed" ? RETRY_TEXT : RESUME_TEXT)}>
                  <Symbol name={state === "failed" ? "arrow.clockwise" : "play"} className="size-3" />
                  {state === "failed" ? "Retry" : "Resume"}
                </Quiet>
              ) : null}
              {canWrite ? (
                <Quiet onClick={() => setWriting(true)}>
                  <Symbol name="bubble.left" className="size-3" />
                  Follow up
                </Quiet>
              ) : null}
              {canReply ? (
                <Quiet onClick={() => feed.reply?.({ who: run.name, text: plainPreview(full, 240) })}>
                  <Symbol name="arrow.turn.down.right" className="size-3 -scale-x-100" />
                  {canWrite ? `Ask ${feed.captain}` : "Reply"}
                </Quiet>
              ) : null}
              {grouped && run.id ? (
                <Quiet onClick={() => feed.openMember(run.id)}>
                  <Symbol name="sidebar.right" className="size-3" />
                  Details
                </Quiet>
              ) : null}
            </span>
          ) : null}
          </Results>
        </div>
      ) : null}

      {writing ? <Composer name={run.name} working={on} busy={busy} onSend={write} onClose={() => setWriting(false)} /> : null}
      <FeedError text={error} className="mt-1.5" />
    </div>
  );
}

function Glance({ summary }: { summary: RunSummary }) {
  const check = summary.checks.find((row) => !row.ok) ?? summary.checks[summary.checks.length - 1];
  const findings = summary.cards.reduce((n, { card }) => n + (card.kind === "findings" ? card.findings.length : 0), 0);
  return (
    <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted @max-md:hidden">
      {findings ? <span>{findings} {findings === 1 ? "finding" : "findings"}</span> : null}
      {summary.changed.length ? <LineChangeCounts additions={summary.additions} deletions={summary.deletions} /> : null}
      {check ? <span className={check.ok ? "text-ok" : "text-err"}>{check.label}</span> : null}
    </span>
  );
}

function Chip({ icon, children, open, onClick, tone }: { icon?: string; children: ReactNode; open?: boolean; onClick?: () => void; tone?: "ok" | "err" }) {
  const look = cn(
    "inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] tabular-nums",
    tone === "ok" ? "bg-ok/12 text-ok" : tone === "err" ? "bg-err/12 text-err" : open ? "bg-ink/[0.13] text-ink" : "bg-ink/[0.06] text-ink/75",
  );
  const inner = (
    <>
      {icon ? <Symbol name={icon} className="size-3 shrink-0" /> : null}
      {children}
    </>
  );
  return onClick ? (
    <button type="button" aria-expanded={open} onClick={onClick} className={cn(look, "cursor-pointer hover:brightness-110", open && tone && "ring-1 ring-current/40", !tone && "hover:bg-ink/[0.11]", controlTransition, focusRing)}>
      {inner}
    </button>
  ) : (
    <span className={look}>{inner}</span>
  );
}

function Results({ summary, run, drawer, toggle, working, task, children }: { summary: RunSummary | null; run: MemberRun; drawer: Drawer; toggle: (next: Drawer) => void; working: boolean; task: string; children?: ReactNode }) {
  const { openFile } = useFeed();
  const check = summary?.checks.find((row) => drawer === `check:${row.kind}`);
  const steps = useMemo(() => (drawer === "steps" && summary ? memberWork(summary.messages).steps.filter((step, i) => !(i === 0 && step.kind === "steer")) : []), [drawer, summary]);
  const files = summary?.changed.length ?? 0;
  const any = summary && (files || summary.checks.length || summary.toolCount || summary.shots.length);
  if (!any && !task && !children) return null;
  return (
    <div className="flex flex-col gap-2">
      {summary?.shots.length ? <PromptImages images={summary.shots.slice(-3)} frame="page" /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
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
        {children}
      </div>
      {drawer === "task" && task ? (
        <div className="channel-enter max-h-72 overflow-auto rounded-[10px] bg-ink/[0.04] px-3 py-2.5">
          <ChatMarkdown text={briefMarkdown(task)} className="member-text text-[12px] leading-[1.55] text-ink/75" />
        </div>
      ) : null}
      {drawer === "files" && summary && files ? (
        <ul className="channel-enter m-0 flex max-h-96 list-none flex-col overflow-auto rounded-[10px] bg-ink/[0.04] p-1">
          {summary.changed.map((file) => (
            <ChangedFile key={file.path} file={file} onOpen={openFile} />
          ))}
        </ul>
      ) : null}
      {check ? (
        <pre className="channel-enter m-0 max-h-72 overflow-auto rounded-[10px] bg-(--bubble-well) px-3 py-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink/80 [overflow-wrap:anywhere]">
          <span className="text-muted">$ {check.command}</span>
          {"\n\n"}
          {check.output || "(no output)"}
        </pre>
      ) : null}
      {drawer === "steps" && steps.length ? (
        <div className="channel-enter max-h-96 overflow-auto rounded-[10px] bg-ink/[0.04] px-3 py-2.5">
          <StepList id={`${run.id}:card`} steps={steps} working={working} />
        </div>
      ) : null}
    </div>
  );
}

function NoteLine({ note, pending = false }: { note: MemberNote; pending?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" onClick={() => setOpen(!open)} className={cn("mb-0.5 flex w-full cursor-pointer items-start gap-2 rounded-[6px] border-l-2 pl-2.5 text-left text-[12px] leading-[18px]", note.from ? "border-ink/15" : "border-accent/60", focusRing)}>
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
    <div className="mt-2.5 rounded-[12px] bg-warn/[0.08] p-2.5">
      <pre className="m-0 mb-2.5 max-h-40 overflow-auto rounded-[8px] bg-(--bubble-well) px-2.5 py-2 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-ink/85">{wait.what}</pre>
      <div className="flex gap-1.5">
        <Pill solid disabled={busy} onClick={() => void run(() => wait.answer(true))}>Approve</Pill>
        <Pill disabled={busy} onClick={() => void run(() => wait.answer(false))}>Skip</Pill>
      </div>
      <FeedError text={error} className="mt-2" />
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
  if (!asking) return <MemberIcon icon="stop.fill" label={`Stop ${name}`} side="top" onClick={() => setAsking(true)} className="hover:text-err!" />;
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
      className={cn("mx-1 h-6 cursor-pointer rounded-[7px] bg-err px-2 text-[12px] font-medium text-white", focusRing)}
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
    <div className="channel-enter mt-2.5 flex items-end gap-1.5 rounded-[12px] bg-ink/[0.06] py-1 pr-1 pl-3 focus-within:ring-2 focus-within:ring-accent/30">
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
        className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-ink outline-none placeholder:text-muted"
      />
      <button type="button" aria-label={`Send to ${name}`} disabled={!ready} onClick={send} className={cn("flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full disabled:cursor-default", ready ? "bg-ink text-canvas hover:opacity-85" : "text-muted/60", focusRing)}>
        <Symbol name="arrow.up" className="size-3.5" />
      </button>
    </div>
  );
}
