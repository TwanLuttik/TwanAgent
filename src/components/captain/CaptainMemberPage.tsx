import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useCaptainMember } from "../../hooks/useCaptainMember";
import { useShared } from "../../hooks/useCaptainSelect";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shareList } from "../../lib/captain-share";
import { keepSame } from "../../lib/keep-same";
import { isSameProject } from "../../lib/all-projects";
import { pendingAsk, teammateRole, type ChannelItem, type TeamMember, type TeamMemberStatus } from "../../lib/captain";
import {
  briefMarkdown,
  directFollowUps,
  QUEUED_STATUS,
  finishedAt,
  followUps,
  formatSpan,
  memberActivity,
  memberAssignment,
  memberDecisions,
  memberPosts,
  memberReport,
  memberWork,
  plainPreview,
  postedReport,
  reportOutcomeLabel,
  shownStatus,
} from "../../lib/captain-member";
import { shownCards } from "../../lib/captain-cards";
import type { CaptainApproval, LiveCaptainMember } from "../../lib/captain-settings";
import { answerCaptainApproval, captainError, messageCaptainMember, stopCaptain } from "../../lib/captain-store";
import type { ChatMessage } from "../../lib/chat-types";
import { cn } from "../../lib/cn";
import { selectChatTab } from "../../lib/editor";
import { tip } from "../../lib/tooltip";
import { formatModelName } from "../../lib/usage";
import { useMainSlice } from "../../views/main/context";
import { useCaptainProfile } from "../CaptainChannel";
import { Failure } from "../CaptainSettingsPanels";
import { ChatMarkdown } from "../ChatMarkdown";
import { PopChoice, PopMenu } from "../composer/PopMenu";
import { RiseSwap } from "../RiseSwap";
import { RunningElapsed } from "../RunningElapsed";
import { ListSkeleton } from "../Skeleton";
import { Symbol } from "../Symbol";
import { forgetSeenToolSignature } from "../ToolTrail";
import { Button, Segmented, Spinner } from "../ui";
import { controlTransition, focusRing } from "../ui/styles";
import { Decisions, MEMBER_TEXT, MemberFiles, MemberSteps, ReportCard } from "./MemberActivity";
import { CopyIcon, MemberMark, SectionHead, stampLabel } from "./MemberBits";
import { MemberFollowUp } from "./MemberFollowUp";
import { PlanBar, PlanSteps } from "./PlanCard";

type Tab = "activity" | "task" | "files";

const FIELDS = ["models", "workspace", "paneCollapsed", "shellWaits"] as const;
const ACTIONS = ["send", "answerShell", "openWorkspaceFile", "setEditor", "blurBrowser", "closeOverlays"] as const;

const PILL: Record<TeamMemberStatus, string> = {
  working: "bg-ok/12 text-ok",
  "needs you": "bg-warn/12 text-warn",
  done: "bg-ink/[0.07] text-ink/80",
  stopped: "bg-err/12 text-err",
  waiting: "bg-ink/[0.07] text-muted",
};

/** One team member: what they are doing, what they were asked, and what they touched. */
export const CaptainMemberPage = memo(function CaptainMemberPage({
  member,
  team,
  captainId,
  captainTitle,
  home,
  remote,
  managed,
  direct = false,
  live,
  approvals,
  messages,
  posts,
  onPick,
}: {
  member: TeamMember;
  team: TeamMember[];
  captainId: string;
  captainTitle: string;
  home: string;
  remote: boolean;
  /** The captain has a project, so it can take messages. */
  managed: boolean;
  /** Members take messages from the user. */
  direct?: boolean;
  live: LiveCaptainMember | undefined;
  approvals: CaptainApproval[];
  /** The captain's transcript. */
  messages: ChatMessage[];
  posts: ChannelItem[];
  onPick: (id: string) => void;
}) {
  const { models, workspace, paneCollapsed, shellWaits, send, answerShell, openWorkspaceFile, setEditor, blurBrowser, closeOverlays } =
    useMainSlice(FIELDS, ACTIONS);
  const captain = useCaptainProfile(captainId, captainTitle, home).name.trim() || "Captain";
  const mine = useShared(useMemo(() => memberPosts(posts, member.id), [posts, member.id]));
  const shell = (shellWaits ?? []).find((wait) => wait.chatId === member.id);
  const running = Boolean(live) || member.status === "working";
  const { load, retry } = useCaptainMember({
    captainId,
    home,
    id: member.id,
    remote,
    working: running,
    hidden: Boolean(paneCollapsed),
    signal: `${member.status}|${member.updatedAt}|${mine.length}|${live?.status ?? ""}`,
  });
  const data = load.phase === "ready" ? load.data : null;
  const work = useShared(useMemo(() => (data ? memberWork(data.messages, home) : null), [data, home]), shareWork);
  const assigned = useMemo(
    () => (work?.task && (member.role || data?.instructions) ? null : memberAssignment(messages, member, team, work?.task ?? "")),
    [messages, member, team, work?.task, data?.instructions],
  );
  const role = member.role ? { id: member.role, label: member.roleLabel } : teammateRole(data?.instructions || assigned?.role);
  const task = work?.task || assigned?.task || "";

  const waiting = approvals.length > 0 || Boolean(shell);
  const report = useShared(running && live ? null : load.phase === "loading" ? null : memberReport(work?.report ?? null, mine));
  const status: TeamMemberStatus = waiting ? "needs you" : shownStatus(member.status, Boolean(live), report);
  const working = status === "working" || (status === "needs you" && (Boolean(live) || waiting));

  const plan = useShared(useMemo(() => (data ? shownCards(data.messages).plan : null), [data]));
  const queued = live?.status === QUEUED_STATUS;
  // A continued member's clock starts with its latest stretch.
  const restarted = [...mine].reverse().find((post) => /^working\.?$/i.test(post.text))?.at;
  const startedIso = (mine.filter((post) => /^working\.?$/i.test(post.text)).length > 1 && restarted) || data?.createdAt || member.createdAt;
  const startedMs = live?.started_at || Date.parse(startedIso) || 0;
  const endedIso = finishedAt(mine) || data?.updatedAt || "";
  const span = !working && report && startedMs && endedIso ? Date.parse(endedIso) - startedMs : -1;

  const modelId = work?.model || data?.model || member.model;
  const modelName = modelId
    ? ((models as { id?: string; name?: string }[] | undefined)?.find((row) => row.id === modelId)?.name?.trim() || formatModelName(modelId))
    : "";

  const [tab, setTab] = useState<Tab>("activity");
  const [actionError, setActionError] = useState("");
  const fileCount = (work?.changed.length ?? 0) + (work?.read.length ?? 0);
  const shownTab: Tab = tab === "files" && !fileCount ? "activity" : tab;

  useEffect(() => () => forgetSeenToolSignature(member.id), [member.id]);

  // Opens at the top. Once the reader goes to the end, new steps stay in view.
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(false);
  const [away, setAway] = useState(false);
  const hadReport = useRef(Boolean(report));
  const hasReport = Boolean(report);
  const loaded = load.phase !== "loading";
  const stepMark = `${work?.steps.length ?? 0}:${work?.toolCount ?? 0}`;
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    follow.current = gap < 48 && el.scrollTop > 0;
    setAway(gap > 120);
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (hasReport && !hadReport.current) el.scrollTop = 0;
    else if (working && shownTab === "activity" && follow.current) el.scrollTop = el.scrollHeight;
    if (loaded) hadReport.current = hasReport;
    measure();
  }, [stepMark, working, shownTab, hasReport, loaded, measure]);
  const pickTab = useCallback((next: Tab) => {
    setTab(next);
    follow.current = false;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, []);

  const canOpen = Boolean(workspace) && isSameProject(workspace, home);
  const openFile = useCallback((path: string) => openWorkspaceFile(path, "preview"), [openWorkspaceFile]);
  const answer = (task: () => Promise<void>) => {
    setActionError("");
    task().catch((error: unknown) => setActionError(captainError(error)));
  };
  const sendToCaptain = useStableCallback((text: string) => {
    closeOverlays();
    blurBrowser();
    setEditor((prev: Parameters<typeof selectChatTab>[0]) => (prev.focus === "chat" ? prev : selectChatTab(prev)));
    void send(captainId, text);
  });
  const memberId = member.id;
  const sendDirect = useCallback((text: string) => messageCaptainMember(captainId, memberId, text, home), [captainId, memberId, home]);
  const stopMember = useCallback(() => stopCaptain(captainId, memberId, home), [captainId, memberId, home]);
  const decisions = useMemo(() => memberDecisions(mine), [mine]);
  const asked = useMemo(() => Boolean(pendingAsk(messages)), [messages]);

  const activity = memberActivity(live?.status ?? "", work);
  const tabs = useMemo<{ id: Tab; label: string; badge?: ReactNode }[]>(
    () => [
      { id: "activity", label: "Activity" },
      { id: "task", label: "Task" },
      ...(fileCount ? [{ id: "files" as const, label: "Files", badge: <span className="text-[11px] text-muted tabular-nums">{fileCount}</span> }] : []),
    ],
    [fileCount],
  );
  const followOptions = useShared((direct ? directFollowUps : followUps)({ name: member.name, role: role.id }, status, report));
  const started = stampLabel(startedIso);

  return (
    <div className="member-enter flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col gap-3 px-4 pt-4 pb-2.5">
        <div className="flex items-center gap-3">
          <MemberMark member={{ role: role.id, roleLabel: role.label }} large status={status} />
          <div className="min-w-0 flex-1">
            <MemberSwitch member={member} team={team} onPick={onPick} />
            <p className="m-0 truncate text-[12px] leading-4 text-muted" title={modelName || undefined}>
              {[role.label, modelName].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>

        {working ? (
          <div className={cn("rounded-[12px] px-3 py-2.5", waiting ? "bg-warn/[0.09]" : "bg-ink/[0.045]")}>
            <div className="flex items-start gap-2.5">
              <span className="flex h-5 w-[15px] shrink-0 items-center justify-center">
                {waiting ? <Symbol name="team.failed" className="size-[15px] text-warn" /> : queued ? <Symbol name="team.queued" className="size-[15px] text-muted" /> : <Spinner className="size-[15px] text-accent" label="Working" />}
              </span>
              <div className="min-w-0 flex-1">
                {waiting ? (
                  <p className="m-0 truncate text-[13px] leading-5 font-medium text-warn">Needs your approval</p>
                ) : (
                  <div className="grid overflow-hidden text-[13px] leading-5" aria-live="polite">
                    <RiseSwap value={activity} title={activity} className="col-start-1 row-start-1 line-clamp-2 [overflow-wrap:anywhere]" render={workingLabel} />
                  </div>
                )}
                <p className="m-0 mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12px] leading-5 text-muted tabular-nums">
                  {startedMs ? <RunningElapsed startedAt={startedMs} className="text-ink/70" /> : null}
                  {started ? (
                    <Fact lead={Boolean(startedMs)}>
                      <time dateTime={startedIso}>since {started}</time>
                    </Fact>
                  ) : null}
                </p>
              </div>
              {live ? <StopButton name={member.name} onStop={stopMember} onError={setActionError} /> : null}
            </div>
            {approvals.map((row) => (
              <Approval key={row.id} what={row.action} onAnswer={(allow) => answer(() => answerCaptainApproval(row, allow))} />
            ))}
            {shell && !approvals.length ? <Approval what={shell.command} onAnswer={(allow) => answerShell(allow, shell.chatId)} /> : null}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] leading-5 text-muted tabular-nums">
            <span className={cn("mr-1 inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 font-medium", PILL[status])}>
              {status === "done" ? <Symbol name="checkmark" className="size-3 text-ok" /> : <span className="size-1.5 rounded-full bg-current" aria-hidden />}
              {reportOutcomeLabel(report ?? postedReport(mine), status)}
            </span>
            {[span >= 0 ? formatSpan(span) : "", started].filter(Boolean).map((fact, i) => (
              <Fact key={fact} lead={i > 0}>
                {fact}
              </Fact>
            ))}
          </div>
        )}
        <Failure text={actionError} />

        <div className="no-scrollbar -mx-2.5 -mb-0.5 overflow-x-auto">
          <Segmented look="flat" label="Member details" value={shownTab} onChange={pickTab} options={tabs} />
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col border-t border-ink/[0.07]">
        <div ref={scroller} onScroll={measure} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-3.5 pb-6">
          {load.phase === "loading" ? (
            <ListSkeleton label="Loading member" rows={5} className="py-2" />
          ) : shownTab === "task" ? (
            <section>
              <SectionHead title={`From ${captain}`} count={started}>
                {task ? <CopyIcon text={task} label="Copy task" /> : null}
              </SectionHead>
              {task ? (
                <ChatMarkdown text={briefMarkdown(task)} className={MEMBER_TEXT} />
              ) : (
                <p className="m-0 text-[13px] text-muted">The task for this member isn't available.</p>
              )}
            </section>
          ) : shownTab === "files" && work ? (
            <MemberFiles changed={work.changed} read={work.read} onOpen={canOpen ? openFile : undefined} />
          ) : (
            <div className="flex flex-col gap-5">
              {report ? <ReportCard report={report} at={endedIso} /> : null}
              {plan && (working || !plan.finished) ? (
                <section>
                  <SectionHead title={plan.title} count={`${plan.done}/${plan.steps.length}`} />
                  <div className="mb-2">
                    <PlanBar plan={plan} />
                  </div>
                  <PlanSteps plan={plan} moving={working} />
                </section>
              ) : null}
              {task && !report ? (
                <button
                  type="button"
                  onClick={() => pickTab("task")}
                  className={cn("group/task block w-full cursor-pointer rounded-[12px] bg-ink/[0.035] px-3.5 py-3 text-left hover:bg-ink/[0.065]", controlTransition, focusRing)}
                >
                  <span className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-ink">
                    Task
                    <span className="ml-auto flex items-center gap-1 font-normal text-muted group-hover/task:text-ink">
                      Read all
                      <Symbol name="chevron.right" className="size-2.5" />
                    </span>
                  </span>
                  <span className="line-clamp-3 text-[13px] leading-[1.55] text-muted [overflow-wrap:anywhere]">{plainPreview(task)}</span>
                </button>
              ) : null}
              {load.phase === "failed" ? (
                <div className="flex flex-col items-start gap-2">
                  <p className="m-0 text-[13px] leading-relaxed text-muted">Couldn't load this member's activity.</p>
                  <Failure text={load.error} />
                  <Button size="sm" onClick={retry}>
                    Try again
                  </Button>
                </div>
              ) : work?.steps.length ? (
                <MemberSteps id={member.id} steps={work.steps} toolCount={work.toolCount} failedCount={work.failedCount} working={working} />
              ) : queued ? (
                <p className="m-0 py-6 text-center text-[13px] text-muted">{member.name} starts when another member finishes.</p>
              ) : working ? (
                <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
                  <Symbol name="sparkles" className="thinking-live mb-1.5 size-5 text-muted" />
                  <p className="m-0 text-[13px] font-medium text-ink">Getting started</p>
                  <p className="m-0 max-w-60 text-[12px] leading-relaxed text-muted">Steps show up here as {member.name} works.</p>
                </div>
              ) : !report ? (
                <p className="m-0 py-6 text-center text-[13px] text-muted">No activity recorded yet.</p>
              ) : null}
              <Decisions rows={decisions} />
            </div>
          )}
        </div>
        {away && working && shownTab === "activity" ? (
          <button
            type="button"
            onClick={() => {
              follow.current = true;
              setAway(false);
              scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
            }}
            className={cn("channel-header channel-enter absolute bottom-3 left-1/2 flex h-7 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] text-ink", focusRing)}
          >
            <Symbol name="chevron.down" className="size-3" />
            Latest
          </button>
        ) : null}
      </div>

      {managed && load.phase !== "loading" ? (
        <MemberFollowUp
          id={member.id}
          name={member.name}
          captain={captain}
          options={followOptions}
          blocked={asked}
          working={working}
          onSend={sendToCaptain}
          onDirect={direct && data ? sendDirect : undefined}
        />
      ) : null}
    </div>
  );
});

type Work = ReturnType<typeof memberWork> | null;

/** A new save keeps the steps it left alone. */
function shareWork(prev: Work, next: Work): Work {
  if (!prev || !next) return next;
  const steps = shareList(prev.steps, next.steps);
  const changed = shareList(prev.changed, next.changed);
  const read = shareList(prev.read, next.read);
  const merged = { ...next, steps, changed, read };
  return steps === prev.steps && changed === prev.changed && read === prev.read ? keepSame(prev, merged) : merged;
}

const workingLabel = (label: string) => <span className="channel-working">{label}</span>;

function Fact({ lead, children }: { lead: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {lead ? <span aria-hidden className="text-muted/50">·</span> : null}
      {children}
    </span>
  );
}

const MemberSwitch = memo(function MemberSwitch({ member, team, onPick }: { member: TeamMember; team: TeamMember[]; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  if (team.length < 2) return <h2 className="m-0 truncate text-[15px] leading-5 font-semibold text-ink" title={member.name}>{member.name}</h2>;
  return (
    <h2 className="m-0 flex min-w-0 text-[15px] leading-5 font-semibold text-ink">
      <button
        ref={anchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${member.name}, switch member`}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (open && event.key === "Escape") {
            event.stopPropagation();
            close();
          }
        }}
        {...tip("Switch member", { side: "bottom" })}
        className={cn("-mx-1.5 flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 hover:bg-wash", open && "bg-wash", controlTransition, focusRing)}
      >
        <span className="truncate">{member.name}</span>
        <Symbol name="chevron.down" className="size-3 text-muted" />
      </button>
      <PopMenu open={open} anchor={anchor} label="Team members" width={260} placement="below" onClose={close}>
        <div className="max-h-80 overflow-y-auto font-normal">
          {[...team].reverse().map((row) => (
            <PopChoice
              key={row.id}
              label={row.name}
              meta={reportOutcomeLabel(null, row.status)}
              selected={row.id === member.id}
              onPick={() => {
                close();
                onPick(row.id);
              }}
            />
          ))}
        </div>
      </PopMenu>
    </h2>
  );
});

/** Stopping throws the work away, so the first click only asks. */
const StopButton = memo(function StopButton({ name, onStop, onError }: { name: string; onStop: () => Promise<void>; onError: (text: string) => void }) {
  const [phase, setPhase] = useState<"idle" | "confirm" | "stopping">("idle");
  useEffect(() => {
    if (phase === "idle") return;
    // A stop that never lands gives the button back.
    const id = window.setTimeout(() => setPhase("idle"), phase === "confirm" ? 4000 : 15000);
    return () => window.clearTimeout(id);
  }, [phase]);
  const click = () => {
    if (phase === "idle") return setPhase("confirm");
    if (phase !== "confirm") return;
    setPhase("stopping");
    onError("");
    onStop().catch((error: unknown) => {
      setPhase("idle");
      onError(captainError(error));
    });
  };
  return (
    <button
      type="button"
      disabled={phase === "stopping"}
      aria-label={phase === "confirm" ? `Confirm stopping ${name}` : `Stop ${name}`}
      onClick={click}
      onBlur={() => phase === "confirm" && setPhase("idle")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && phase === "confirm") {
          event.stopPropagation();
          setPhase("idle");
        }
      }}
      className={cn(
        "-mr-1 flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[12px] font-medium disabled:cursor-default disabled:opacity-60",
        phase === "confirm" ? "bg-err text-white" : "bg-ink/[0.07] text-ink/80 hover:bg-err/15 hover:text-err",
        controlTransition,
        focusRing,
      )}
    >
      <Symbol name="stop.fill" className="size-3" />
      {phase === "confirm" ? "Confirm" : phase === "stopping" ? "Stopping…" : "Stop"}
    </button>
  );
});

function Approval({ what, onAnswer }: { what: string; onAnswer: (allow: boolean) => void }) {
  return (
    <div className="mt-2.5 flex flex-col gap-2.5">
      <pre className="m-0 max-h-40 overflow-auto rounded-[8px] bg-canvas/70 px-2.5 py-2 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-ink/85">
        {what}
      </pre>
      <div className="flex gap-1.5">
        <Button size="sm" variant="primary" onClick={() => onAnswer(true)}>
          Approve
        </Button>
        <Button size="sm" onClick={() => onAnswer(false)}>
          Skip
        </Button>
      </div>
    </div>
  );
}
