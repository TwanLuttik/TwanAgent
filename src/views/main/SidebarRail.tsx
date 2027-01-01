import { AnimatePresence } from "motion/react";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { ChatLogo } from "../../components/ConversationList";
import { GridLoader } from "../../components/GridLoader";
import { RailSkeleton } from "../../components/Skeleton";
import { PortsPill } from "../../components/PortsPill";
import { useProjectLogo } from "../../components/ProjectMark";
import { RunningElapsed } from "../../components/RunningElapsed";
import { Symbol } from "../../components/Symbol";
import { useTurnActivity } from "../../hooks/useLiveTurns";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isSameProject, threadOpenPath, type ProjectChatGroup, type SidebarThread } from "../../lib/all-projects";
import type { CaptainIcon } from "../../lib/captain-profile";
import { conversationActivityLabel, projectKey } from "../../lib/core";
import { fileRefreshRevision, subscribeFileRefresh } from "../../lib/file-structure";
import { OPEN_COMMAND_PALETTE_EVENT } from "../../lib/hotkeys";
import { loadConversation } from "../../lib/prefs";
import { useProjectGroups } from "../../lib/project-groups";
import { formatRelativeAge } from "../../lib/relative-time";
import { railInitials, railOrder, railProjects, railStatus, railSummary, type RailProject, type RailStatus } from "../../lib/sidebar-rail";
import type { GitWorktree } from "../../lib/tauri";
import { tip } from "../../lib/tooltip";
import type { RunningTurn } from "../../lib/turn";
import { useAppUpdate } from "../../lib/update-store";
import { useSidebar } from "./context";
import { RailCard } from "./RailCard";

export const RAIL_WIDTH = 52;
const RECENT = "recent";
const LIST_LIMIT = 12;

type Anchor = { top: number };
type RailCaptain = CaptainIcon & { badge: string; /** Child captains folded into this one. */ family?: readonly string[] };

/** The collapsed sidebar. Projects get their own marks, and resting on one shows its chats. */
const RailPorts = memo(PortsPill);

export const SidebarRail = memo(function SidebarRail({
  projects,
  threads,
  recent,
  worktrees,
  favorites,
  captains,
  onExpand,
  onUsage,
  onDocs,
  onSettings,
}: {
  projects: ProjectChatGroup[];
  threads: readonly SidebarThread[];
  recent: readonly SidebarThread[];
  worktrees: Record<string, GitWorktree[]>;
  favorites: readonly string[];
  captains: readonly RailCaptain[];
  onExpand: (filter?: string) => void;
  onUsage: () => void;
  onDocs: () => void;
  onSettings: () => void;
}) {
  const {
    activeId,
    runningTurns,
    unseenFinished,
    workspace,
    sidebarReady,
    projectSettings,
    showUsage,
    showDocs,
    showSettings,
    openSidebarChat,
    openProjectFromSidebar,
    startNewChat,
  } = useSidebar();
  const { update } = useAppUpdate();
  const groups = useProjectGroups();
  const refresh = useSyncExternalStore(subscribeFileRefresh, fileRefreshRevision, fileRefreshRevision);
  const items = useMemo(
    () => railProjects(projects, groups, threads, Object.values(worktrees), favorites),
    [projects, groups, threads, worktrees, favorites],
  );
  // Initials follow the stored order, so starring a project keeps its letters.
  const names = projects.map((row) => `${projectKey(row.path)}\t${row.name || row.path}`).join("\n");
  const initials = useMemo(() => {
    const rows = names.split("\n").map((line) => line.split("\t"));
    const made = railInitials(rows.map(([, name]) => name ?? ""));
    return new Map(rows.map(([key], index) => [key, made[index]]));
  }, [names]);
  const initialsOf = (item: RailProject) => initials.get(item.key) ?? item.initials;

  const [card, setCard] = useState<({ key: string } & Anchor) | null>(null);
  const timer = useRef(0);
  const cardRef = useRef(card);
  cardRef.current = card;
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!card) return;
    const close = () => setCard(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [card]);

  const later = (ms: number, run: () => void) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(run, ms);
  };
  const hold = () => window.clearTimeout(timer.current);
  const dismiss = () => {
    hold();
    setCard(null);
  };
  const release = () => later(220, () => setCard(null));
  const anchorOf = (node: HTMLElement): Anchor => {
    const box = node.getBoundingClientRect();
    return { top: box.top };
  };
  const enterCard = useStableCallback((key: string, node: HTMLElement) => {
    const at = anchorOf(node);
    if (cardRef.current?.key === key) hold();
    // The wait on a neighbour lets the pointer cut across to the open card.
    else later(cardRef.current ? 110 : 160, () => setCard({ key, ...at }));
  });
  const leaveCard = useStableCallback(release);
  const dropCard = useStableCallback(dismiss);
  const openCaptain = useStableCallback((captain: RailCaptain) => {
    dismiss();
    void openSidebarChat(captain.path, captain.id);
  });
  const cardHover = (key: string) => ({
    onMouseEnter: (event: { currentTarget: HTMLElement }) => enterCard(key, event.currentTarget),
    onMouseLeave: release,
  });
  const act = (run: () => void) => () => {
    dismiss();
    run();
  };

  const action = (label: string, icon: string, run: () => void, options: { keys?: string; on?: boolean; raised?: boolean } = {}) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={options.on}
      {...tip(label, { keys: options.keys })}
      onClick={act(run)}
      onMouseEnter={dismiss}
      className={`relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[11px] transition-colors duration-150 ${
        options.on
          ? "bg-wash-strong text-ink"
          : options.raised
            ? "rail-raised bg-wash-strong text-ink hover:bg-accent hover:text-on-accent"
            : "text-muted hover:bg-wash hover:text-ink"
      }`}
    >
      <Symbol name={icon} className="size-[17px]" />
    </button>
  );

  const busy = railOrder(recent, runningTurns, unseenFinished);
  const overall = railStatus(recent, runningTurns, unseenFinished);
  const here = (item: RailProject) => !projectSettings && item.scope.some((path) => isSameProject(path, workspace));

  /** Go back to the chat last open in this project. The project already open keeps its list up. */
  function openProject(item: RailProject, at: Anchor) {
    const saved = loadConversation(item.path);
    const target =
      (here(item) ? undefined : item.threads.find((row) => unseenFinished.has(row.id) && !(row.id in runningTurns))) ??
      item.threads.find((row) => row.id === saved && isSameProject(row.path, item.path)) ??
      railOrder(item.threads, runningTurns, unseenFinished)[0];
    if ((here(item) && activeId) || (!target && isSameProject(item.path, workspace))) {
      hold();
      setCard({ key: item.path, ...at });
      return;
    }
    dismiss();
    if (target) void openSidebarChat(threadOpenPath(target, workspace), target.id);
    else void openProjectFromSidebar(item.path);
  }
  const pickProject = useStableCallback((item: RailProject, node: HTMLElement) => openProject(item, anchorOf(node)));

  const opened = card && card.key !== RECENT ? items.find((item) => item.path === card.key) : undefined;
  const list = opened ? railOrder(opened.threads, runningTurns, unseenFinished) : busy;

  return (
    <nav aria-label="Collapsed sidebar" data-tip-group="right" className="absolute inset-y-0 left-0 z-30 flex flex-col items-center" style={{ width: RAIL_WIDTH }}>
      <div className="h-12 w-full shrink-0" data-tauri-drag-region />
      <div className="flex shrink-0 flex-col items-center gap-1">
        {action("New chat", "rail.compose", () => void startNewChat(), { keys: "mod+N", raised: true })}
        {action("Search", "magnifyingglass", () => window.dispatchEvent(new Event(OPEN_COMMAND_PALETTE_EVENT)), { keys: "mod+K" })}
        <button
          type="button"
          aria-label="Recent chats"
          aria-expanded={card?.key === RECENT}
          {...cardHover(RECENT)}
          onClick={(event) => {
            hold();
            const at = anchorOf(event.currentTarget);
            setCard({ key: RECENT, ...at });
          }}
          className={`relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[11px] transition-colors duration-150 ${
            card?.key === RECENT ? "bg-wash text-ink" : "text-muted hover:bg-wash hover:text-ink"
          }`}
        >
          <Symbol name="rail.chats" className="size-[17px]" />
          <StatusDot status={overall} />
        </button>
      </div>

      <span aria-hidden className="my-2.5 h-px w-6 shrink-0 bg-ink/10" />

      <div className="rail-scroll no-scrollbar flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-x-hidden overflow-y-auto pt-1.5 pb-4">
        {captains.map((captain) => (
          <RailCaptainSlot
            key={captain.id}
            captain={captain}
            current={(captain.id === activeId || Boolean(captain.family?.includes(activeId))) && !projectSettings}
            onOpen={openCaptain}
            onEnter={dropCard}
          />
        ))}
        {captains.length && items.length ? <span aria-hidden className="my-0.5 h-px w-6 shrink-0 bg-ink/10" /> : null}
        {sidebarReady
          ? items.map((item, index) => {
              const current = here(item);
              const status = railStatus(item.threads, runningTurns, unseenFinished);
              const firstOther = index > 0 && !item.favorite && items[index - 1].favorite;
              return (
                <div key={projectKey(item.path)} className="contents">
                  {firstOther ? <span aria-hidden className="my-0.5 h-px w-6 shrink-0 bg-ink/10" /> : null}
                  <RailProjectSlot
                    item={item}
                    current={current}
                    lit={current || card?.key === item.path}
                    running={status.running}
                    unseen={status.unseen}
                    initials={initialsOf(item)}
                    refresh={refresh}
                    onEnter={enterCard}
                    onLeave={leaveCard}
                    onOpen={pickProject}
                  />
                </div>
              );
            })
          : <RailSkeleton />}
      </div>

      <div className="mb-2 flex shrink-0 flex-col items-center gap-0.5">
        {update ? action("Update available", "arrow.down.to.line", () => onExpand(), { on: true }) : null}
        <RailPorts variant="rail" />
        {action("Usage", "chart.xyaxis.line", onUsage, { on: showUsage })}
        {action("Docs", "book", onDocs, { on: showDocs })}
        {action("Settings", "gearshape", onSettings, { keys: "mod+,", on: showSettings })}
      </div>

      {createPortal(
        <AnimatePresence>
          {card && (opened || card.key === RECENT) ? (
            <RailCard key="card" id={card.key} anchor={card.top} left={RAIL_WIDTH + 2} label={opened?.name ?? "Recent chats"} onEnter={hold} onLeave={release}>
              <div className="flex shrink-0 items-center gap-3 px-3.5 pt-3 pb-2.5">
                {opened ? (
                  <span className="flex size-8 shrink-0">
                    <Tile path={opened.path} group={opened.group} remote={opened.remote} initials={initialsOf(opened)} refresh={refresh} />
                  </span>
                ) : null}
                <div className="min-w-0 flex-1">
                  <p className="m-0 flex items-center gap-1.5 text-[13px] leading-[1.3] font-medium text-ink">
                    <span className="truncate">{opened?.name ?? "Recent chats"}</span>
                    {opened?.favorite ? <Symbol name="star.fill" className="size-3 shrink-0 text-warn" /> : null}
                  </p>
                  <p className="m-0 truncate pt-px text-[11px] leading-[1.35] text-muted">
                    {railWhere(opened)}
                    {opened ? railSummary(list.length, railStatus(list, runningTurns, unseenFinished)) : railSummary(list.length, overall)}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={opened ? `New chat in ${opened.name}` : "New chat"}
                  {...tip("New chat", { keys: opened ? undefined : "mod+N", side: "top" })}
                  onClick={act(() => void startNewChat("chat", opened?.path ?? ""))}
                  className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[10px] bg-wash text-ink/80 hover:bg-wash-strong hover:text-ink"
                >
                  <Symbol name="rail.compose" className="size-4" />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto border-t border-ink/8 p-1.5">
                {list.length ? (
                  list.slice(0, LIST_LIMIT).map((row) => {
                    const path = threadOpenPath(row, workspace);
                    return (
                      <RailChat
                        key={`${row.path}:${row.id}`}
                        thread={row}
                        current={!projectSettings && row.id === activeId && isSameProject(path, workspace)}
                        turns={row.id in runningTurns ? runningTurns : undefined}
                        unseen={unseenFinished.has(row.id)}
                        showProject={!opened || opened.group}
                        onOpen={act(() => void openSidebarChat(path, row.id))}
                      />
                    );
                  })
                ) : (
                  <p className="m-0 px-3 py-5 text-center text-[12px] text-muted">{opened ? "Start the first chat in this project." : "No recent chats."}</p>
                )}
              </div>
              {list.length > LIST_LIMIT || !opened ? (
                <div className="shrink-0 border-t border-ink/8 p-2">
                  <button
                    type="button"
                    onClick={act(() => onExpand(opened && !opened.group ? opened.path : ""))}
                    className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-[max(0px,calc(18px*var(--ui-radius)-8px))] px-2.5 text-[12px] text-muted hover:bg-wash hover:text-ink"
                  >
                    <Symbol name="sidebar.left" className="size-3.5 shrink-0" />
                    <span className="flex-1 text-left">{list.length > LIST_LIMIT ? `Show all ${list.length} in sidebar` : "Open sidebar"}</span>
                  </button>
                </div>
              ) : null}
            </RailCard>
          ) : null}
        </AnimatePresence>,
        document.body,
      )}
    </nav>
  );
});

const RailCaptainSlot = memo(function RailCaptainSlot({
  captain,
  current,
  onOpen,
  onEnter,
}: {
  captain: RailCaptain;
  current: boolean;
  onOpen: (captain: RailCaptain) => void;
  onEnter: () => void;
}) {
  const label = captain.badge ? `${captain.name} · ${captain.badge}` : captain.name;
  return (
    <RailSlot current={current}>
      <button
        type="button"
        aria-label={label}
        aria-current={current ? "true" : undefined}
        onClick={() => onOpen(captain)}
        {...tip(captain.name, { detail: captain.badge })}
        onMouseEnter={onEnter}
        className="relative flex size-8 cursor-pointer rounded-full"
      >
        <CaptainAvatar color={captain.color} seed={captain.seed} still={!current && !captain.badge} className="size-8 [image-rendering:pixelated]" />
        {captain.badge ? (
          <span aria-hidden className={`absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-sidebar ${captain.badge === "needs you" ? "bg-warn" : captain.badge === "unread" ? "bg-accent" : "animate-pulse bg-ok"}`} />
        ) : null}
      </button>
    </RailSlot>
  );
});

const RailProjectSlot = memo(function RailProjectSlot({
  item,
  current,
  lit,
  running,
  unseen,
  initials,
  refresh,
  onEnter,
  onLeave,
  onOpen,
}: {
  item: RailProject;
  current: boolean;
  lit: boolean;
  running: number;
  unseen: number;
  initials: string;
  refresh: number;
  onEnter: (key: string, node: HTMLElement) => void;
  onLeave: () => void;
  onOpen: (item: RailProject, node: HTMLElement) => void;
}) {
  const status = { running, unseen };
  return (
    <RailSlot current={current}>
      <button
        type="button"
        aria-label={`${item.name}, ${railSummary(item.threads.length, status)}`}
        aria-current={current ? "true" : undefined}
        onMouseEnter={(event) => onEnter(item.path, event.currentTarget)}
        onMouseLeave={onLeave}
        onClick={(event) => onOpen(item, event.currentTarget)}
        className={`rail-item relative flex size-8 cursor-pointer rounded-[10px] ${lit ? "rail-item-on" : ""}`}
      >
        <Tile path={item.path} group={item.group} remote={item.remote} initials={initials} refresh={refresh} />
        {item.group || item.remote ? (
          <span aria-hidden className="absolute -right-1 -bottom-1 flex size-[15px] items-center justify-center rounded-full bg-sidebar text-muted">
            <Symbol name={item.group ? "rectangle.stack" : "server.rack"} className="size-2.5" />
          </span>
        ) : null}
        <StatusDot status={status} corner />
      </button>
    </RailSlot>
  );
});

function railWhere(item: RailProject | undefined): string {
  if (!item) return "";
  if (item.missing) return "Folder missing · ";
  if (item.group) return "Group · ";
  const where = item.server || (item.remote ? "Server" : "");
  return where ? `${where} · ` : "";
}

function RailSlot({ current, children }: { current: boolean; children: ReactNode }) {
  return (
    <div className="relative flex w-full shrink-0 justify-center">
      <span aria-hidden className={`absolute top-1/2 left-0 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-ink transition-opacity duration-150 ${current ? "opacity-100" : "opacity-0"}`} />
      {children}
    </div>
  );
}

function StatusDot({ status, corner = false }: { status: RailStatus; corner?: boolean }) {
  const count = status.running || status.unseen;
  if (!count) return null;
  return (
    <span
      aria-hidden
      className={`absolute flex ${count > 1 ? "h-3.5 min-w-3.5 px-[3px]" : "m-0.5 size-2.5"} items-center justify-center rounded-full text-[9px] leading-none font-bold text-black/80 tabular-nums ring-2 ring-sidebar ${
        corner ? "-top-1 -right-1" : "top-0.5 right-0.5"
      } ${status.running ? "bg-ok motion-safe:animate-pulse" : "bg-warn"}`}
    >
      {count > 9 ? "9+" : count > 1 ? count : null}
    </span>
  );
}

const Tile = memo(function Tile({ path, group, remote, initials, refresh }: { path: string; group: boolean; remote: boolean; initials: string; refresh: number }) {
  const logo = useProjectLogo(group ? "" : path, remote, refresh);
  const [failed, setFailed] = useState("");
  if (logo && failed !== logo) {
    return (
      <span className="rail-tile rail-tile-logo">
        <img src={logo} alt="" draggable={false} onError={() => setFailed(logo)} className="size-full object-contain p-[5px]" />
      </span>
    );
  }
  return (
    <span aria-hidden className="rail-tile">
      {initials}
    </span>
  );
});

function RailChat({
  thread,
  current,
  turns,
  unseen,
  showProject,
  onOpen,
}: {
  thread: SidebarThread;
  current: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  unseen: boolean;
  showProject: boolean;
  onOpen: () => void;
}) {
  const turn = turns?.[thread.id];
  const live = useTurnActivity(turns, thread.id, true);
  const fresh = unseen && !turn;
  const detail = turn ? conversationActivityLabel(live) || "Running" : (showProject && thread.project) || thread.preview;
  return (
    <button
      type="button"
      aria-current={current ? "true" : undefined}
      onClick={onOpen}
      className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left transition-colors duration-100 ${current ? "bg-wash-strong" : "hover:bg-wash"}`}
    >
      <ChatLogo model={thread.model} modelsUsed={thread.modelsUsed} />
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-[13px] leading-[1.3] ${current || fresh || turn ? "font-medium text-ink" : "text-ink/90"}`}>{thread.title || "New chat"}</span>
        {detail || thread.branch ? (
          <span className="flex min-w-0 items-center gap-1.5 pt-0.5 text-[11px] leading-[1.35] text-muted">
            {thread.branch ? (
              <span className="flex max-w-[45%] shrink-0 items-center gap-0.5 text-ok/80">
                <Symbol name="arrow.triangle.branch" className="size-3 shrink-0" />
                <span className="truncate">{thread.branch}</span>
              </span>
            ) : null}
            <span className="truncate">{detail}</span>
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted tabular-nums">
        {turn ? (
          <>
            <GridLoader label="Running" />
            <RunningElapsed startedAt={turn.startedAt} className="text-ink/70" />
          </>
        ) : (
          <>
            {fresh ? <span className="size-1.5 rounded-full bg-warn" role="img" aria-label="Unseen reply" /> : null}
            {formatRelativeAge(thread.updatedAt)}
          </>
        )}
      </span>
    </button>
  );
}
