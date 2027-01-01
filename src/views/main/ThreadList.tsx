import { memo, useEffect, useRef, useState } from "react";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { AnchoredMenu, MenuItem, MenuSeparator } from "../../components/ContextMenu";
import { ChatLogo } from "../../components/ConversationList";
import { GridLoader } from "../../components/GridLoader";
import { useTurnActivity } from "../../hooks/useLiveTurns";
import { useProjectLogo } from "../../components/ProjectMark";
import { RiseSwap } from "../../components/RiseSwap";
import { RunningElapsed } from "../../components/RunningElapsed";
import { MachineHover } from "../../components/projects/MachineHover";
import { Symbol } from "../../components/Symbol";
import { isSameProject, threadOpenPath, type SidebarThread } from "../../lib/all-projects";
import { conversationActivityLabel, sidebarActivityIcon, sidebarActivityText } from "../../lib/core";
import { formatRelativeAge, relativeAgeTickMs } from "../../lib/relative-time";
import { isProviderRetryStatus, type RunningTurn } from "../../lib/turn";

const FADE = "transition-colors duration-150 ease-out motion-reduce:transition-none";


/** Flat thread list. The project is a label, not a folder. */
export const ThreadList = memo(function ThreadList({
  threads,
  activeId,
  openingId,
  workspace,
  runningTurns,
  unseenIds,
  dimmed,
  emptyLabel = "No threads yet.",
  faded = false,
  onOpen,
  onArchive,
  onDelete,
  placement = "active",
  stayingIds,
  onMove,
  onStay,
}: {
  threads: readonly SidebarThread[];
  activeId: string;
  openingId: string;
  workspace: string;
  runningTurns: Readonly<Record<string, RunningTurn>>;
  unseenIds: ReadonlySet<string>;
  dimmed: boolean;
  emptyLabel?: string;
  /** Past rows stay dim until the pointer is on that row. */
  faded?: boolean;
  onOpen: (path: string, id: string) => void;
  onArchive: (path: string, id: string) => void;
  onDelete: (path: string, id: string) => void;
  /** Past chats sit under the recent ones. The menu label follows that. */
  placement?: "active" | "past";
  stayingIds?: ReadonlySet<string>;
  onMove?: (id: string, to: "active" | "past") => void;
  onStay?: (id: string, on: boolean) => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [menu, setMenu] = useState<{ x: number; y: number; thread: SidebarThread } | null>(null);
  const ageKey = threads.map((row) => row.updatedAt).join("\n");

  useEffect(() => {
    let timer = 0;
    const arm = () => {
      const now = Date.now();
      setNowMs((prev) => (Math.abs(now - prev) < 500 ? prev : now));
      let wait = 60_000;
      for (const row of threads) {
        if (row.id in runningTurns) continue;
        wait = Math.min(wait, relativeAgeTickMs(row.updatedAt, now));
      }
      timer = window.setTimeout(arm, wait);
    };
    arm();
    return () => window.clearTimeout(timer);
    // The joined timestamps are the clock input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ageKey, runningTurns]);

  useEffect(() => {
    if (!menu) return;
    function close() {
      setMenu(null);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenu(null);
    }
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const handlers = { onOpen, openMenu: (x: number, y: number, thread: SidebarThread) => setMenu({ x, y, thread }) };
  const actions = useRef(handlers);
  actions.current = handlers;

  if (!threads.length) {
    return <p className="px-3 py-2 text-[13px] text-muted">{emptyLabel}</p>;
  }

  return (
    <div className="flex flex-col gap-0.5" role="list">
      {threads.map((thread) => {
        const openPath = threadOpenPath(thread, workspace);
        const here = isSameProject(openPath, workspace);
        const running = thread.id in runningTurns || (openingId === thread.id && here);
        return (
          <ThreadRow
            key={`${thread.path}:${thread.id}`}
            thread={thread}
            openPath={openPath}
            running={running}
            unseen={!running && unseenIds.has(thread.id)}
            current={!dimmed && thread.id === activeId && here}
            held={menu?.thread.id === thread.id && menu.thread.path === thread.path}
            turns={thread.id in runningTurns ? runningTurns : undefined}
            age={formatRelativeAge(thread.updatedAt, nowMs)}
            faded={faded}
            actions={actions}
          />
        );
      })}
      {menu ? (
        <ThreadMenu
          x={menu.x}
          y={menu.y}
          id={menu.thread.id}
          placement={placement}
          staying={stayingIds?.has(menu.thread.id) ?? false}
          onMove={
            onMove
              ? () => {
                  onMove(menu.thread.id, placement === "past" ? "active" : "past");
                  setMenu(null);
                }
              : undefined
          }
          onStay={
            onStay
              ? () => {
                  onStay(menu.thread.id, !(stayingIds?.has(menu.thread.id) ?? false));
                  setMenu(null);
                }
              : undefined
          }
          onArchive={() => {
            onArchive(menu.thread.path, menu.thread.id);
            setMenu(null);
          }}
          onDelete={() => {
            onDelete(menu.thread.path, menu.thread.id);
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  );
});

type ThreadActions = { current: { onOpen: (path: string, id: string) => void; openMenu: (x: number, y: number, thread: SidebarThread) => void } };

type ThreadRowProps = {
  thread: SidebarThread;
  openPath: string;
  running: boolean;
  unseen: boolean;
  current: boolean;
  held: boolean;
  /** Set only while this chat has a turn. */
  turns?: Readonly<Record<string, RunningTurn>>;
  age: string;
  faded: boolean;
  actions: ThreadActions;
};

/** The list is rebuilt on every refresh. Compare what the row shows. */
function sameRow(a: ThreadRowProps, b: ThreadRowProps): boolean {
  for (const key of Object.keys(a) as (keyof ThreadRowProps)[]) {
    if (key !== "thread" && a[key] !== b[key]) return false;
  }
  return a.thread === b.thread || JSON.stringify(a.thread) === JSON.stringify(b.thread);
}

/** One chat. A new step in its turn renders this row alone. */
const ThreadRow = memo(function ThreadRow({ thread, openPath, running, unseen, current, held, turns, age, faded, actions }: ThreadRowProps) {
  const turn = turns?.[thread.id];
  const live = useTurnActivity(turns, thread.id, true);
  const activity = turn ? conversationActivityLabel(live) : "";
  const place = threadPlace(thread, activity);
  const lit = current || unseen || running || held;
  const updated = Date.parse(thread.updatedAt);
  return (
    <button
      type="button"
      role="listitem"
      aria-current={current ? "true" : undefined}
      onClick={() => actions.current.onOpen(openPath, thread.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        actions.current.openMenu(event.clientX, event.clientY, thread);
      }}
      className={`group/thread relative flex w-full min-w-0 cursor-pointer items-start rounded-[8px] px-2 py-1.5 text-left text-ink outline-none transition-[background-color,opacity] duration-150 ease-out hover:z-10 focus-visible:ring-2 focus-visible:ring-accent/30 focus-visible:ring-inset motion-reduce:transition-none ${
        faded && !current && !held ? "opacity-50 hover:opacity-100 focus-visible:opacity-100" : ""
      } ${
        current
          ? "bg-select"
          : unseen
            ? `bg-linear-to-r from-warn/[0.18] to-warn/[0.06] ${
                held ? "bg-warn/10" : "hover:bg-warn/10"
              }`
            : held
              ? "bg-wash"
              : "hover:bg-wash"
      }`}
    >
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          {thread.kind === "captain" ? (
            <CaptainAvatar still className="size-5 shrink-0 [image-rendering:pixelated]" />
          ) : (
            <ChatLogo model={thread.model} modelsUsed={thread.modelsUsed} />
          )}
          <span
            title={thread.title}
            className={`min-w-0 flex-1 truncate text-[13px] leading-4 ${FADE} ${
              current || unseen ? "font-medium" : ""
            } ${lit ? "text-ink" : "text-ink/85 group-hover/thread:text-ink group-focus-visible/thread:text-ink"}`}
          >
            {thread.title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 pl-1 text-[11px] leading-4 tabular-nums">
            {running ? <GridLoader label={activity || "Running"} /> : null}
            {unseen ? (
              <span
                role="img"
                aria-label="Unseen reply"
                title="Unseen reply"
                className="size-1.5 shrink-0 rounded-full bg-warn ring-[3px] ring-warn/20"
              />
            ) : null}
            {running && turn?.startedAt ? (
              <RunningElapsed startedAt={turn.startedAt} className="text-ink/70" />
            ) : (
              <span
                title={Number.isFinite(updated) ? fullDate(updated) : undefined}
                className={`${FADE} ${
                  unseen ? "pl-0.5 text-[color-mix(in_srgb,var(--color-warn)_80%,var(--color-ink))]" : lit ? "text-muted" : "text-muted/75 group-hover/thread:text-muted"
                }`}
              >
                {age}
              </span>
            )}
          </span>
        </span>
        <span className="mt-0.5 flex h-4 min-w-0 items-center gap-1.5 pl-[26px] text-[11px] leading-4 text-muted">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              title={place}
              className={`flex min-w-0 items-center gap-1 ${
                activity ? `shrink-0 ${thread.branch ? "max-w-[58%]" : "max-w-[45%]"}` : ""
              }`}
            >
              <ProjectGlyph path={thread.path} remote={Boolean(thread.server)} />
              <span className="min-w-0 truncate">{thread.project}</span>
              {thread.branch ? (
                <span className="ml-0.5 flex max-w-[55%] min-w-0 shrink-0 items-center gap-0.5 text-ok/80">
                  <Symbol name="arrow.triangle.branch" className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">{thread.branch}</span>
                </span>
              ) : null}
            </span>
            {activity ? <ThreadActivity activity={activity} title={place} /> : null}
          </span>
          {thread.machine ? (
            <MachineHover
              host={thread.machine.host}
              port={thread.machine.port}
              name={thread.server}
              online={thread.machine.online}
              className={`flex size-4 shrink-0 items-center justify-center ${FADE} ${
                thread.machine.online ? "text-muted hover:text-ink" : "text-err"
              }`}
            >
              <Symbol name="server.rack" className="size-3.5" />
            </MachineHover>
          ) : thread.server ? (
            <span title={thread.server} className="flex size-4 shrink-0 items-center justify-center text-muted">
              <Symbol name="server.rack" className="size-3.5" />
            </span>
          ) : (
            <span
              title="This Mac"
              className={`flex size-4 shrink-0 items-center justify-center ${FADE} ${
                lit ? "text-muted" : "text-muted/45 group-hover/thread:text-muted"
              }`}
            >
              <Symbol name="desktopcomputer" className="size-3.5" />
            </span>
          )}
        </span>
      </span>
    </button>
  );
}, sameRow);

const dates = new Map<number, string>();
function fullDate(ms: number): string {
  let text = dates.get(ms);
  if (text === undefined) {
    if (dates.size > 500) dates.clear();
    text = new Date(ms).toLocaleString();
    dates.set(ms, text);
  }
  return text;
}

const ProjectGlyph = memo(function ProjectGlyph({ path, remote }: { path: string; remote: boolean }) {
  const logo = useProjectLogo(path, remote);
  if (!logo) return null;
  return <img src={logo} alt="" draggable={false} className="size-3 shrink-0 rounded-[2px] object-contain" />;
});

/** What a running chat is doing. The new step rises in as the old one leaves. */
function ThreadActivity({ activity, title }: { activity: string; title: string }) {
  return (
    <span
      title={title}
      className={`grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-hidden ${
        isProviderRetryStatus(activity) ? "text-warn" : "text-ink/80"
      }`}
    >
      <RiseSwap value={activity} className="col-start-1 row-start-1 flex min-w-0 items-center gap-1" render={activityLine} />
    </span>
  );
}

function activityLine(activity: string) {
  return (
    <>
      <Symbol name={sidebarActivityIcon(activity)} className="size-3 shrink-0 opacity-70" />
      <span className="min-w-0 truncate">{sidebarActivityText(activity)}</span>
    </>
  );
}

function threadPlace(thread: SidebarThread, activity: string): string {
  const project = thread.branch ? `${thread.project} · ${thread.branch}` : thread.project;
  return activity ? `${project} · ${activity}` : project;
}

function ThreadMenu({
  x,
  y,
  id,
  placement,
  staying,
  onMove,
  onStay,
  onArchive,
  onDelete,
  onClose,
}: {
  x: number;
  y: number;
  id: string;
  placement: "active" | "past";
  staying: boolean;
  onMove?: () => void;
  onStay?: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  return (
    <AnchoredMenu x={x} y={y} label="Thread">
      {onMove ? <MenuItem onClick={onMove}>{placement === "past" ? "Move back" : "Move to past"}</MenuItem> : null}
      {onStay ? <MenuItem onClick={onStay}>{staying ? "Don't stay active" : "Stay active"}</MenuItem> : null}
      <MenuItem onClick={onArchive}>Settle</MenuItem>
      <MenuItem
        onClick={() => {
          void navigator.clipboard.writeText(id).catch(() => undefined);
          onClose();
        }}
      >
        Copy conversation ID
      </MenuItem>
      <MenuSeparator />
      <MenuItem danger onClick={onDelete}>
        Delete
      </MenuItem>
    </AnchoredMenu>
  );
}
