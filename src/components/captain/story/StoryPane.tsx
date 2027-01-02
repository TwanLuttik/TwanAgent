import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useCaptainStories } from "../../../hooks/useCaptainStories";
import { useCaptainSelect, useShared } from "../../../hooks/useCaptainSelect";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { useKeptScroll, useScrolledPast } from "../../../hooks/useStoryPane";
import type { ChannelItem, TeamMember } from "../../../lib/captain";
import { revealInChat } from "../../../lib/captain-link";
import { captainCan, type CaptainApproval, type CaptainDetail, type LiveCaptainMember, type StoredCaptain } from "../../../lib/captain-settings";
import { storyOrder, weekActivity, type WeekDay } from "../../../lib/captain-story-view";
import { captainRecord, messageCaptainMember, stopCaptain } from "../../../lib/captain-store";
import type { ChatMessage } from "../../../lib/chat-types";
import { setCaptainSettingsOpen } from "../../../lib/create-captain";
import { selectChatTab } from "../../../lib/editor";
import { useMainSlice } from "../../../views/main/context";
import { useCaptainProfile } from "../../CaptainChannel";
import { Failure } from "../../CaptainSettingsPanels";
import { ListSkeleton } from "../../Skeleton";
import { RoutineAgenda } from "./RoutineAgenda";
import { MemoryTimeline } from "./MemoryTimeline";
import { StoryCtx, StoryShellCtx, type StoryActions } from "./StoryBits";
import { StoryDock, type PaneView, type Search } from "./StoryDock";
import { SlimHero, StopAll, StoryHero, tintOf } from "./StoryHero";
import { StorySearch } from "./StorySearch";
import { StoryTimeline, type Target } from "./StoryTimeline";
import "./story.css";

const NONE = [] as const;
const ACTIONS = ["send", "answerShell", "openSidebarChat", "setEditor", "blurBrowser", "closeOverlays"] as const;

export const StoryPane = memo(function StoryPane({ chatId, home, title, managed, stored, detail, error, view, onView, messages, posts, members, live, approvals, running, beside = false, onOpen, onOrder }: {
  chatId: string;
  home: string;
  title: string;
  managed: boolean;
  stored: StoredCaptain | undefined;
  detail: CaptainDetail | null;
  error: string;
  view: PaneView;
  onView: (view: PaneView) => void;
  messages: ChatMessage[];
  posts: ChannelItem[];
  members: TeamMember[];
  live: LiveCaptainMember[];
  approvals: CaptainApproval[];
  running: boolean;
  beside?: boolean;
  onOpen: (id: string) => void;
  onOrder: (ids: string[]) => void;
}) {
  const main = useMainSlice(NONE, ACTIONS);
  const profile = useCaptainProfile(chatId, title, home);
  const { views, loading, items, asking, shell, scope, linked, summaries } = useCaptainStories({ chatId, home, stored, messages, posts, members, live, approvals, running });
  const [search, setSearch] = useState<Search>(null);
  const [target, setTarget] = useState<Target>(null);
  const [picked, setPicked] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const query = search?.trim() ?? "";
  const shown: PaneView = managed ? view : "team";
  useKeptScroll(scroller, `${shown}:${Boolean(query)}`);
  const away = useScrolledPast(scroller, 72, `${shown}:${Boolean(query)}`);

  const canJump = linked || beside;
  const remote = Boolean(stored?.remote);
  const direct = managed && captainCan(stored, "member_message");
  const showChat = useStableCallback(() => {
    main.closeOverlays();
    main.blurBrowser();
    main.setEditor((prev: Parameters<typeof selectChatTab>[0]) => (prev.focus === "chat" ? prev : selectChatTab(prev)));
  });
  const actions = useMemo<StoryActions>(() => ({
    chatId,
    home,
    remote,
    scope,
    openMember: onOpen,
    openCaptain: (id) => {
      const row = captainRecord(id);
      if (row?.home) void main.openSidebarChat(row.home, id);
    },
    jump: canJump ? (key) => { showChat(); requestAnimationFrame(() => revealInChat(chatId, key)); } : undefined,
    messageMember: direct ? (id, text) => messageCaptainMember(chatId, id, text, home) : undefined,
    send: managed && !asking ? (text) => { showChat(); void main.send(chatId, text); } : undefined,
    answerShell: (allow, id) => main.answerShell(allow, id),
    // Main actions keep one identity.
  }), [chatId, home, remote, scope, onOpen, canJump, direct, managed, asking, showChat]);

  const openSettings = useStableCallback(() => setCaptainSettingsOpen({ ...profile }));
  const stop = useStableCallback(() => void stopCaptain(chatId).catch(() => undefined));
  const working = Boolean(stored?.busy) || live.length > 0;
  const week = useShared(useMemo(() => weekActivity(views), [views]));
  const onDay = useStableCallback((day: WeekDay) => {
    setPicked(day.day);
    setTarget((t) => ({ key: day.target, n: (t?.n ?? 0) + 1 }));
  });
  const pick = useStableCallback((next: PaneView) => {
    setTarget(null);
    setPicked(0);
    onView(next);
  });
  const find = useStableCallback((next: Search) => {
    if (next !== null) setTarget(null);
    setSearch(next);
  });
  const order = useMemo(() => storyOrder(views), [views]);
  useEffect(() => onOrder(order), [order, onOrder]);
  const needs = useCaptainSelect((board) => board.captains.some((c) => c.id === chatId && c.needs_you));
  const alert = approvals.length || shell || needs ? "warn" : live.length ? "live" : "";

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const el = event.target as HTMLElement;
    if (event.defaultPrevented || !event.currentTarget.contains(el)) return;
    const typing = el.closest("input, textarea, select, [contenteditable]");
    if ((event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) || (event.key === "f" && (event.metaKey || event.ctrlKey) && !event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (search === null) find("");
      else event.currentTarget.querySelector<HTMLInputElement>("[role=search] input")?.focus();
    } else if (event.key === "Escape" && search !== null && !typing) {
      event.preventDefault();
      find(null);
    }
  };

  const tint = useMemo(() => tintOf(profile), [profile]);
  const head = useMemo(() => ({ profile, working, onSettings: openSettings }), [profile, working, openSettings]);
  const job = detail ? detail.captain.settings.job : managed ? (stored?.settings.job ?? null) : null;
  const pending = error ? <div className="story-body py-2"><Failure text={error} /></div> : <ListSkeleton label="Loading" className="story-body py-1" />;
  const dock = useCallback((extra?: ReactNode) => <StoryDock view={shown} tabs={managed} alert={alert} search={search} onView={pick} onSearch={find}>{extra}</StoryDock>, [shown, managed, alert, search, pick, find]);
  const stopAll = useMemo(() => (working ? <StopAll onStop={stop} /> : null), [working, stop]);
  const timeline = loading ? <ListSkeleton label="Loading team" rows={5} className="py-1" /> : <StoryTimeline chatId={chatId} home={home} views={views} query={query} summaries={summaries} target={target} scroller={scroller} />;

  return (
    <StoryCtx value={actions}>
      <StoryShellCtx value={shell}>
        <div className="story-pane @container/story relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-tl-[11px] rounded-tr-[11px]" style={tint} onKeyDown={keys}>
          {query ? (
            <>
              <div ref={scroller} key="search" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 pb-20">
                <StorySearch chatId={chatId} query={query} detail={managed ? detail : null} first={shown} views={views} items={items} team={timeline} />
              </div>
              {dock()}
            </>
          ) : shown === "team" ? (
            <>
              <div className="story-slim" data-on={away ? "" : undefined} inert={!away || undefined}>
                <SlimHero {...head}>{stopAll}</SlimHero>
              </div>
              <div ref={scroller} key="team" role={managed ? "tabpanel" : undefined} aria-label="Team" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-20">
                <StoryHero {...head} job={job} away={away} week={views.length ? week : null} picked={picked} onDay={onDay} onStop={working ? stop : undefined} />
                <div className="story-body pt-1.5">{timeline}</div>
              </div>
              {dock()}
            </>
          ) : !detail ? (
            <>
              <div className="story-glow"><SlimHero {...head} /></div>
              <div className="min-h-0 flex-1">{pending}</div>
              {dock()}
            </>
          ) : shown === "routines" ? (
            <RoutineAgenda id={chatId} routines={detail.routines} remote={detail.captain.remote} head={head} dock={dock()} />
          ) : (
            <MemoryTimeline id={chatId} memories={detail.memories} items={items} head={head} dock={dock} />
          )}
        </div>
      </StoryShellCtx>
    </StoryCtx>
  );
});
