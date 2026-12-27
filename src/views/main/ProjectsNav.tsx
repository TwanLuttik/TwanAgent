import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccountUsageRow } from "../../components/AccountUsageRow";
import { PortsPill } from "../../components/PortsPill";
import { Symbol } from "../../components/Symbol";
import { UsageTeaser } from "../../components/UsageTeaser";
import { isMacOS } from "../../components/WindowButtons";
import { isSameProject, matchesSidebarQuery, sidebarActivity, sidebarFocusPath, sidebarThreads, sidebarTodoKey, type SidebarChatOrder } from "../../lib/all-projects";
import { conversationActivityLabel, folderName, projectKey, type ChatMessage } from "../../lib/core";
import { fileRefreshRevision, subscribeFileRefresh } from "../../lib/file-structure";
import { loadSidebarList, saveSidebarList, type SidebarList } from "../../lib/prefs";
import { projectGitKey, projectGitLabel, sameGitLabels, type ProjectGit } from "../../lib/project-git";
import { publishProjectGroups } from "../../lib/project-groups";
import { sidebarTodoBadge, todosInLatestTurn, type TodoBadge } from "../../lib/todo";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import type { GitWorktree } from "../../lib/tauri.ts";
import { forgetWorktreeChat, linkedWorktrees, publishWorktreeChats, publishWorktreeLists, publishedWorktreeChats, recallWorktreeChat, subscribeWorktreeLists, withLiveWorktreeChats, withUnlistedWorktreeChats, withoutLinkedWorktrees, worktreeChatsForThreads, worktreeNameRevision, worktreeRepoKey } from "../../lib/worktree.ts";
import { NewChatMenu } from "./AppChrome";
import { useSidebar } from "./context";
import { ActivityDock } from "./SidebarActivity";
import { SidebarProjects } from "./SidebarProjects";
import { ThreadList } from "./ThreadList";
import { SidebarSearch } from "./SidebarSearch";
import { enableUiDebug } from "../../lib/ui-debug";
import { UiDebugPanel } from "../UiDebugPanel";
import { UiKitScreen } from "../UiKitScreen";
import { useAppUpdate } from "../../lib/update-store";
import { UpdateCheckButton, UpdateNotice, VersionChip } from "./UpdateRow";

/** A settled thread is archived, including the copy a linked worktree still holds. */
function settleWorktreeChat(
  chats: Record<string, ConversationSummary[]>,
  id: string,
): Record<string, ConversationSummary[]> {
  let changed = false;
  const next: Record<string, ConversationSummary[]> = {};
  for (const [key, rows] of Object.entries(chats)) {
    next[key] = rows.map((row) => {
      if (row.id !== id || row.archived) return row;
      changed = true;
      return { ...row, archived: true };
    });
  }
  return changed ? next : chats;
}

export function ProjectsNav({
  usageHover,
  setUsageHover,
  archiveOpen,
  setArchiveOpen,
  gitByProject,
  setGitByProject,
  worktreesByRepo,
  setWorktreesByRepo,
  worktreeChats,
  setWorktreeChats,
  todoByChat,
  setTodoByChat,
  openSettings,
  openUsage,
  openDocs,
  usageTick,
  focusPath,
  chatOrder,
  favoritePaths = [],
  onToggleFavorite,
}: {
  usageHover: boolean;
  setUsageHover: (hover: boolean) => void;
  archiveOpen: Record<string, boolean>;
  setArchiveOpen: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void;
  gitByProject: Record<string, ProjectGit>;
  setGitByProject: (next: Record<string, ProjectGit> | ((prev: Record<string, ProjectGit>) => Record<string, ProjectGit>)) => void;
  worktreesByRepo: Record<string, GitWorktree[]>;
  setWorktreesByRepo: (
    next: Record<string, GitWorktree[]> | ((prev: Record<string, GitWorktree[]>) => Record<string, GitWorktree[]>),
  ) => void;
  worktreeChats: Record<string, ConversationSummary[]>;
  setWorktreeChats: (
    next: Record<string, ConversationSummary[]> | ((prev: Record<string, ConversationSummary[]>) => Record<string, ConversationSummary[]>),
  ) => void;
  todoByChat: Record<string, TodoBadge>;
  setTodoByChat: (next: Record<string, TodoBadge> | ((prev: Record<string, TodoBadge>) => Record<string, TodoBadge>)) => void;
  openSettings: () => void;
  openUsage: () => void;
  openDocs: () => void;
  usageTick: number;
  focusPath: string;
  chatOrder: SidebarChatOrder;
  favoritePaths?: readonly string[];
  onToggleFavorite?: (path: string) => void;
}) {
  const {
    activeId,
    allProjectGroups,
    archiveChats,
    removeChat,
    forgetProjectRow,
    openTodoBadge,
    openingId,
    openSidebarChat,
    projectSettings,
    showSettings,
    conversations: liveConversations,
    runningTurns,
    unseenFinished,
    showUsage,
    showDocs,
    closeDocs,
    closeSettings,
    sidebarReady,
    startNewChat,
    workspace,
  } = useSidebar();
  const fullPage = Boolean(showUsage || projectSettings);
  const [query, setQuery] = useState("");
  const [list, setList] = useState<SidebarList>(loadSidebarList);
  const [uiKit, setUiKit] = useState(false);
  const [uiDebug, setUiDebug] = useState(false);
  const { dev } = useAppUpdate();
  useEffect(() => {
    if (dev) enableUiDebug();
  }, [dev]);
  const worktreeTick = useSyncExternalStore(subscribeWorktreeLists, worktreeNameRevision, worktreeNameRevision);
  void worktreeTick;
  const sidebarGroups = withoutLinkedWorktrees(allProjectGroups);
  const projectPaths = sidebarGroups.map((group) => group.path).join("\n");
  useEffect(() => {
    let cancelled = false;
    void api.listProjectGroups().then((rows) => {
      if (!cancelled) publishProjectGroups(rows);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectPaths]);
  const activity = useMemo(() => {
    void worktreeTick;
    const extra = Object.entries(worktreeChats).map(([key, conversations]) => {
      const row = linkedWorktrees().find((item) => projectKey(item.path) === key);
      return { path: row?.path || key, conversations };
    });
    return sidebarActivity(allProjectGroups, runningTurns, unseenFinished, extra);
  }, [allProjectGroups, runningTurns, unseenFinished, worktreeChats, worktreeTick]);
  const activeFocus = list === "projects" ? sidebarFocusPath(focusPath, sidebarGroups) : "";
  const visibleActivity = useMemo(
    () =>
      activity.filter(
        (item) =>
          (!activeFocus || isSameProject(item.path, activeFocus)) &&
          matchesSidebarQuery(query, item.title, item.project),
      ),
    [activity, query, activeFocus],
  );
  const threads = useMemo(() => {
    void worktreeTick;
    const linked = linkedWorktrees();
    const extra = worktreeChatsForThreads(worktreeChats, linked).flatMap(([key, fetched]) => {
      const row = linked.find((item) => projectKey(item.path) === projectKey(key));
      if (!row) return [];
      const list = Object.values(worktreesByRepo).find((rows) =>
        rows.some((item) => projectKey(item.path) === projectKey(row.path)),
      );
      const main = list?.find((item) => item.main);
      const owner = main
        ? allProjectGroups.find((group) => isSameProject(group.path, main.path))
        : undefined;
      return [
        {
          name: owner?.name || folderName(main?.path || row.path),
          path: row.path,
          branch: row.branch ?? "",
          remote: Boolean(owner?.remote || owner?.server),
          server: owner?.server,
          serverName: owner?.server?.machineName?.trim() || owner?.server?.host?.trim() || "",
          conversations: isSameProject(row.path, workspace) ? withLiveWorktreeChats(fetched, liveConversations) : fetched,
        },
      ];
    });
    // A linked checkout is not its own project. Leaving it in the groups paints
    // its chats again next to the copy under the branch.
    return sidebarThreads(withoutLinkedWorktrees(allProjectGroups), extra).filter((row) =>
      matchesSidebarQuery(query, row.title, row.project, row.branch, row.preview),
    );
  }, [allProjectGroups, liveConversations, query, worktreeChats, worktreeTick, worktreesByRepo, workspace]);
  const gitRows = allProjectGroups
    .map((group: { path: string; remote?: boolean }) => `${group.remote ? "1" : "0"}\t${group.path}`)
    .join("\n");
  const gitRowsRef = useRef(gitRows);
  gitRowsRef.current = gitRows;
  const knownGit = useRef(new Map<string, ProjectGit | null>());
  const gitGeneration = useRef(0);
  const loadGitLabels = useRef<(refresh: boolean) => void>(() => {});
  loadGitLabels.current = (refresh: boolean) => {
    const rows = gitRowsRef.current
      .split("\n")
      .filter(Boolean)
      .map((line: string) => {
        const tab = line.indexOf("\t");
        return { remote: line.slice(0, tab) === "1", path: line.slice(tab + 1) };
      })
      .filter((row: { path: string }) => row.path);
    if (refresh) knownGit.current.clear();
    for (const key of [...knownGit.current.keys()]) {
      if (!rows.some((row: { path: string }) => projectGitKey(row.path) === key)) knownGit.current.delete(key);
    }
    const pending = rows.filter((row: { remote: boolean; path: string }) => !row.remote && !knownGit.current.has(projectGitKey(row.path)));
    const generation = ++gitGeneration.current;
    const publish = () => {
      if (generation !== gitGeneration.current) return;
      const found: Record<string, ProjectGit> = {};
      for (const [key, label] of knownGit.current) {
        if (label) found[key] = label;
      }
      setGitByProject((prev) => (sameGitLabels(prev, found) ? prev : found));
    };
    if (!pending.length) {
      publish();
      return;
    }
    void Promise.all(
      pending.map(async (row: { path: string }) => {
        const key = projectGitKey(row.path);
        try {
          knownGit.current.set(key, projectGitLabel(await api.gitProjectSummary(row.path)));
        } catch {
          knownGit.current.set(key, null);
        }
      }),
    ).then(publish);
  };
  useEffect(() => {
    loadGitLabels.current(false);
  }, [gitRows]);
  const gitRefresh = useSyncExternalStore(subscribeFileRefresh, fileRefreshRevision, fileRefreshRevision);
  const logoRefresh = gitRefresh;
  const seenGitRefresh = useRef(gitRefresh);
  useEffect(() => {
    if (gitRefresh === seenGitRefresh.current) return;
    seenGitRefresh.current = gitRefresh;
    loadGitLabels.current(true);
  }, [gitRefresh]);

  const worktreePaths = allProjectGroups
    .filter((group: { remote?: boolean; server?: unknown }) => !group.remote && !group.server)
    .map((group: { path: string }) => group.path)
    .join("\n");
  const worktreePathsRef = useRef(worktreePaths);
  worktreePathsRef.current = worktreePaths;
  const worktreeGeneration = useRef(0);
  const loadWorktrees = useRef<() => void>(() => {});
  loadWorktrees.current = () => {
    const paths = worktreePathsRef.current.split("\n").filter(Boolean);
    if (!paths.length) {
      setWorktreesByRepo((prev) => {
        if (!Object.keys(prev).length) return prev;
        publishWorktreeLists({});
        return {};
      });
      return;
    }
    const generation = ++worktreeGeneration.current;
    void Promise.all(
      paths.map(async (path) => {
        try {
          return [path, await api.gitWorktrees(path)] as const;
        } catch {
          return [path, [] as GitWorktree[]] as const;
        }
      }),
    ).then((rows) => {
      if (generation !== worktreeGeneration.current) return;
      const next: Record<string, GitWorktree[]> = {};
      for (const [path, list] of rows) {
        if (!list.length) continue;
        const key = worktreeRepoKey(path, list);
        if (!next[key] || list.length > next[key].length) next[key] = list;
      }
      setWorktreesByRepo((prev) => (sameWorktreeMap(prev, next) ? prev : next));
      publishWorktreeLists(next);
      // A linked checkout used to be saved as its own project. It stays a child of the main repo.
      const linked = new Set<string>();
      for (const list of Object.values(next)) {
        for (const row of list) {
          if (!row.main && !row.bare) linked.add(projectKey(row.path));
        }
      }
      for (const path of paths) {
        if (linked.has(projectKey(path))) void forgetProjectRow(path);
      }
    });
  };
  useEffect(() => {
    loadWorktrees.current();
  }, [worktreePaths, gitRefresh]);

  const worktreeChatPaths = Object.values(worktreesByRepo)
    .flatMap((list) => list.filter((row) => !row.main && !row.bare).map((row) => row.path))
    .join("\n");
  useEffect(() => {
    const paths = worktreeChatPaths.split("\n").filter(Boolean);
    // The main checkout is not in that list. Its titles still belong on the shared strip.
    const asked = workspace && !paths.some((path) => projectKey(path) === projectKey(workspace))
      ? [...paths, workspace]
      : paths;
    if (!asked.length) {
      setWorktreeChats((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    let cancelled = false;
    void Promise.all(
      asked.map(async (path) => {
        try {
          return [projectKey(path), await api.listConversations(path)] as const;
        } catch {
          return [projectKey(path), [] as ConversationSummary[]] as const;
        }
      }),
    ).then((rows) => {
      if (cancelled) return;
      const fetched: Record<string, ConversationSummary[]> = {};
      for (const [key, chats] of rows) fetched[key] = chats;
      setWorktreeChats((prev) => {
        // A chat created while this list was in flight is not in the response yet.
        const next = withUnlistedWorktreeChats(withUnlistedWorktreeChats(fetched, prev), publishedWorktreeChats());
        publishWorktreeChats(next);
        return sameWorktreeChats(prev, next) ? prev : next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [worktreeChatPaths, workspace, setWorktreeChats]);

  useEffect(() => {
    const published = publishedWorktreeChats();
    setWorktreeChats((prev) => {
      const next = withUnlistedWorktreeChats(prev, published);
      return sameWorktreeChats(prev, next) ? prev : next;
    });
  }, [worktreeTick, setWorktreeChats]);

  function sameWorktreeChats(
    prev: Record<string, ConversationSummary[]>,
    next: Record<string, ConversationSummary[]>,
  ): boolean {
    const keys = Object.keys(next);
    if (keys.length !== Object.keys(prev).length) return false;
    return keys.every((key) => {
      const left = prev[key] ?? [];
      const right = next[key] ?? [];
      return (
        left.length === right.length &&
        left.every(
          (row, index) =>
            row.id === right[index]?.id &&
            row.title === right[index]?.title &&
            row.updated_at === right[index]?.updated_at &&
            row.archived === right[index]?.archived &&
            (row.preview ?? "") === (right[index]?.preview ?? "") &&
            (row.model ?? "") === (right[index]?.model ?? ""),
        )
      );
    });
  }

  function sameWorktreeMap(a: Record<string, GitWorktree[]>, b: Record<string, GitWorktree[]>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return bKeys.every((key) => {
    const left = a[key] ?? [];
    const right = b[key] ?? [];
    return (
      left.length === right.length &&
      left.every(
        (row, index) =>
          projectKey(row.path) === projectKey(right[index]?.path ?? "") &&
          (row.branch ?? "") === (right[index]?.branch ?? "") &&
          row.main === right[index]?.main,
      )
    );
  });
}

  const todoWatch = allProjectGroups
    .flatMap((group: { remote?: boolean; path: string; conversations: ConversationSummary[] }) =>
      group.conversations.map((row) => `${group.remote ? "1" : "0"}\t${group.path}\t${row.id}\t${row.updated_at}`),
    )
    .join("\n");
  const openTodoKey = `${workspace}\t${activeId}\t${
    openTodoBadge ? `${openTodoBadge.done}/${openTodoBadge.total}` : ""
  }`;
  const openTodo = useRef({ workspace, activeId });
  openTodo.current = { workspace, activeId };
  const runningRef = useRef(runningTurns);
  runningRef.current = runningTurns;
  const todoRowsRef = useRef<{ path: string; id: string; updated: string }[]>([]);
  useEffect(() => {
    const rows = todoWatch
      .split("\n")
      .filter(Boolean)
      .map((line: string) => {
        const tab = line.indexOf("\t");
        const remote = line.slice(0, tab) === "1";
        const rest = line.slice(tab + 1);
        const pathEnd = rest.indexOf("\t");
        const path = rest.slice(0, pathEnd);
        const tail = rest.slice(pathEnd + 1);
        const idEnd = tail.indexOf("\t");
        return { remote, path, id: tail.slice(0, idEnd), updated: tail.slice(idEnd + 1) };
      })
      .filter((row: { path: string; id: string }) => row.path && row.id);
    const previous = new Map(todoRowsRef.current.map((row) => [`${row.path}\t${row.id}`, row.updated]));
    todoRowsRef.current = rows;
    if (!rows.length) {
      setTodoByChat({});
      return;
    }
    const { workspace: openWorkspace, activeId: openId } = openTodo.current;
    const openKey = openWorkspace && openId ? `${projectKey(openWorkspace)}\t${openId}` : "";
    let cancelled = false;
    void (async () => {
      const found: Record<string, TodoBadge> = {};
      await Promise.all(
        rows.map(async (row: { remote: boolean; path: string; id: string; updated: string }) => {
          const key = `${row.path}\t${row.id}`;
          const isOpen = openKey === `${projectKey(row.path)}\t${row.id}`;
          const badgeKey = sidebarTodoKey(row.path, row.id);
          if (isOpen) {
            if (openTodoBadge) found[badgeKey] = openTodoBadge;
            return;
          }
          if (row.id in runningRef.current) return;
          if (previous.get(key) === row.updated) return;
          try {
            const full = row.remote ? await api.getConversationById(row.id) : await api.getConversation(row.path, row.id);
            const badge = sidebarTodoBadge(todosInLatestTurn((full.messages as ChatMessage[]) ?? []));
            if (badge) found[badgeKey] = badge;
          } catch {
            /* a chat that cannot be read just has no todo chip */
          }
        }),
      );
      if (cancelled) return;
      setTodoByChat((prev) => {
        const next: Record<string, TodoBadge> = {};
        for (const row of rows) {
          const key = `${row.path}\t${row.id}`;
          const badgeKey = sidebarTodoKey(row.path, row.id);
          const isOpen = openKey === `${projectKey(row.path)}\t${row.id}`;
          if (badgeKey in found) next[badgeKey] = found[badgeKey];
          else if (
            prev[badgeKey] &&
            !prev[badgeKey].finished &&
            !isOpen &&
            previous.get(key) === row.updated &&
            !(row.id in runningRef.current)
          ) {
            next[badgeKey] = prev[badgeKey];
          }
        }
        const prevIds = Object.keys(prev);
        const nextIds = Object.keys(next);
        if (prevIds.length === nextIds.length && nextIds.every((id) => prev[id] === next[id])) return prev;
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [todoWatch, openTodoKey, setTodoByChat]);

  return (
    <>
      {dev && uiKit ? <UiKitScreen onClose={() => setUiKit(false)} /> : null}
      {dev && uiDebug ? <UiDebugPanel onClose={() => setUiDebug(false)} /> : null}
      <SidebarSearch query={query} onQuery={setQuery} />
      <div className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-1 pb-1">
        <ListSwitch
          value={list}
          onChange={(next) => {
            setList(next);
            saveSidebarList(next);
          }}
        />
        <NewChatMenu disabled={false} onNew={() => void startNewChat()} />
      </div>
      <div className="no-scrollbar relative z-10 min-h-0 flex-1 overflow-auto px-2">
        {sidebarReady && list === "projects" ? (
          <SidebarProjects
            groups={sidebarGroups}
            query={query}
            activity={activity}
            focusPath={focusPath}
            favoritePaths={favoritePaths}
            onToggleFavorite={onToggleFavorite}
            archiveOpen={archiveOpen}
            setArchiveOpen={setArchiveOpen}
            gitByProject={gitByProject}
            logoRefresh={logoRefresh}
            worktreesByRepo={worktreesByRepo}
            worktreeChats={worktreeChats}
            setWorktreeChats={setWorktreeChats}
            chatOrder={chatOrder}
            todoByChat={todoByChat}
            fullPage={fullPage}
            onWorktreesChanged={() => loadWorktrees.current()}
          />
        ) : null}
        {sidebarReady && list === "threads" ? (
          <ThreadList
            threads={threads}
            activeId={activeId}
            openingId={openingId}
            workspace={workspace}
            runningTurns={runningTurns}
            unseenIds={unseenFinished}
            dimmed={fullPage}
            emptyLabel={query.trim() ? "No matches." : "No threads yet."}
            todoByChat={todoByChat}
            onOpen={(path, id) => void openSidebarChat(path, id)}
            onArchive={(path, id) => {
              setWorktreeChats((prev) => {
                const next = settleWorktreeChat(prev, id);
                if (next !== prev) queueMicrotask(() => publishWorktreeChats(next));
                return next;
              });
              void archiveChats([{ path, id }], true).then((failed: { path: string; id: string }[] | undefined) => {
                if (!(failed ?? []).some((row) => row.id === id && isSameProject(row.path, path))) return;
                setWorktreeChats((prev) => {
                  let changed = false;
                  const next: Record<string, ConversationSummary[]> = {};
                  for (const [key, rows] of Object.entries(prev)) {
                    next[key] = rows.map((row) => {
                      if (row.id !== id || row.archived !== true) return row;
                      changed = true;
                      return { ...row, archived: false };
                    });
                  }
                  if (!changed) return prev;
                  queueMicrotask(() => publishWorktreeChats(next));
                  return next;
                });
              });
            }}
            onDelete={(path, id) => {
              // The checkout list is a second copy. Leaving the id there paints the thread again.
              const removed: Record<string, ConversationSummary[]> = {};
              forgetWorktreeChat(id);
              setWorktreeChats((prev) => {
                let changed = false;
                const next: Record<string, ConversationSummary[]> = {};
                for (const [key, rows] of Object.entries(prev)) {
                  const kept = rows.filter((row) => row.id !== id);
                  if (kept.length !== rows.length) {
                    changed = true;
                    removed[key] = rows.filter((row) => row.id === id);
                  }
                  next[key] = kept;
                }
                if (changed) queueMicrotask(() => publishWorktreeChats(next));
                return changed ? next : prev;
              });
              void removeChat(id, path).then((ok: boolean) => {
                if (ok !== false) return;
                recallWorktreeChat(id);
                setWorktreeChats((prev) => {
                  const next = { ...prev };
                  for (const [key, rows] of Object.entries(removed)) {
                    const have = new Set((next[key] ?? []).map((row) => row.id));
                    next[key] = [...rows.filter((row) => !have.has(row.id)), ...(next[key] ?? [])];
                  }
                  queueMicrotask(() => publishWorktreeChats(next));
                  return next;
                });
              });
            }}
          />
        ) : null}
      </div>
      <div className="sidebar-dock relative z-20 mx-2 mb-2 flex flex-col gap-0.5 px-1.5 py-1.5">
        <ActivityDock
          items={visibleActivity}
          activeId={activeId}
          runningPreview={(id) => conversationActivityLabel(runningTurns[id]?.activity)}
          runningStartedAt={(id) => runningTurns[id]?.startedAt ?? 0}
          onOpen={(path, id) => void openSidebarChat(path, id)}
        />
        <button
          type="button"
          onClick={openUsage}
          onMouseEnter={() => setUsageHover(true)}
          onMouseLeave={() => setUsageHover(false)}
          className={`flex w-full items-center gap-2 rounded-[6px] px-2 py-[5px] text-left text-[13px] ${
            showUsage ? "bg-wash-strong text-ink" : "text-ink/90 hover:bg-wash"
          }`}
        >
          <Symbol name="chart.xyaxis.line" className="size-4 shrink-0 text-muted" />
          <span>Usage</span>
          <UsageTeaser refresh={usageTick} hover={usageHover} />
        </button>
        <AccountUsageRow refresh={usageTick} />
        <UpdateNotice />
        <UpdateCheckButton />
        <PortsPill />
        <div className="flex items-center gap-0.5 px-0.5">
          <DockIcon
            label="Docs"
            symbol="book"
            active={showDocs}
            onClick={() => (showDocs ? closeDocs() : openDocs())}
          />
          {dev ? (
            <DockIcon
              label="Components"
              symbol="square.grid.2x2"
              active={uiKit}
              onClick={() => setUiKit(true)}
            />
          ) : null}
          {dev ? (
            <DockIcon
              label="UI debug"
              symbol="slider.horizontal.3"
              active={uiDebug}
              onClick={() => setUiDebug((open) => !open)}
            />
          ) : null}
          <DockIcon
            label={isMacOS() ? "Settings ⌘," : "Settings Ctrl+,"}
            symbol="gearshape"
            active={showSettings}
            onClick={() => (showSettings ? closeSettings() : openSettings())}
          />
          <div className="ml-auto min-w-0 pr-1">
            <VersionChip />
          </div>
        </div>
      </div>
    </>
  );
}

/** Threads is the flat list. Projects is the grouped list from before. */
function ListSwitch({ value, onChange }: { value: SidebarList; onChange: (next: SidebarList) => void }) {
  const items = [
    ["threads", "Threads"],
    ["projects", "Projects"],
  ] as const;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {items.map(([id, label]) => (
        <button
          key={id}
          type="button"
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          className={`shrink-0 text-[10px] font-medium leading-none tracking-[0.06em] whitespace-nowrap uppercase ${
            value === id ? "text-ink/70" : "text-muted/45 hover:text-muted"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Icon-only dock control. The name sits in a tip above the mark. */
function DockIcon({
  label,
  symbol,
  active,
  onClick,
}: {
  label: string;
  symbol: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={`group/dock relative flex size-7 items-center justify-center rounded-[6px] ${
        active ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
      }`}
    >
      <Symbol name={symbol} className="size-4" />
      <span
        role="tooltip"
        className="model-tip pointer-events-none absolute bottom-full left-1/2 z-50 mb-1.5 -translate-x-1/2 rounded-md border px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap opacity-0 shadow-card transition-opacity duration-150 group-hover/dock:opacity-100 group-focus-visible/dock:opacity-100"
      >
        {label}
      </span>
    </button>
  );
}
