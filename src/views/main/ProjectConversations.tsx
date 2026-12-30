import { useEffect, useMemo, useRef, useState } from "react";
import { ConversationList } from "../../components/ConversationList";
import { chatSelectionKey, isSameProject, sidebarTodoKey } from "../../lib/all-projects";
import { pullRequestForBranch, type ChatPlace, type ChatPullRequest } from "../../lib/chat-place";
import { conversationActivityLabel } from "../../lib/core";
import type { ConversationSummary } from "../../lib/tauri";
import * as api from "../../lib/tauri";
import type { TodoBadge } from "../../lib/todo";
import { useSidebarTurns } from "../../hooks/useLiveTurns";
import { useSidebar } from "./context";

const EMPTY_PLACE: ChatPlace = { branch: "", worktree: false, server: false, pr: null };

function useBranchPullRequest(path: string, branch: string): ChatPullRequest | null {
  const [pr, setPr] = useState<ChatPullRequest | null>(null);
  useEffect(() => {
    const name = branch.trim();
    if (!path || !name) {
      setPr(null);
      return;
    }
    let cancel = false;
    void api.gitPullRequestsCached(path).then(
      (rows) => {
        if (!cancel) setPr(pullRequestForBranch(rows, name));
      },
      () => {
        if (!cancel) setPr(null);
      },
    );
    return () => {
      cancel = true;
    };
  }, [path, branch]);
  return pr;
}

export function ProjectConversations({
  conversations,
  path,
  dimmed,
  archivedView,
  reorderable = true,
  todoByChat,
  loadingId = "",
  selectedKeys,
  onSelectChat,
  onArchiveSelected,
  place = EMPTY_PLACE,
  subagentChats = [],
}: {
  conversations: ConversationSummary[];
  path?: string;
  dimmed: boolean;
  archivedView?: boolean;
  /** Finished order is a view, so dragging would fight it. */
  reorderable?: boolean;
  todoByChat: Record<string, TodoBadge>;
  loadingId?: string;
  selectedKeys?: ReadonlySet<string>;
  onSelectChat?: (path: string, id: string, mods: { toggle: boolean; range: boolean }) => void;
  onArchiveSelected?: (id: string, archived: boolean) => void;
  /** Branch and location for every chat in this project. The pull request is filled from the cache. */
  place?: Omit<ChatPlace, "pr">;
  /** Subagent chats for this project. They stay off the list and hang off the parent row. */
  subagentChats?: ConversationSummary[];
}) {
  const {
    activeId,
    archiveChat,
    openSidebarChat,
    removeChat,
    reorderChats,
    runningTurns,
    unseenFinished,
    openListedChat,
    workspace,
  } = useSidebar();
  const liveTurns = useSidebarTurns(runningTurns);
  const actions = useRef({
    archiveChat,
    openSidebarChat,
    removeChat,
    reorderChats,
    openListedChat,
  });
  actions.current = {
    archiveChat,
    openSidebarChat,
    removeChat,
    reorderChats,
    openListedChat,
  };
  const handlers = useMemo(
    () => ({
      onOpen: (id: string) =>
        path ? void actions.current.openSidebarChat(path, id) : actions.current.openListedChat(id),
      onSelect: path && onSelectChat
        ? (id: string, mods: { toggle: boolean; range: boolean }) => onSelectChat(path, id, mods)
        : undefined,
      onDelete: (id: string) => void actions.current.removeChat(id, path),
      onArchive: (id: string, archived: boolean) =>
        onArchiveSelected
          ? onArchiveSelected(id, archived)
          : void actions.current.archiveChat(id, archived, path),
      onReorder: (fromId: string, toId: string) => void actions.current.reorderChats(fromId, toId, path),
    }),
    [path, onSelectChat, onArchiveSelected],
  );
  const runningPreview = useMemo(
    () => (id: string) => conversationActivityLabel(liveTurns[id]?.activity),
    [liveTurns],
  );
  const pr = useBranchPullRequest(path || "", place.branch);
  const footer = useMemo(
    (): ChatPlace => ({ ...place, pr }),
    [place, pr],
  );
  const todoFor = useMemo(
    () => (id: string) => {
      const live = runningTurns[id]?.todo;
      if (live) return { done: live.done, total: live.total, finished: false };
      if (id in runningTurns) return null;
      return todoByChat[sidebarTodoKey(path || "", id)] ?? null;
    },
    [runningTurns, todoByChat, path],
  );
  const listActiveId =
    (!path || isSameProject(path, workspace)) && conversations.some((row) => row.id === activeId) ? activeId : "";
  const selectedIds = useMemo(() => {
    if (!path || !selectedKeys) return undefined;
    const ids = new Set<string>();
    for (const row of conversations) {
      if (selectedKeys.has(chatSelectionKey(path, row.id))) ids.add(row.id);
    }
    return ids;
  }, [conversations, path, selectedKeys]);

  return (
    <ConversationList
      conversations={conversations}
      activeId={listActiveId}
      runningIds={runningTurns}
      unseenIds={unseenFinished}
      loadingId={loadingId}
      runningPreview={runningPreview}
      todoFor={todoFor}
      showSettings={dimmed}
      archivedView={archivedView}
      reorderable={reorderable}
      selectedIds={selectedIds}
      {...handlers}
      place={footer}
      subagentChats={subagentChats}
    />
  );
}
