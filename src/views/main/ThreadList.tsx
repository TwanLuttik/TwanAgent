import { useEffect, useState } from "react";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { AnchoredMenu, MenuItem, MenuSeparator } from "../../components/ContextMenu";
import { ChatLogo } from "../../components/ConversationList";
import { GridLoader } from "../../components/GridLoader";
import { useProjectLogo } from "../../components/ProjectMark";
import { RunningElapsed } from "../../components/RunningElapsed";
import { MachineHover } from "../../components/projects/MachineHover";
import { Symbol } from "../../components/Symbol";
import { isSameProject, sidebarTodoKey, threadOpenPath, type SidebarThread } from "../../lib/all-projects";
import { conversationActivityLabel } from "../../lib/core";
import { formatRelativeAge, relativeAgeTickMs } from "../../lib/relative-time";
import type { TodoBadge } from "../../lib/todo";
import type { RunningTurn } from "../../lib/turn";

/** Flat thread list. The project is a label, not a folder. */
export function ThreadList({
  threads,
  activeId,
  openingId,
  workspace,
  runningTurns,
  unseenIds,
  todoByChat,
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
  todoByChat: Readonly<Record<string, TodoBadge>>;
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

  if (!threads.length) {
    return <p className="px-3 py-2 text-[13px] text-muted">{emptyLabel}</p>;
  }

  return (
    <div className="flex flex-col gap-0.5" role="list">
      {threads.map((thread) => {
        const openPath = threadOpenPath(thread, workspace);
        const here = isSameProject(openPath, workspace);
        const running = thread.id in runningTurns || (openingId === thread.id && here);
        const unseen = !running && unseenIds.has(thread.id);
        const current = !dimmed && thread.id === activeId && here;
        const turn = runningTurns[thread.id];
        const activity = turn ? conversationActivityLabel(turn.activity) : "";
        const liveTodo = turn?.todo;
        const stored = todoByChat[sidebarTodoKey(thread.path, thread.id)];
        const todo = liveTodo && liveTodo.total > 0 ? liveTodo : !turn && stored ? stored : null;
        const place = threadPlace(thread, activity);
        return (
          <button
            key={`${thread.path}:${thread.id}`}
            type="button"
            role="listitem"
            aria-current={current ? "true" : undefined}
            onClick={() => onOpen(openPath, thread.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ x: event.clientX, y: event.clientY, thread });
            }}
            className={`flex w-full min-w-0 cursor-pointer items-start rounded-[8px] px-2 py-1.5 text-left ${
              faded && !current ? "opacity-50 hover:opacity-100" : ""
            } ${current ? "bg-select text-ink" : unseen ? "bg-warn/15 text-ink hover:bg-warn/25" : "text-ink hover:bg-wash"}`}
          >
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                {thread.kind === "captain" ? (
                  <CaptainAvatar still className="size-5 shrink-0 rounded-full [image-rendering:pixelated]" />
                ) : (
                  <ChatLogo model={thread.model} modelsUsed={thread.modelsUsed} />
                )}
                <span className="min-w-0 flex-1 truncate text-[13px] leading-4">{thread.title}</span>
                {running && turn?.startedAt ? (
                  <RunningElapsed startedAt={turn.startedAt} className="shrink-0 text-[11px] tabular-nums text-muted" />
                ) : (
                  <span className="shrink-0 text-[11px] tabular-nums text-muted">
                    {formatRelativeAge(thread.updatedAt, nowMs)}
                  </span>
                )}
              </span>
              <span className="mt-0.5 flex min-w-0 items-center gap-1 pl-[26px] text-[11px] leading-4 text-muted">
                <ProjectGlyph path={thread.path} remote={Boolean(thread.server)} />
                <span className="min-w-0 flex-1 truncate">{place}</span>
                {todo ? (
                  <span className="shrink-0 tabular-nums text-muted">
                    {todo.done}/{todo.total}
                  </span>
                ) : null}
                {thread.machine ? (
                  <MachineHover
                    host={thread.machine.host}
                    port={thread.machine.port}
                    name={thread.server}
                    online={thread.machine.online}
                    className={`flex size-4 shrink-0 items-center justify-center ${
                      thread.machine.online ? "text-muted" : "text-err"
                    }`}
                  >
                    <Symbol name="server.rack" className="size-3.5" />
                  </MachineHover>
                ) : (
                  <span title="This Mac" className="flex size-4 shrink-0 items-center justify-center text-muted">
                    <Symbol name="desktopcomputer" className="size-3.5" />
                  </span>
                )}
                {running ? <GridLoader label={activity || "Running"} /> : null}
              </span>
            </span>
          </button>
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
}

function ProjectGlyph({ path, remote }: { path: string; remote: boolean }) {
  const logo = useProjectLogo(path, remote);
  if (!logo) return null;
  return <img src={logo} alt="" draggable={false} className="size-3 shrink-0 rounded-[2px] object-contain" />;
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
