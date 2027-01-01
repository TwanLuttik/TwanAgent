import { memo, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useCaptainApprovals, useCaptainLive, useCaptainRow, useShared } from "../hooks/useCaptainSelect";
import { shareRows } from "../lib/captain-share";
import { ListSkeleton } from "./Skeleton";
import {
  captainMemberPick,
  channelItems,
  subscribeCaptainMember,
  teamMembers,
  withLiveTeam,
  type TeamMember,
  type TeamMemberStatus,
} from "../lib/captain";
import { memberActivity, plainPreview, QUEUED_STATUS } from "../lib/captain-member";
import { tip } from "../lib/tooltip";
import { CaptainMemberPage } from "./captain/CaptainMemberPage";
import { MemberIcon, MemberMark } from "./captain/MemberBits";
import { Symbol } from "./Symbol";
import { Failure, MemoryPanel, RoutinesPanel, useCaptainDetail } from "./CaptainSettingsPanels";
import { Segmented } from "./ui";
import { isGlobalCaptainHome, loadCaptainProfiles, type CaptainProfile } from "../lib/captain-profile";
import { captainCan } from "../lib/captain-settings";
import { stopCaptain } from "../lib/captain-store";
import { setCaptainSettingsOpen } from "../lib/create-captain";
import { useMainSlice } from "../views/main/context";

const FIELDS = ["conversations", "messages", "runningTurns", "workspace", "tabHomes"] as const;
const shareTeam = (prev: TeamMember[], next: TeamMember[]) => shareRows(prev, next, (row) => row.id);

/** The captain's right pane. The team is the list. A member opens their own page. */
export function CaptainTeamPane({
  chatId,
  onShowFiles,
  onCollapse,
  caption,
}: {
  chatId: string;
  onShowFiles: () => void;
  onCollapse?: () => void;
  caption?: ReactNode;
}) {
  const { conversations, messages, runningTurns, workspace, tabHomes } = useMainSlice(FIELDS);
  const pick = useSyncExternalStore(subscribeCaptainMember, captainMemberPick, captainMemberPick);
  const [openId, setOpenId] = useState("");
  const [view, setView] = useState<"team" | "routines" | "memory">("team");
  const stored = useCaptainRow(chatId);
  const home: string = stored?.home || tabHomes?.[chatId] || workspace || "";
  const managed = Boolean(home) && !isGlobalCaptainHome(home);
  const title: string = (conversations as { id: string; title?: string }[]).find((row) => row.id === chatId)?.title ?? "";
  const { detail, error } = useCaptainDetail(managed ? chatId : "", home, title);
  useEffect(() => {
    if (pick.captainId !== chatId) return;
    if (pick.memberId) {
      setOpenId(pick.memberId);
      setView("team");
    } else if (pick.view) {
      setOpenId("");
      setView(pick.view);
    }
  }, [pick, chatId]);
  const live = useCaptainLive(chatId);
  const approvals = useCaptainApprovals(chatId);
  const posts = useShared(useMemo(() => channelItems(messages), [messages]));
  const members = useShared(
    useMemo(
      () =>
        withLiveTeam(
          teamMembers(
            conversations as Parameters<typeof teamMembers>[0],
            chatId,
            posts,
            new Set(Object.keys(runningTurns ?? {})),
          ),
          live,
          new Set(approvals.map((row) => row.member_id)),
        ),
      [conversations, chatId, posts, runningTurns, live, approvals],
    ),
    shareTeam,
  );
  const open = members.find((member) => member.id === openId) ?? null;
  const openApprovals = useShared(useMemo(() => approvals.filter((row) => row.member_id === openId), [approvals, openId]));
  const at = open ? members.indexOf(open) : -1;
  const step = (by: number) => {
    const next = members[at + by];
    if (next) setOpenId(next.id);
  };
  const openSettings = () => {
    const profile: CaptainProfile = loadCaptainProfiles().find((row) => row.id === chatId) ?? {
      id: chatId,
      name: title || "Captain",
      project: managed ? home : "",
      avatar: "wave",
      color: "blue",
      seed: 0,
    };
    setCaptainSettingsOpen({ ...profile });
  };
  const job = detail?.captain.settings.job ?? "";
  return (
    <aside
      className="absolute inset-0 flex h-full min-h-0 w-full flex-col overflow-hidden bg-transparent"
      onKeyDown={(event) => {
        // Menus render in a portal, but their keys still bubble here.
        if (!open || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          setOpenId("");
        } else if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
          event.preventDefault();
          step(event.key === "ArrowUp" ? -1 : 1);
        }
      }}
    >
      <div className="@container flex h-11 shrink-0 items-center gap-1.5 pr-2" data-tauri-drag-region>
        {open ? (
          <>
            <button
              type="button"
              onClick={() => setOpenId("")}
              {...tip("Back to team", { keys: "Esc", side: "bottom" })}
              className="ml-1.5 flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[13px] font-medium text-ink hover:bg-wash"
            >
              <Symbol name="chevron.left" className="size-3" />
              Team
            </button>
            {members.length > 1 ? (
              <span className="-ml-1 hidden shrink-0 items-center @[17rem]:flex">
                <MemberIcon icon="chevron.up" label="Previous member" keys="alt+↑" disabled={at <= 0} onClick={() => step(-1)} />
                <MemberIcon icon="chevron.down" label="Next member" keys="alt+↓" disabled={at >= members.length - 1} onClick={() => step(1)} />
              </span>
            ) : null}
          </>
        ) : (
          managed ? (
            <span className="ml-2 flex min-w-0">
              <Segmented
                label="Captain panel"
                value={view}
                onChange={setView}
                options={[
                  { id: "team", label: "Team" },
                  { id: "routines", label: "Routines" },
                  { id: "memory", label: "Memory" },
                ]}
              />
            </span>
          ) : (
            <span className="px-3 text-[13px] font-medium text-ink">Team</span>
          )
        )}
        <span className="min-w-0 flex-1" data-tauri-drag-region />
        <button
          type="button"
          aria-label="Captain settings"
          title="Captain settings"
          onClick={openSettings}
          className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
        >
          <Symbol name="gearshape" className="size-3.5" weight="regular" />
        </button>
        <button
          type="button"
          aria-label="Show files"
          title="Show files"
          onClick={onShowFiles}
          className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
        >
          <Symbol name="pane.files" className="size-3.5" weight="regular" />
        </button>
        {onCollapse ? (
          <button
            type="button"
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={onCollapse}
            className="flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="sidebar.right" className="size-3.5" weight="regular" />
          </button>
        ) : null}
        {caption}
      </div>
      <div className="relative flex min-h-0 flex-1 rounded-tl-[12px] rounded-tr-[12px] border border-line/35 bg-canvas">
        {open ? (
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-tl-[11px] rounded-tr-[11px]">
            <CaptainMemberPage
              key={open.id}
              member={open}
              team={members}
              captainId={chatId}
              captainTitle={title}
              home={home}
              remote={Boolean(stored?.remote)}
              managed={managed}
              direct={captainCan(stored, "member_message")}
              live={live.find((row) => row.id === open.id)}
              approvals={openApprovals}
              messages={messages}
              posts={posts}
              onPick={setOpenId}
            />
          </div>
        ) : (
        <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-tl-[11px] rounded-tr-[11px]">
          {managed && view !== "team" ? (
            <div key={`${chatId}-${view}`} className="p-3">
              {error ? (
                <Failure text={error} />
              ) : !detail ? (
                <ListSkeleton label="Loading" className="py-1" />
              ) : view === "routines" ? (
                <RoutinesPanel id={chatId} routines={detail.routines} remote={detail.captain.remote} />
              ) : (
                <MemoryPanel id={chatId} memories={detail.memories} />
              )}
            </div>
          ) : (
            <>
              {detail ? (
                <button
                  type="button"
                  onClick={openSettings}
                  className="m-2 mb-0 block w-[calc(100%-1rem)] cursor-pointer rounded-[8px] px-2 py-2 text-left hover:bg-wash"
                >
                  <span className="block text-[11px] font-medium tracking-wide text-muted uppercase">Job</span>
                  <span className={`mt-1 line-clamp-3 text-[13px] leading-snug ${job ? "text-ink" : "text-muted"}`}>
                    {job || "Give this captain a standing job."}
                  </span>
                </button>
              ) : null}
              {stored?.busy || live.length ? (
                <div className="flex items-center justify-between px-4 pt-2 text-[12px] text-muted">
                  <span>Working now</span>
                  <button type="button" className="cursor-pointer font-medium hover:text-err" onClick={() => void stopCaptain(chatId).catch(() => undefined)}>
                    Stop all
                  </button>
                </div>
              ) : null}
              <TeamList members={members} onOpen={setOpenId} />
            </>
          )}
        </div>
        )}
      </div>
    </aside>
  );
}

const TeamList = memo(function TeamList({ members, onOpen }: { members: TeamMember[]; onOpen: (id: string) => void }) {
  if (!members.length) {
    return (
      <p className="m-0 px-4 py-6 text-[13px] leading-relaxed text-muted">
        No one is on the team yet. Ask the captain to send a scout, a builder, a tester, or a reviewer.
      </p>
    );
  }
  return (
    <ul className="m-0 list-none p-2">
      {members.map((member) => (
        <TeamRow key={member.id} member={member} onOpen={onOpen} />
      ))}
    </ul>
  );
});

const TeamRow = memo(function TeamRow({ member, onOpen }: { member: TeamMember; onOpen: (id: string) => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(member.id)}
        className="flex w-full cursor-pointer items-start gap-2.5 rounded-[8px] px-2 py-2 text-left hover:bg-wash"
      >
        <MemberMark member={member} status={member.status} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[13px] font-medium text-ink">{member.name}</span>
            {member.status === "working" && member.preview === QUEUED_STATUS ? <span className="shrink-0 text-[12px] text-muted">queued</span> : <Status status={member.status} />}
          </span>
          <span className="mt-0.5 block truncate text-[12px] text-muted">
            {(member.status === "working" ? memberActivity(member.preview, null) : plainPreview(member.preview, 160)) || member.roleLabel}
          </span>
        </span>
      </button>
    </li>
  );
});

function Status({ status }: { status: TeamMemberStatus }) {
  const tone =
    status === "needs you" ? "text-warn" : status === "stopped" ? "text-err" : status === "done" ? "text-ok" : "text-muted";
  const label = status === "waiting" ? "waiting" : status;
  return <span className={`shrink-0 text-[12px] ${tone}`}>{label}</span>;
}
