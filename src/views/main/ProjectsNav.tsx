import { ThreadListSkeleton } from "../../components/Skeleton";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useCredentialPrompts } from "../../hooks/useCredentials";
import { createPortal } from "react-dom";
import { useCaptainPreviews } from "../../hooks/useCaptainPreviews";
import { useCaptainSelect, useShared } from "../../hooks/useCaptainSelect";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shareRows } from "../../lib/captain-share";
import { chatsFolded, sidebarBoard, sidebarCaptainBadge } from "../../lib/captain-sidebar";
import { childrenOf, freshChildren, railCaptains, removalText } from "../../lib/captain-children";
import { shareFamilies, useSidebarChildren } from "../../hooks/useSidebarChildren";
import { SidebarCaptains } from "./SidebarCaptains";
import { ChildDialogs } from "./SidebarChildren";
import { SidebarSectionHeader } from "./SidebarSection";
import { SidebarRail } from "./SidebarRail";
import { AnchoredMenu, MenuItem, MenuSeparator } from "../../components/ContextMenu";
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui";
import { AccountUsageRow } from "../../components/AccountUsageRow";
import { PortsPill } from "../../components/PortsPill";
import { Symbol } from "../../components/Symbol";
import { UsageTeaser } from "../../components/UsageTeaser";
import { tip } from "../../lib/tooltip";
import { chatInProjectScope, isSameProject, matchesSidebarQuery, projectScopePaths, sidebarActivity, sidebarAgeSections, sidebarMoveBack, sidebarMoveToPast, sidebarStay, sidebarThreads, sidebarTodoKey, type SidebarChatOrder, type SidebarThread } from "../../lib/all-projects";
import { folderName, projectKey } from "../../lib/core";
import { fileRefreshRevision, subscribeCalmFileRefresh, subscribeFileRefresh } from "../../lib/file-structure";
import { SIDEBAR_RECENT_DAYS_EVENT, loadSidebarChatHold, loadSidebarList, loadSidebarRecentDays, loadSidebarSections, saveSidebarChatHold, saveSidebarList, saveSidebarSection, subscribeSidebarChatHold, type SidebarSection } from "../../lib/prefs";
import { projectGitKey, projectGitLabel, sameGitLabels, type ProjectGit } from "../../lib/project-git";
import { publishProjectGroups } from "../../lib/project-groups";
import { sidebarTodoBadge, todosFromMessages, type TodoBadge } from "../../lib/todo";
import { runPool } from "../../lib/hosted";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import type { GitWorktree } from "../../lib/tauri.ts";
import { forgetWorktreeChat, linkedWorktrees, publishWorktreeChats, publishWorktreeLists, publishedWorktreeChats, recallWorktreeChat, subscribeWorktreeLists, withLiveWorktreeChats, withUnlistedWorktreeChats, withoutLinkedWorktrees, worktreeChatsForThreads, worktreeNameRevision, worktreeRepoKey } from "../../lib/worktree.ts";
import { captainRemovalIds, splitCaptainRows } from "../../lib/captain";
import { captainHome, captainIcons, isGlobalCaptainHome, loadCaptainProfiles, subscribeCaptainProfiles, type CaptainIcon } from "../../lib/captain-profile";
import { captainOverview, captainRecord, deleteCaptainRecord, refreshCaptainsNow, stopCaptain } from "../../lib/captain-store";
import { captainDeleteTarget, captainSettingsTarget, setCaptainDeleteTarget, setCaptainSettingsOpen, subscribeCreateCaptain } from "../../lib/create-captain";
import { useSidebar } from "./context";
import { ActivityDock, dockProviders } from "./SidebarActivity";
import { useUsageTick } from "../../hooks/useLiveTurns";
import { SidebarProjects } from "./SidebarProjects";
import { ThreadList } from "./ThreadList";
import { SidebarToolbar } from "./SidebarToolbar";
import { enableUiDebug } from "../../lib/ui-debug";
import { UiDebugPanel } from "../UiDebugPanel";
import { UiKitScreen } from "./LazyScreens";
import { useAppUpdate } from "../../lib/update-store";
import { UpdateNotice, VersionChip } from "./UpdateRow";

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
  chatOrder,
  onChatOrder,
  favoritePaths = NO_FAVORITES,
  onToggleFavorite,
  railHost = null,
  onExpand,
}: {
  /** While the sidebar is collapsed, its rail is drawn here. */
  railHost?: HTMLElement | null;
  onExpand?: () => void;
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
  chatOrder: SidebarChatOrder;
  onChatOrder: (next: SidebarChatOrder) => void;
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
    openTodoFor,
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
  const fullPage = Boolean(projectSettings);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [listMode, setListMode] = useState(loadSidebarList);
  const projectsOpen = listMode === "projects";
  function toggleProjects() {
    setListMode((current) => {
      const next = current === "projects" ? "threads" : "projects";
      saveSidebarList(next);
      return next;
    });
  }
  const [folded, setFolded] = useState(loadSidebarSections);
  // A search opens the chat list. Folding it meanwhile lasts only for that search.
  const [searchFolded, setSearchFolded] = useState(false);
  const searching = Boolean(query.trim());
  const chatsClosed = chatsFolded(folded.chats, query, searchFolded);
  function toggleSection(section: SidebarSection) {
    if (section === "chats" && searching) {
      setSearchFolded((closed) => !closed);
      return;
    }
    const closed = !folded[section];
    saveSidebarSection(section, closed);
    setFolded((prev) => ({ ...prev, [section]: closed }));
  }
  const [recentDays, setRecentDays] = useState(loadSidebarRecentDays);
  const [recentNow, setRecentNow] = useState(() => Date.now());
  const [uiKit, setUiKit] = useState(false);
  const [uiDebug, setUiDebug] = useState(false);
  const [captainMenu, setCaptainMenu] = useState<{ x: number; y: number; captain: CaptainIcon } | null>(null);
  const pendingCaptainDelete = useSyncExternalStore(subscribeCreateCaptain, captainDeleteTarget, () => null);
  const [deletingCaptain, setDeletingCaptain] = useState(false);
  const { dev } = useAppUpdate();
  useEffect(() => {
    if (dev) enableUiDebug();
  }, [dev]);
  useEffect(() => {
    const refresh = () => setRecentDays(loadSidebarRecentDays());
    window.addEventListener(SIDEBAR_RECENT_DAYS_EVENT, refresh);
    return () => window.removeEventListener(SIDEBAR_RECENT_DAYS_EVENT, refresh);
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setRecentNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const worktreeTick = useSyncExternalStore(subscribeWorktreeLists, worktreeNameRevision, worktreeNameRevision);
  void worktreeTick;
  const sidebarGroups = withoutLinkedWorktrees(allProjectGroups);
  const activeProject =
    projectFilter && sidebarGroups.some((group) => isSameProject(group.path, projectFilter)) ? projectFilter : "";
  const projectScope = useMemo(
    () => (activeProject ? projectScopePaths(activeProject, Object.values(worktreesByRepo)) : []),
    [activeProject, worktreesByRepo],
  );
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
    return sidebarActivity(allProjectGroups, runningTurns, unseenFinished, extra).filter((item) =>
      chatInProjectScope(item, projectScope),
    );
  }, [allProjectGroups, projectScope, runningTurns, unseenFinished, worktreeChats, worktreeTick]);
  const visibleActivity = useShared(
    useMemo(() => activity.filter((item) => matchesSidebarQuery(query, item.title, item.project)), [activity, query]),
  );
  const allThreads = useShared(useMemo(() => {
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
    return sidebarThreads(withoutLinkedWorktrees(allProjectGroups), extra);
  }, [allProjectGroups, liveConversations, worktreeChats, worktreeTick, worktreesByRepo, workspace]), shareThreads);
  const threads = useMemo(
    () =>
      allThreads.filter(
        (row) =>
          chatInProjectScope(row, projectScope) &&
          matchesSidebarQuery(query, row.title, row.project, row.branch, row.preview),
      ),
    [allThreads, projectScope, query],
  );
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
  // Only the project folders show these labels. While they are closed, a refresh
  // waits instead of running git status in every project.
  const gitStale = useRef(false);
  const projectsOpenRef = useRef(projectsOpen);
  projectsOpenRef.current = projectsOpen;
  useEffect(() => {
    const stale = projectsOpen && gitStale.current;
    if (stale) gitStale.current = false;
    loadGitLabels.current(stale);
  }, [gitRows, projectsOpen]);
  // Only the project folders pass this on to their icons. The thread list is not rendered for it.
  const gitRefresh = useSyncExternalStore(
    subscribeFileRefresh,
    projectsOpen ? fileRefreshRevision : noRefresh,
    noRefresh,
  );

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
  }, [worktreePaths]);
  useEffect(() => {
    const stopLabels = subscribeFileRefresh(() => {
      if (projectsOpenRef.current) loadGitLabels.current(true);
      else gitStale.current = true;
    });
    // Every project's worktrees are listed again, and an edit rarely changes them.
    const stopWorktrees = subscribeCalmFileRefresh(() => loadWorktrees.current());
    return () => {
      stopLabels();
      stopWorktrees();
    };
  }, []);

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

  // Only the project folders show todo chips, so the thread list never asks for them.
  const todoWatch = useMemo(
    () =>
      projectsOpen
        ? allProjectGroups
            .flatMap((group: { remote?: boolean; path: string; conversations: ConversationSummary[] }) =>
              group.conversations.map((row) => `${group.remote ? "1" : "0"}\t${group.path}\t${row.id}\t${row.updated_at}`),
            )
            .join("\n")
        : "",
    [allProjectGroups, projectsOpen],
  );
  const openTodoKey = `${workspace}\t${activeId}\t${openTodoFor}\t${
    openTodoBadge ? `${openTodoBadge.done}/${openTodoBadge.total}` : ""
  }`;
  const openTodo = useRef({ workspace, activeId, openTodoFor });
  openTodo.current = { workspace, activeId, openTodoFor };
  const runningRef = useRef(runningTurns);
  runningRef.current = runningTurns;
  const todoSeen = useRef(new Map<string, { updated: string; badge: TodoBadge | null }>());
  useEffect(() => {
    if (!projectsOpen) return;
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
    const { workspace: openWorkspace, activeId: openId, openTodoFor: badgeFor } = openTodo.current;
    // Until its transcript is here, the open chat's badge is still the previous chat's.
    const openKey = openWorkspace && openId && badgeFor === openId ? sidebarTodoKey(openWorkspace, openId) : "";
    const seen = todoSeen.current;
    const keyed: { remote: boolean; path: string; id: string; updated: string; key: string }[] = rows.map(
      (row: { remote: boolean; path: string; id: string; updated: string }) => ({ ...row, key: sidebarTodoKey(row.path, row.id) }),
    );
    const wanted = new Map<string, typeof keyed>();
    for (const row of keyed) {
      if (row.key === openKey) {
        seen.set(row.key, { updated: row.updated, badge: openTodoBadge ?? null });
        continue;
      }
      if (row.id in runningRef.current) {
        // Read again once the turn ends, even when its clock did not move.
        seen.delete(row.key);
        continue;
      }
      if (seen.get(row.key)?.updated === row.updated) continue;
      const source = row.remote ? "" : row.path;
      const list = wanted.get(source);
      if (list) list.push(row);
      else wanted.set(source, [row]);
    }
    const publish = () => {
      const next: Record<string, TodoBadge> = {};
      for (const row of keyed) {
        if (row.key !== openKey && row.id in runningRef.current) continue;
        const badge = seen.get(row.key)?.badge;
        if (badge) next[row.key] = badge;
      }
      setTodoByChat((prev) => {
        const nextIds = Object.keys(next);
        if (Object.keys(prev).length === nextIds.length && nextIds.every((id) => prev[id] === next[id])) return prev;
        return next;
      });
    };
    publish();
    if (!wanted.size) return;
    let cancelled = false;
    // One read per project, a few at a time. What was read is kept even when this pass is replaced.
    void runPool([...wanted], 3, async ([source, list]) => {
      if (cancelled) return;
      try {
        const calls = (await api.conversationTodos(source, list.map((row) => row.id))) ?? {};
        for (const row of list) {
          const found = calls[row.id];
          const badge = found?.length
            ? sidebarTodoBadge(todosFromMessages([{ role: "assistant", content: "", tool_calls: found }]))
            : null;
          seen.set(row.key, { updated: row.updated, badge });
        }
      } catch {
        /* a project that cannot be read just has no todo chips */
      }
    }).then(() => {
      if (!cancelled) publish();
    });
    return () => {
      cancelled = true;
    };
  }, [todoWatch, openTodoKey, projectsOpen, setTodoByChat]);

  useEffect(() => {
    if (!captainMenu) return;
    function close() {
      setCaptainMenu(null);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setCaptainMenu(null);
    }
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [captainMenu]);
  const { captains, chats: chatThreads } = useMemo(() => splitCaptainRows(threads), [threads]);
  const captainProfiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const captainBoard = useCaptainSelect(sidebarBoard);
  const credentialPrompts = useCredentialPrompts();
  const captainMarks = useShared(
    useMemo(() => captainIcons(captains, captainProfiles).filter((captain) => chatInProjectScope(captain, projectScope)), [captains, captainProfiles, projectScope]),
    shareById,
  );
  const captainAsking = (id: string) => credentialPrompts.some((row) => row.chat === id);
  const badgeOf = (id: string) => sidebarCaptainBadge(captainBoard, id, { running: Boolean(runningTurns[id]), current: id === activeId, asking: captainAsking(id) });
  const family = useSidebarChildren({
    captains: captainMarks,
    board: captainBoard,
    activeId,
    running: (id) => Boolean(runningTurns[id]),
    asking: captainAsking,
    badgeOf,
    open: (captain) => void openSidebarChat(captain.path, captain.id),
  });
  const childAction = captainMenu ? family.actionFor(captainMenu.captain) : null;
  const captainLast = useCaptainPreviews({
    captains: family.tops,
    threads: allThreads,
    homes: allProjectGroups,
    board: captainBoard,
    running: runningTurns,
    ready: Boolean(sidebarReady),
  });
  const captainRows = useShared(family.rows(captainLast), shareFamilies);
  const chatHold = useSyncExternalStore(subscribeSidebarChatHold, loadSidebarChatHold, loadSidebarChatHold);
  const stayingIds = useMemo(() => new Set(chatHold.stay), [chatHold]);
  const ageSplit = useMemo(
    () =>
      searching
        ? null
        : sidebarAgeSections(chatThreads, {
            now: recentNow,
            days: recentDays,
            activeIds: activeSidebarIds(activeId, openingId, runningTurns),
            hold: chatHold,
          }),
    [searching, chatThreads, recentNow, recentDays, activeId, openingId, runningTurns, chatHold],
  );
  const visibleChats = useShared(ageSplit ? ageSplit.active : chatThreads, sameItems);
  const pastChats = useShared(ageSplit?.past ?? NO_CHATS, sameItems);
  function moveThread(id: string, to: "active" | "past") {
    const now = Date.now();
    const hold = loadSidebarChatHold();
    saveSidebarChatHold(to === "active" ? sidebarMoveBack(hold, id, now) : sidebarMoveToPast(hold, id, now));
  }
  function stayThread(id: string, on: boolean) {
    saveSidebarChatHold(sidebarStay(loadSidebarChatHold(), id, on));
  }
  function archiveThread(path: string, id: string) {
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
  }
  function deleteThread(path: string, id: string, team?: readonly string[]): Promise<boolean> {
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
    return removeChat(id, path, team).then((ok: boolean) => {
      if (ok !== false) return true;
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
      return false;
    });
  }

  async function confirmDeleteCaptain() {
    const captain = pendingCaptainDelete;
    if (!captain || deletingCaptain) return;
    setDeletingCaptain(true);
    const path = captainHome(captain.project);
    let kids = childrenOf(captainOverview(), captain.id).map((kid) => kid.id);
    try {
      await api.localTurnStop(captain.id).catch(() => undefined);
      await stopCaptain(captain.id).catch(() => undefined);
      const owner = captainRecord(captain.id);
      if (owner && !owner.child) {
        const fresh = await freshChildren(captain.id, { view: captainOverview, refresh: refreshCaptainsNow, stop: async () => undefined });
        kids = [...new Set([...kids, ...fresh.map((kid) => kid.id)])];
      }
      const listed = await api.listConversations(path).catch(() => [] as ConversationSummary[]);
      const known = [
        ...listed,
        ...liveConversations,
        ...allProjectGroups.flatMap((group: { conversations?: ConversationSummary[] }) => group.conversations ?? []),
      ];
      const team = captainRemovalIds(known, captain.id).filter((id) => id !== captain.id);
      const record = captainRecord(captain.id);
      const onServer = record
        ? record.remote
        : allProjectGroups.some((group: { path: string; remote?: boolean }) => group.remote && isSameProject(group.path, path));
      if (kids.length || childrenOf(captainOverview(), captain.id).length) {
        // removeChat takes each child captain and its team along, before the parent.
        if (!(await deleteThread(path, captain.id, team))) return;
      } else if (onServer) {
        // The server deletes the captain and its team together.
        if (!(await deleteThread(path, captain.id, team))) return;
      } else {
        for (const id of team) {
          await api.localTurnStop(id).catch(() => undefined);
          await deleteThread(path, id);
        }
        const removed = await deleteThread(path, captain.id);
        if (!removed) return;
        void deleteCaptainRecord(captain.id, path).catch(() => undefined);
      }
      const shown = captainSettingsTarget()?.id ?? "";
      if (shown === captain.id || kids.includes(shown)) setCaptainSettingsOpen(null);
      setCaptainDeleteTarget(null);
    } finally {
      setDeletingCaptain(false);
    }
  }

  // Stable handlers, so the memoized parts below skip renders that do not concern them.
  const openChat = useStableCallback((path: string, id: string) => void openSidebarChat(path, id));
  const openCaptain = useStableCallback((captain: CaptainIcon) => void openSidebarChat(captain.path, captain.id));
  const openCaptainMenu = useStableCallback((captain: CaptainIcon, x: number, y: number) => setCaptainMenu({ x, y, captain }));
  const onArchiveThread = useStableCallback(archiveThread);
  const onDeleteThread = useStableCallback(deleteThread);
  const toggleCaptains = useStableCallback(() => toggleSection("captains"));
  const toggleChats = useStableCallback(() => toggleSection("chats"));
  const togglePast = useStableCallback(() => toggleSection("past"));
  const changeQuery = useStableCallback((next: string) => {
    if (!next.trim()) setSearchFolded(false);
    setQuery(next);
  });
  const newChat = useStableCallback(() => void startNewChat());
  const newDialog = useStableCallback(() => void startNewChat("dialog"));
  const newCaptain = useStableCallback(() => void startNewChat("captain", activeProject));
  const onToggleProjects = useStableCallback(toggleProjects);
  const toggleFavorite = useStableCallback((path: string) => onToggleFavorite?.(path));
  const changeOrder = useStableCallback((next: SidebarChatOrder) => onChatOrder(next));
  const goUsage = useStableCallback(() => openUsage());
  const toggleDocs = useStableCallback(() => (showDocs ? closeDocs() : openDocs()));
  const toggleSettings = useStableCallback(() => (showSettings ? closeSettings() : openSettings()));
  const showComponents = useStableCallback(() => setUiKit(true));
  const toggleDebug = useStableCallback(() => setUiDebug((open) => !open));
  const startedAt = useStableCallback((id: string) => runningTurns[id]?.startedAt ?? 0);
  const expand = useStableCallback((filter?: string) => {
    if (filter) {
      setQuery("");
      setProjectFilter(filter);
    }
    onExpand?.();
  });
  const projectChoices = useShared(
    sidebarGroups.map((group) => ({
      path: group.path,
      name: group.name || folderName(group.path),
      remote: Boolean(group.remote || group.server),
    })),
  );

  const listRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  // The list runs under the dock, so it needs the dock's size to make room for it.
  useLayoutEffect(() => {
    const listNode = listRef.current;
    const dock = dockRef.current;
    if (!listNode || !dock) return;
    const measure = () => {
      const style = getComputedStyle(dock);
      const height = dock.offsetHeight + (parseFloat(style.marginBottom) || 0);
      const card = (dock.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
      for (const node of [listNode, dock]) {
        node.style.setProperty("--dock-height", `${height}px`);
        node.style.setProperty("--dock-card", `${card}px`);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);

  // The rail ignores the search and filter left behind in the full sidebar.
  const railed = Boolean(railHost);
  const rail = useMemo(() => {
    void worktreeTick;
    if (!railed) return null;
    const split = splitCaptainRows(allThreads);
    const activeIds = activeSidebarIds(activeId, openingId, runningTurns);
    for (const id of unseenFinished) activeIds.add(id);
    return {
      projects: withoutLinkedWorktrees(allProjectGroups),
      threads: split.chats,
      recent: sidebarAgeSections(split.chats, { now: recentNow, days: recentDays, activeIds, hold: chatHold }).active,
      captains: captainIcons(split.captains, captainProfiles),
    };
  }, [railed, allThreads, allProjectGroups, activeId, openingId, runningTurns, unseenFinished, recentNow, recentDays, chatHold, captainProfiles, worktreeTick]);
  const railMarks = useShared(rail ? railCaptains(rail.captains, captainBoard, badgeOf) : NO_RAIL_CAPTAINS, shareById);

  const showPast = !projectsOpen && pastChats.length > 0;
  // With the chats folded, past chats follow their header inside the same scroller.
  const pastPinned = showPast && !chatsClosed;
  const pastSection = showPast ? (
    <div className={pastPinned ? `relative z-20 flex flex-col border-t border-line/40 px-2 pt-1 pb-1 ${folded.past ? "shrink-0" : "min-h-20"}` : ""}>
      <SidebarSectionHeader label="Past" open={!folded.past} count={pastChats.length} controls="sidebar-past" onToggle={togglePast} />
      <div id="sidebar-past" hidden={folded.past} className={pastPinned ? "no-scrollbar max-h-40 min-h-0 overflow-auto" : ""}>
        {folded.past ? null : (
          <ThreadList
            threads={pastChats}
            activeId={activeId}
            openingId={openingId}
            workspace={workspace}
            runningTurns={runningTurns}
            unseenIds={unseenFinished}
            dimmed={fullPage}
            placement="past"
            faded
            stayingIds={stayingIds}
            onOpen={openChat}
            onArchive={onArchiveThread}
            onDelete={onDeleteThread}
            onMove={moveThread}
            onStay={stayThread}
          />
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      {rail && railHost
        ? createPortal(
            <SidebarRail
              projects={rail.projects}
              threads={rail.threads}
              recent={rail.recent}
              worktrees={worktreesByRepo}
              favorites={favoritePaths}
              captains={railMarks}
              onExpand={expand}
              onUsage={goUsage}
              onDocs={toggleDocs}
              onSettings={toggleSettings}
            />,
            railHost,
          )
        : null}
      {dev && uiKit ? <UiKitScreen onClose={() => setUiKit(false)} /> : null}
      {dev && uiDebug ? <UiDebugPanel onClose={() => setUiDebug(false)} /> : null}
      <SidebarToolbar
        query={query}
        onQuery={changeQuery}
        projects={projectChoices}
        projectPath={activeProject}
        onProject={setProjectFilter}
        onNew={newChat}
        onNewDialog={newDialog}
        onCaptain={newCaptain}
        projectsOpen={projectsOpen}
        onToggleProjects={onToggleProjects}
        favorites={favoritePaths}
        onToggleFavorite={onToggleFavorite ? toggleFavorite : undefined}
        chatOrder={chatOrder}
        onChatOrder={changeOrder}
      />
      {captainMarks.length ? (
        <SidebarCaptains
          rows={captainRows}
          onReopen={family.reopen}
          activeId={activeId}
          heldId={captainMenu?.captain.id ?? ""}
          open={!folded.captains}
          roomy={!projectsOpen && chatsClosed}
          onToggle={toggleCaptains}
          onOpen={openCaptain}
          onMenu={openCaptainMenu}
        >
          {captainMenu ? (
            <AnchoredMenu x={captainMenu.x} y={captainMenu.y} label={captainMenu.captain.name}>
              <MenuItem
                onClick={() => {
                  const captain = captainMenu.captain;
                  setCaptainMenu(null);
                  setCaptainSettingsOpen({
                    id: captain.id,
                    name: captain.name,
                    project: isGlobalCaptainHome(captain.path) ? "" : captain.path,
                    avatar: captain.avatar,
                    color: captain.color,
                    seed: captain.seed,
                  });
                }}
              >
                Settings
              </MenuItem>
              {childAction ? (
                <MenuItem
                  onClick={() => {
                    setCaptainMenu(null);
                    childAction.run();
                  }}
                >
                  {childAction.label}
                </MenuItem>
              ) : null}
              <MenuSeparator />
              <MenuItem
                danger
                onClick={() => {
                  const captain = captainMenu.captain;
                  setCaptainMenu(null);
                  setCaptainDeleteTarget({
                    id: captain.id,
                    name: captain.name,
                    project: isGlobalCaptainHome(captain.path) ? "" : captain.path,
                    avatar: captain.avatar,
                    color: captain.color,
                    seed: captain.seed,
                  });
                }}
              >
                Delete
              </MenuItem>
            </AnchoredMenu>
          ) : null}
        </SidebarCaptains>
      ) : null}
      {sidebarReady && !projectsOpen ? (
        <div className="relative z-10 shrink-0 px-2">
          <SidebarSectionHeader label="Chats" open={!chatsClosed} count={visibleChats.length} controls="sidebar-chats" onToggle={toggleChats} />
        </div>
      ) : null}
      <div
        ref={listRef}
        className={`no-scrollbar relative z-10 flex-1 overflow-auto px-2 ${pastPinned ? "min-h-24" : "min-h-0 sidebar-under-dock"}`}
      >
        {sidebarReady ? (
          projectsOpen ? (
            <SidebarProjects
              groups={sidebarGroups}
              query={query}
              activity={activity}
              focusPath={activeProject}
              favoritePaths={favoritePaths}
              onToggleFavorite={onToggleFavorite}
              archiveOpen={archiveOpen}
              setArchiveOpen={setArchiveOpen}
              gitByProject={gitByProject}
              logoRefresh={gitRefresh}
              worktreesByRepo={worktreesByRepo}
              worktreeChats={worktreeChats}
              setWorktreeChats={setWorktreeChats}
              chatOrder={chatOrder}
              todoByChat={todoByChat}
              fullPage={fullPage}
              onWorktreesChanged={() => loadWorktrees.current()}
            />
          ) : (
          <>
          <div id="sidebar-chats" hidden={chatsClosed}>
          {chatsClosed ? null : (
          <ThreadList
            threads={visibleChats}
            activeId={activeId}
            openingId={openingId}
            workspace={workspace}
            runningTurns={runningTurns}
            unseenIds={unseenFinished}
            dimmed={fullPage}
            emptyLabel={
              query.trim()
                ? "No matches."
                : activeProject && pastChats.length === 0
                  ? "No chats in this project."
                  : `No chats in the last ${recentDays} ${recentDays === 1 ? "day" : "days"}.`
            }
            onOpen={openChat}
            onArchive={onArchiveThread}
            onDelete={onDeleteThread}
            stayingIds={stayingIds}
            onMove={moveThread}
            onStay={stayThread}
          />
          )}
          </div>
          {pastPinned ? null : pastSection}
          </>
          )
        ) : (
          <ThreadListSkeleton />
        )}
      </div>
      {pastPinned ? pastSection : null}
      <div
        ref={dockRef}
        className={`relative z-20 mx-2 mb-2 flex shrink-0 flex-col ${pastPinned ? "mt-2" : "sidebar-dock-float"}`}
      >
        <div className="sidebar-dock flex flex-col gap-0.5 p-1.5">
          <ActivityDock
            items={visibleActivity}
            activeId={visibleActivity.some((item) => item.id === activeId) ? activeId : ""}
            runningTurns={runningTurns}
            runningStartedAt={startedAt}
            providers={dockProviders(visibleActivity)}
            onOpen={openChat}
          />
          <button
            type="button"
            onClick={openUsage}
            onMouseEnter={() => setUsageHover(true)}
            onMouseLeave={() => setUsageHover(false)}
            className={`flex w-full items-center gap-2 rounded-[10px] px-2 py-[5px] text-left text-[13px] ${
              showUsage ? "bg-wash-strong text-ink" : "text-ink/90 hover:bg-wash"
            }`}
          >
            <Symbol name="chart.xyaxis.line" className="size-5 shrink-0" />
            <span>Usage</span>
            <LiveUsageTeaser hover={usageHover} minute={recentNow} />
          </button>
          <LiveAccountUsage minute={recentNow} />
          <DockUpdate />
          <DockPorts />
          <SidebarFooter
            dev={dev}
            showDocs={showDocs}
            showSettings={showSettings}
            uiKit={uiKit}
            uiDebug={uiDebug}
            onDocs={toggleDocs}
            onSettings={toggleSettings}
            onComponents={showComponents}
            onDebug={toggleDebug}
          />
        </div>
      </div>
      <ChildDialogs confirming={family.confirming} problem={family.problem} onConfirm={family.confirm} onCancel={family.cancel} onDismiss={family.dismiss} />
      {pendingCaptainDelete ? (
        <Dialog
          label={`Delete ${pendingCaptainDelete.name}`}
          onClose={deletingCaptain ? undefined : () => setCaptainDeleteTarget(null)}
          width="sm"
          zClass="z-[80]"
        >
          <DialogTitle>Delete {pendingCaptainDelete.name}?</DialogTitle>
          <DialogDescription>
            {removalText(childrenOf(captainBoard, pendingCaptainDelete.id).length)}
          </DialogDescription>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" disabled={deletingCaptain} onClick={() => setCaptainDeleteTarget(null)}>
              Cancel
            </Button>
            <Button type="button" variant="danger-fill" size="sm" disabled={deletingCaptain} onClick={() => void confirmDeleteCaptain()}>
              Delete
            </Button>
          </DialogFooter>
        </Dialog>
      ) : null}
    </>
  );
}

function activeSidebarIds(
  activeId: string,
  openingId: string,
  runningTurns: Readonly<Record<string, unknown>>,
): Set<string> {
  const ids = new Set<string>();
  if (activeId) ids.add(activeId);
  if (openingId) ids.add(openingId);
  for (const id of Object.keys(runningTurns)) ids.add(id);
  return ids;
}

/** Dock icons in one flat row at the bottom of the card. The first icon lines up with the Usage icon. */
const SidebarFooter = memo(function SidebarFooter({
  dev,
  showDocs,
  showSettings,
  uiKit,
  uiDebug,
  onDocs,
  onSettings,
  onComponents,
  onDebug,
}: {
  dev: boolean;
  showDocs: boolean;
  showSettings: boolean;
  uiKit: boolean;
  uiDebug: boolean;
  onDocs: () => void;
  onSettings: () => void;
  onComponents: () => void;
  onDebug: () => void;
}) {
  return (
    <div className="flex items-center gap-2.5 pl-0.5">
      <div className="flex min-w-0 items-center gap-0.5">
        <DockIcon label="Docs" symbol="book" active={showDocs} onClick={onDocs} />
        {dev ? <DockIcon label="Components" symbol="square.grid.2x2" active={uiKit} onClick={onComponents} /> : null}
        {dev ? <DockIcon label="UI debug" symbol="slider.horizontal.3" active={uiDebug} onClick={onDebug} /> : null}
        <DockIcon
          label="Settings"
          keys="mod+,"
          symbol="gearshape"
          active={showSettings}
          onClick={onSettings}
        />
      </div>
      <div className="ml-auto min-w-0 pr-2">
        <VersionChip />
      </div>
    </div>
  );
});

/** Icon-only dock control. The name sits in a tip above the mark. */
function DockIcon({
  label,
  keys,
  symbol,
  active,
  onClick,
}: {
  label: string;
  keys?: string;
  symbol: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      {...tip(label, { keys })}
      className={`group/dock relative flex size-8 items-center justify-center rounded-[10px] ${
        active ? "text-ink" : "text-ink/70 hover:bg-wash hover:text-ink"
      }`}
    >
      <Symbol name={symbol} className="size-5" />
    </button>
  );
}

const noRefresh = () => 0;

const NO_FAVORITES: readonly string[] = [];
const NO_CHATS: SidebarThread[] = [];
const NO_RAIL_CAPTAINS: ReturnType<typeof railCaptains<CaptainIcon>> = [];

const shareById = <T extends { id: string }>(prev: T[], next: T[]) => shareRows(prev, next, (row) => row.id);

const shareThreads = (prev: SidebarThread[], next: SidebarThread[]) => shareRows(prev, next, (row) => `${row.path}\t${row.id}`);

function sameItems<T>(prev: T[], next: T[]): T[] {
  return prev.length === next.length && prev.every((row, i) => row === next[i]) ? prev : next;
}

// These follow their own stores.
const DockUpdate = memo(UpdateNotice);
const DockPorts = memo(PortsPill);

/** `minute` moves once a minute, because the usage views read the clock while they render. */
const LiveUsageTeaser = memo(function LiveUsageTeaser({ hover }: { hover: boolean; minute: number }) {
  return <UsageTeaser refresh={useUsageTick()} hover={hover} />;
});

const LiveAccountUsage = memo(function LiveAccountUsage(_: { minute: number }) {
  return <AccountUsageRow refresh={useUsageTick()} />;
});
