import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useCaptainMember } from "../../hooks/useCaptainMember";
import { useShared } from "../../hooks/useCaptainSelect";
import { useMemberScroll } from "../../hooks/useMemberPage";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shareList } from "../../lib/captain-share";
import { keepSame } from "../../lib/keep-same";
import { isSameProject } from "../../lib/all-projects";
import { pendingAsk, teammateRole, type ChannelItem, type TeamMember, type TeamMemberStatus } from "../../lib/captain";
import {
  directFollowUps,
  QUEUED_STATUS,
  finishedAt,
  followUps,
  memberActivity,
  memberAssignment,
  memberDecisions,
  memberPosts,
  memberReport,
  memberWork,
  postedReport,
  reportOutcomeLabel,
  shownStatus,
} from "../../lib/captain-member";
import { shownCards } from "../../lib/captain-cards";
import { diffTotals, memberOutcome, memberState, type MemberTab } from "../../lib/captain-member-view";
import type { CaptainApproval, LiveCaptainMember } from "../../lib/captain-settings";
import { answerCaptainApproval, captainError, messageCaptainMember, stopCaptain } from "../../lib/captain-store";
import { headline } from "../../lib/captain-summary";
import type { ChatMessage } from "../../lib/chat-types";
import { cn } from "../../lib/cn";
import { selectChatTab } from "../../lib/editor";
import { formatModelName } from "../../lib/usage";
import { useMainSlice } from "../../views/main/context";
import { useCaptainProfile } from "../CaptainChannel";
import { ListSkeleton } from "../Skeleton";
import { Symbol } from "../Symbol";
import { forgetSeenToolSignature } from "../ToolTrail";
import { focusRing } from "../ui/styles";
import { FeedError } from "./FeedBits";
import { stampLabel } from "./MemberBits";
import { MemberFollowUp } from "./MemberFollowUp";
import { MemberFileList } from "./member/MemberFileList";
import { Approval, LiveStatus, MemberMarkLarge, MemberSwitch, MemberTabs, SettledStatus, StopButton } from "./member/MemberHeader";
import { MemberLog } from "./member/MemberLog";
import { DecisionList, PlanSection, ReportSection, TaskPreview, TaskView } from "./member/MemberSections";
import { Empty, Pill } from "./story/StoryBits";
import { Backdrop } from "./story/StoryHero";
import "./story/story.css";
import "./member/member.css";

const FIELDS = ["models", "workspace", "paneCollapsed", "shellWaits"] as const;
const ACTIONS = ["send", "answerShell", "openWorkspaceFile", "setEditor", "blurBrowser", "closeOverlays"] as const;
const ORDER: MemberTab[] = ["activity", "task", "files"];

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
  const profile = useCaptainProfile(captainId, captainTitle, home);
  const captain = profile.name.trim() || "Captain";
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

  const cards = useMemo(() => (data ? shownCards(data.messages) : null), [data]);
  const plan = useShared(cards?.plan ?? null);
  const queued = live?.status === QUEUED_STATUS;
  const outcome = report ?? postedReport(mine);
  const state = memberState(status, outcome, queued);
  // A continued member's clock starts with its latest stretch.
  const restarted = [...mine].reverse().find((post) => /^working\.?$/i.test(post.text))?.at;
  const startedIso = (mine.filter((post) => /^working\.?$/i.test(post.text)).length > 1 && restarted) || data?.createdAt || member.createdAt;
  const startedMs = live?.started_at || Date.parse(startedIso) || 0;
  const endedIso = finishedAt(mine) || data?.updatedAt || "";
  const span = !working && report && startedMs && endedIso ? Date.parse(endedIso) - startedMs : -1;
  const roleId = role.id;
  const fact = useShared(useMemo(() => (!working && data && cards ? headline(memberOutcome(data.messages, cards.cards), roleId) : null), [working, data, cards, roleId]));
  const changed = work?.changed;
  const diff = useMemo(() => diffTotals(changed ?? []), [changed]);

  const modelId = work?.model || data?.model || member.model;
  const modelName = modelId
    ? ((models as { id?: string; name?: string }[] | undefined)?.find((row) => row.id === modelId)?.name?.trim() || formatModelName(modelId))
    : "";

  const [picked, setPicked] = useState<{ tab: MemberTab; dir: "" | "next" | "back" }>({ tab: "activity", dir: "" });
  const [actionError, setActionError] = useState("");
  const fileCount = (work?.changed.length ?? 0) + (work?.read.length ?? 0);
  const shownTab: MemberTab = picked.tab === "files" && !fileCount ? "activity" : picked.tab;

  useEffect(() => () => forgetSeenToolSignature(member.id), [member.id]);

  const loaded = load.phase !== "loading";
  const { scroller, away, scrolled, measure, toTop, toEnd } = useMemberScroll({
    tab: shownTab,
    stepMark: `${work?.steps.length ?? 0}:${work?.toolCount ?? 0}`,
    working,
    hasReport: Boolean(report),
    loaded,
  });
  const pickTab = useCallback((next: MemberTab) => {
    setPicked((was) => (was.tab === next ? was : { tab: next, dir: ORDER.indexOf(next) < ORDER.indexOf(was.tab) ? "back" : "next" }));
    toTop();
  }, [toTop]);
  const openTask = useCallback(() => pickTab("task"), [pickTab]);
  const openFiles = useCallback(() => pickTab("files"), [pickTab]);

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

  const followOptions = useShared((direct ? directFollowUps : followUps)({ name: member.name, role: role.id }, status, report));
  const started = stampLabel(startedIso);
  const showPlan = Boolean(plan && (working || !plan.finished));

  return (
    <div className="story-pane member-page @container/story relative flex min-h-0 min-w-0 flex-1 flex-col" data-role={(role.id || role.label).trim().toLowerCase() || undefined}>
      <header className="story-glow member-head" data-scrolled={scrolled ? "" : undefined}>
        <Backdrop seed={profile.seed} shape="tall" />
        <div className="story-body flex flex-col gap-2.5 pt-3.5 pb-2.5">
          <div className="flex items-center gap-2.5">
            <MemberMarkLarge role={role.id} label={role.label} state={working ? state : "idle"} />
            <div className="min-w-0 flex-1">
              <MemberSwitch member={member} team={team} onPick={onPick} />
              <p className="m-0 truncate text-[12px] leading-4 text-ink/65" title={modelName || undefined}>
                {[role.label, modelName].filter(Boolean).join(" · ")}
              </p>
            </div>
            {working && live ? <StopButton name={member.name} onStop={stopMember} onError={setActionError} /> : null}
          </div>

          {working ? (
            <LiveStatus state={state} activity={memberActivity(live?.status ?? "", work)} startedMs={startedMs} startedIso={startedIso} started={started}>
              {approvals.map((row) => (
                <Approval key={row.id} what={row.action} onAnswer={(allow) => answer(() => answerCaptainApproval(row, allow))} />
              ))}
              {shell && !approvals.length ? <Approval what={shell.command} onAnswer={(allow) => answerShell(allow, shell.chatId)} /> : null}
            </LiveStatus>
          ) : (
            <SettledStatus state={state} label={reportOutcomeLabel(outcome, status)} span={span} started={started} fact={fact} additions={diff.additions} deletions={diff.deletions} onFiles={openFiles} />
          )}
          <FeedError text={actionError} />

          <MemberTabs tab={shownTab} files={fileCount} onTab={pickTab} />
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scroller} onScroll={measure} role="tabpanel" aria-label={shownTab === "task" ? "Task" : shownTab === "files" ? "Files" : "Activity"} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-2 pb-8">
          <div key={shownTab} className={cn("story-body", picked.dir && "member-view")} data-dir={picked.dir || undefined}>
            {load.phase === "loading" ? (
              <ListSkeleton label="Loading member" rows={5} className="py-2" />
            ) : shownTab === "task" ? (
              <TaskView task={task} captain={profile} name={captain} started={started} />
            ) : shownTab === "files" && work ? (
              <MemberFileList changed={work.changed} read={work.read} onOpen={canOpen ? openFile : undefined} />
            ) : (
              <div className="member-rise flex flex-col gap-4 pt-1">
                {report || showPlan ? (
                  <div className="-mb-3.5">
                    {report ? <ReportSection report={report} at={endedIso} /> : null}
                    {showPlan && plan ? <PlanSection plan={plan} state={state} moving={working} /> : null}
                  </div>
                ) : null}
                {task && !report ? <TaskPreview task={task} captain={profile} name={captain} onOpen={openTask} /> : null}
                {load.phase === "failed" ? (
                  <div className="story-card flex flex-col items-start gap-2" data-tone="err">
                    <p className="m-0 text-[12.5px] leading-relaxed text-ink/80">Couldn't load this member's activity.</p>
                    <FeedError text={load.error} />
                    <Pill icon="team.retry" onClick={retry}>Try again</Pill>
                  </div>
                ) : work?.steps.length ? (
                  <MemberLog id={member.id} steps={work.steps} toolCount={work.toolCount} failedCount={work.failedCount} working={working} />
                ) : queued ? (
                  <Empty icon="team.queued" title="Queued" text={`${member.name} starts when another member finishes.`} />
                ) : working ? (
                  <div className="member-starting">
                    <Empty icon="sparkles" title="Getting started" text={`Steps show up here as ${member.name} works.`} />
                  </div>
                ) : !report ? (
                  <Empty icon="list.bullet" title="No activity recorded yet" />
                ) : null}
                {decisions.length ? <DecisionList rows={decisions} /> : null}
              </div>
            )}
          </div>
        </div>
        {away && working && shownTab === "activity" ? (
          <button type="button" onClick={toEnd} className={cn("member-latest story-glass flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] font-medium text-ink", focusRing)}>
            <Symbol name="chevron.down" className="size-3" />
            Latest
          </button>
        ) : null}
      </div>

      {managed && loaded ? (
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
