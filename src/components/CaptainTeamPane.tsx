import { Activity, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useCaptainApprovals, useCaptainLive, useCaptainRow, useShared } from "../hooks/useCaptainSelect";
import { useStableCallback } from "../hooks/useStableCallback";
import { shareRows } from "../lib/captain-share";
import {
  captainMemberPick,
  channelItems,
  subscribeCaptainMember,
  teamMembers,
  withLiveTeam,
  type TeamMember,
} from "../lib/captain";
import { tip } from "../lib/tooltip";
import { CaptainMemberPage } from "./captain/CaptainMemberPage";
import { MemberIcon } from "./captain/MemberBits";
import type { PaneView } from "./captain/story/StoryDock";
import { StoryPane } from "./captain/story/StoryPane";
import { Symbol } from "./Symbol";
import { useCaptainDetail } from "./CaptainSettingsPanels";
import { isGlobalCaptainHome, loadCaptainProfiles, type CaptainProfile } from "../lib/captain-profile";
import { captainCan } from "../lib/captain-settings";
import { setCaptainSettingsOpen } from "../lib/create-captain";
import { useMainSlice } from "../views/main/context";

const FIELDS = ["conversations", "messages", "runningTurns", "workspace", "tabHomes"] as const;
const shareTeam = (prev: TeamMember[], next: TeamMember[]) => shareRows(prev, next, (row) => row.id);

/** The captain's right pane. The team is a timeline of requests. A member opens their own page. */
export const CaptainTeamPane = memo(function CaptainTeamPane({
  chatId,
  onShowFiles,
  onCollapse,
  caption,
  beside = false,
}: {
  chatId: string;
  onShowFiles: () => void;
  onCollapse?: () => void;
  caption?: ReactNode;
  /** The captain's chat sits beside this pane. */
  beside?: boolean;
}) {
  const { conversations, messages, runningTurns, workspace, tabHomes } = useMainSlice(FIELDS);
  const pick = useSyncExternalStore(subscribeCaptainMember, captainMemberPick, captainMemberPick);
  const [openId, setOpenId] = useState("");
  const [view, setView] = useState<PaneView>("team");
  const stored = useCaptainRow(chatId);
  const home: string = stored?.home || tabHomes?.[chatId] || workspace || "";
  const managed = Boolean(home) && !isGlobalCaptainHome(home);
  const title: string = (conversations as { id: string; title?: string }[]).find((row) => row.id === chatId)?.title ?? "";
  const loaded = useCaptainDetail(managed ? chatId : "", home, title, true);
  const detail = useShared(loaded.detail);
  const error = loaded.error;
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
  const turns = Object.keys(runningTurns ?? {}).join("\0");
  const listedTeam = useMemo(
    () => teamMembers(conversations as Parameters<typeof teamMembers>[0], chatId, posts, new Set(turns ? turns.split("\0") : [])),
    [conversations, chatId, posts, turns],
  );
  const members = useShared(
    useMemo(() => withLiveTeam(listedTeam, live, new Set(approvals.map((row) => row.member_id))), [listedTeam, live, approvals]),
    shareTeam,
  );
  const open = members.find((member) => member.id === openId) ?? null;
  const openApprovals = useShared(useMemo(() => approvals.filter((row) => row.member_id === openId), [approvals, openId]));
  // Stepping follows the timeline's order.
  const order = useRef<string[]>([]);
  const keepOrder = useCallback((ids: string[]) => {
    order.current = ids;
  }, []);
  const opened = Boolean(open);
  const listed = useMemo(() => {
    if (!opened) return members;
    const rank = new Map(order.current.map((id, i) => [id, i]));
    return [...members].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  }, [members, opened]);
  const at = open ? listed.indexOf(open) : -1;
  const step = (by: number) => {
    const next = listed[at + by];
    if (next) setOpenId(next.id);
  };
  const openSettings = useStableCallback(() => {
    const profile: CaptainProfile = loadCaptainProfiles().find((row) => row.id === chatId) ?? {
      id: chatId,
      name: title || "Captain",
      project: managed ? home : "",
      avatar: "wave",
      color: "blue",
      seed: 0,
    };
    setCaptainSettingsOpen({ ...profile });
  });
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
          <span className="truncate pl-3.5 text-[12px] text-muted" data-tauri-drag-region>
            {stored?.child ? "Child captain" : "Captain"}
          </span>
        )}
        <span className="min-w-0 flex-1" data-tauri-drag-region />
        <PaneTools onSettings={openSettings} onShowFiles={onShowFiles} onCollapse={onCollapse} />
        {caption}
      </div>
      <div className="relative flex min-h-0 flex-1 rounded-tl-[12px] rounded-tr-[12px] border border-line/35 bg-canvas">
        {/* Hidden behind a member's page, the timeline keeps its state and stops updating. */}
        <Activity mode={open ? "hidden" : "visible"}>
          <StoryPane
            key={chatId}
            chatId={chatId}
            home={home}
            title={title}
            managed={managed}
            stored={stored}
            detail={detail}
            error={error}
            view={view}
            onView={setView}
            messages={messages}
            posts={posts}
            members={members}
            live={live}
            approvals={approvals}
            running={Boolean(runningTurns?.[chatId])}
            beside={beside}
            onOpen={setOpenId}
            onOrder={keepOrder}
          />
        </Activity>
        {open ? (
          <div className="absolute inset-0 flex min-h-0 min-w-0 overflow-hidden rounded-tl-[11px] rounded-tr-[11px] bg-canvas">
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
        ) : null}
      </div>
    </aside>
  );
});

const TOOL = "flex size-7 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-wash hover:text-ink";

const PaneTools = memo(function PaneTools({ onSettings, onShowFiles, onCollapse }: { onSettings: () => void; onShowFiles: () => void; onCollapse?: () => void }) {
  return (
    <>
      <button type="button" aria-label="Captain settings" title="Captain settings" onClick={onSettings} className={TOOL}>
        <Symbol name="gearshape" className="size-3.5" weight="regular" />
      </button>
      <button type="button" aria-label="Show files" title="Show files" onClick={onShowFiles} className={TOOL}>
        <Symbol name="pane.files" className="size-3.5" weight="regular" />
      </button>
      {onCollapse ? (
        <button type="button" aria-label="Hide sidebar" title="Hide sidebar" onClick={onCollapse} className={TOOL}>
          <Symbol name="sidebar.right" className="size-3.5" weight="regular" />
        </button>
      ) : null}
    </>
  );
});
