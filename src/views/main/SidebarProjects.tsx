import { useEffect, useMemo, useRef, useState } from "react";
import { AllProjectsList } from "../../components/AllProjectsList";
import {
  archiveTargets,
  chatSelectionKey,
  focusedProjectGroups,
  sameChatSelection,
  groupOwningPath,
  isSameProject,
  matchesSidebarQuery,
  nestGroupedProjects,
  nextChatSelection,
  orderSidebarChats,
  sidebarFocusPath,
  visibleConversations,
  type ChatSelection,
  type ProjectChatGroup,
  type SidebarActivityItem,
  type SidebarChatOrder,
} from "../../lib/all-projects";
import { serverDisplayName } from "../../lib/chat-place";
import { projectKey } from "../../lib/core";
import { forgetPaneWorkspace } from "../../lib/pane-sessions";
import { saveConversation } from "../../lib/prefs";
import { projectGitKey, type ProjectGit } from "../../lib/project-git";
import { publishProjectGroups, useProjectGroups } from "../../lib/project-groups";
import type { TodoBadge } from "../../lib/todo";
import * as api from "../../lib/tauri";
import type { ConversationSummary, GitWorktree } from "../../lib/tauri";
import { groupProjectsByWorktree, publishWorktreeChats, worktreeSidebarChats, type WorktreeChild } from "../../lib/worktree.ts";
import { useApp } from "../../state/app-state";
import { ProjectConversations } from "./ProjectConversations";
import { useSidebar } from "./context";

function chatIdsOnOtherProjects(groups: readonly { path: string; conversations: { id: string }[] }[], path: string) {
  const ids = new Set<string>();
  for (const group of groups) {
    if (isSameProject(group.path, path)) continue;
    for (const row of group.conversations) if (row.id) ids.add(row.id);
  }
  return ids;
}

/** Projects grouped the way the sidebar used to list them, with their chats underneath. */
export function SidebarProjects({
  groups,
  query,
  activity,
  focusPath,
  favoritePaths = [],
  onToggleFavorite,
  archiveOpen,
  setArchiveOpen,
  gitByProject,
  logoRefresh,
  worktreesByRepo,
  worktreeChats,
  setWorktreeChats,
  chatOrder,
  todoByChat,
  fullPage,
  onWorktreesChanged,
}: {
  groups: ProjectChatGroup[];
  query: string;
  activity: readonly SidebarActivityItem[];
  focusPath: string;
  favoritePaths?: readonly string[];
  onToggleFavorite?: (path: string) => void;
  archiveOpen: Record<string, boolean>;
  setArchiveOpen: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void;
  gitByProject: Record<string, ProjectGit>;
  logoRefresh: number;
  worktreesByRepo: Record<string, GitWorktree[]>;
  worktreeChats: Record<string, ConversationSummary[]>;
  setWorktreeChats: (
    next: Record<string, ConversationSummary[]> | ((prev: Record<string, ConversationSummary[]>) => Record<string, ConversationSummary[]>),
  ) => void;
  chatOrder: SidebarChatOrder;
  todoByChat: Record<string, TodoBadge>;
  fullPage: boolean;
  onWorktreesChanged: () => void;
}) {
  const { setFlash } = useApp();
  const {
    activeId,
    archiveChats,
    collapsedProjects,
    deleteProjectFromSidebar,
    relocateProject,
    forgetProjectRow,
    legacyProjectsRoot,
    openingId,
    openProjectFromSidebar,
    rememberOpenedProject,
    openProjectSettings,
    projectsRoot,
    reorderProjects,
    startNewChat,
    switchToProject,
    toggleProjectCollapsed,
    workspace,
  } = useSidebar();
  const projectGroups = useProjectGroups();
  const [picked, setPicked] = useState<ChatSelection[]>([]);
  const pickAnchor = useRef<ChatSelection | null>(null);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // Tab clicks change the open chat without going through the row click, which is
  // what normally sets this selection. Follow the open chat so the highlight moves.
  useEffect(() => {
    if (!activeId || !workspace) return;
    const next = { path: workspace, id: activeId };
    const already = pickedRef.current.some((row) => row.id === activeId && isSameProject(row.path, workspace));
    if (already) return;
    pickAnchor.current = next;
    setPicked([next]);
  }, [activeId, workspace]);

  const searching = query.trim().length > 0;
  const nested = useMemo(() => nestGroupedProjects(groups, projectGroups), [groups, projectGroups]);
  const listedKey = useMemo(() => {
    const keys: string[] = [];
    const push = (path: string, rows: { id: string }[]) => {
      for (const row of rows) keys.push(chatSelectionKey(path, row.id));
    };
    for (const group of groups) {
      push(group.path, group.conversations);
      for (const member of nested.byGroup.get(projectKey(group.path)) ?? []) push(member.path, member.conversations);
    }
    for (const [path, rows] of Object.entries(worktreeChats)) push(path, rows);
    return keys.join("\n");
  }, [groups, nested, worktreeChats]);
  // A deleted chat must leave the selection. An empty list is a load gap, not proof it is gone.
  useEffect(() => {
    const live = new Set(listedKey.split("\n").filter(Boolean));
    setPicked((prev) => {
      if (!prev.length) return prev;
      const next = prev.filter((row) => {
        if (live.has(chatSelectionKey(row.path, row.id))) return true;
        const known =
          groups.some((group) => isSameProject(group.path, row.path)) ||
          [...nested.byGroup.values()].some((members) => members.some((member) => isSameProject(member.path, row.path))) ||
          Object.keys(worktreeChats).some((path) => isSameProject(path, row.path));
        return !known;
      });
      if (next.length === prev.length) return prev;
      if (pickAnchor.current && !next.some((row) => sameChatSelection(row, pickAnchor.current!))) {
        pickAnchor.current = next[0] ?? null;
      }
      return next;
    });
  }, [listedKey, groups, nested, worktreeChats]);
  const activeFocus = sidebarFocusPath(focusPath, groups);
  const focusOwner = groupOwningPath(activeFocus, projectGroups);
  const listedGroups = focusedProjectGroups(nested.top, focusOwner || activeFocus);
  const shownGroups = useMemo(() => {
    if (!searching) return listedGroups;
    const open = new Set(
      activity.filter((item) => matchesSidebarQuery(query, item.title)).map((item) => projectKey(item.path)),
    );
    return listedGroups.filter((group) => {
      const members = nested.byGroup.get(projectKey(group.path)) ?? [];
      return (
        matchesSidebarQuery(query, group.name, group.path) ||
        open.has(projectKey(group.path)) ||
        group.conversations.some((row) => !row.archived && matchesSidebarQuery(query, row.title)) ||
        members.some(
          (member) =>
            matchesSidebarQuery(query, member.name, member.path) ||
            member.conversations.some((row) => !row.archived && matchesSidebarQuery(query, row.title)),
        )
      );
    });
  }, [searching, listedGroups, activity, query, nested]);

  function toggleArchive(path: string) {
    const key = projectKey(path);
    setArchiveOpen((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function worktreesFor(path: string): WorktreeChild[] {
    const key = projectKey(path);
    const list =
      worktreesByRepo[key] ??
      Object.values(worktreesByRepo).find((rows) => rows.some((row) => row.main && projectKey(row.path) === key));
    if (!list) return [];
    return groupProjectsByWorktree([{ name: "", path }], { [key]: list })[0]?.children ?? [];
  }

  function removeWorktree(path: string) {
    const list = Object.values(worktreesByRepo).find((rows) =>
      rows.some((row) => projectKey(row.path) === projectKey(path)),
    );
    const owner = list?.find((row) => row.main)?.path || workspace;
    // The open folder is the one being deleted. Leave it before git removes the directory.
    if (isSameProject(path, workspace) && owner && !isSameProject(owner, path)) switchToProject(owner);
    void api
      .gitWorktreeRemove(owner, path)
      .then(() => {
        const gone = projectKey(path);
        setWorktreeChats((prev) => {
          if (!(gone in prev)) return prev;
          const next = { ...prev };
          delete next[gone];
          queueMicrotask(() => publishWorktreeChats(next));
          return next;
        });
        saveConversation(path, "");
        forgetPaneWorkspace(path);
        onWorktreesChanged();
      })
      .catch((err) => setFlash({ kind: "err", text: String(err) }));
  }

  const groupsRef = useRef(shownGroups);
  groupsRef.current = shownGroups;
  const archiveOpenRef = useRef(archiveOpen);
  archiveOpenRef.current = archiveOpen;
  const worktreeChatsRef = useRef(worktreeChats);
  worktreeChatsRef.current = worktreeChats;
  const nestedRef = useRef(nested);
  nestedRef.current = nested;

  function visibleOrder(): ChatSelection[] {
    const out: ChatSelection[] = [];
    const push = (path: string, rows: ConversationSummary[]) => {
      for (const row of rows) out.push({ path, id: row.id });
    };
    for (const group of groupsRef.current) {
      const showArchived = Boolean(archiveOpenRef.current[projectKey(group.path)]);
      push(group.path, visibleConversations(group.conversations, showArchived));
      if (showArchived) continue;
      for (const member of nestedRef.current.byGroup.get(projectKey(group.path)) ?? []) {
        const memberArchived = Boolean(archiveOpenRef.current[projectKey(member.path)]);
        push(member.path, visibleConversations(member.conversations, memberArchived));
      }
      const listedOnProject = new Set(group.conversations.map((row) => row.id));
      const listedElsewhere = chatIdsOnOtherProjects(groups, group.path);
      for (const child of worktreesFor(group.path) ?? []) {
        push(
          child.path,
          visibleConversations(
            worktreeSidebarChats(child.path, worktreeChatsRef.current, listedOnProject, listedElsewhere),
            false,
          ),
        );
      }
    }
    return out;
  }

  function selectChat(path: string, id: string, mods: { toggle: boolean; range: boolean }) {
    const clicked = { path, id };
    const next = nextChatSelection(pickedRef.current, pickAnchor.current, clicked, visibleOrder(), mods);
    pickAnchor.current = next.anchor;
    setPicked(next.selected);
  }

  const selectedKeys = useMemo(
    () => new Set(picked.map((row) => chatSelectionKey(row.path, row.id))),
    [picked],
  );

  function archiveSelected(path: string, id: string, archived: boolean, selected: ChatSelection[]) {
    const targets = archiveTargets(selected, { path, id });
    setPicked([]);
    pickAnchor.current = null;
    void archiveChats(targets, archived).then((failed: { path: string; id: string }[] | undefined) => {
      const missed = new Set((failed ?? []).map((row) => chatSelectionKey(row.path, row.id)));
      const applied = targets.filter((row) => !missed.has(chatSelectionKey(row.path, row.id)));
      if (!applied.length) return;
      const touched = new Set(applied.map((row) => projectKey(row.path)));
      setWorktreeChats((prev) => {
        if (!Object.keys(prev).some((key) => touched.has(key))) return prev;
        const next = { ...prev };
        for (const key of touched) {
          if (!next[key]) continue;
          next[key] = next[key].map((row) => {
            const hit = applied.some((target) => target.id === row.id && projectKey(target.path) === key);
            return hit ? { ...row, archived } : row;
          });
        }
        queueMicrotask(() => publishWorktreeChats(next));
        return next;
      });
    });
  }

  async function refreshGroups() {
    publishProjectGroups(await api.listProjectGroups());
  }

  async function createGroup(name: string, paths: string[]) {
    try {
      const row = await api.createProjectGroup(name, paths);
      rememberOpenedProject(row.path, row.name);
      await refreshGroups();
      openProjectFromSidebar(row.path);
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  async function addToGroup(group: string, path: string) {
    try {
      await api.addGroupMember(group, path);
      await refreshGroups();
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  async function removeMember(group: string, path: string) {
    try {
      await api.removeGroupMember(group, path);
      await refreshGroups();
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  async function deleteGroup(path: string) {
    try {
      await api.deleteProjectGroup(path);
      await forgetProjectRow(path);
      await refreshGroups();
      if (isSameProject(path, workspace)) {
        const next = groups.find((group) => !isSameProject(group.path, path));
        if (next) openProjectFromSidebar(next.path);
      }
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  return (
    <AllProjectsList
      groups={shownGroups}
      focusPath={activeFocus}
      favoritePaths={favoritePaths}
      onToggleFavorite={onToggleFavorite}
      activeWorkspace={workspace}
      projectsRoot={projectsRoot}
      legacyProjectsRoot={legacyProjectsRoot}
      collapsed={collapsedProjects}
      onToggleCollapsed={toggleProjectCollapsed}
      onOpenProject={openProjectFromSidebar}
      onNewChat={(path) => void startNewChat("chat", path)}
      onCaptain={(path) => void startNewChat("captain", path)}
      onOpenSettings={openProjectSettings}
      onRelocateProject={(from, to) => relocateProject(from, to)}
      onDeleteProject={(path, mode) => {
        const gone = mode === "worktrees" ? (worktreesFor(path) ?? []).map((child) => projectKey(child.path)) : [];
        void deleteProjectFromSidebar(path, mode).then(() => {
          if (mode !== "worktrees") return;
          if (gone.length) {
            setWorktreeChats((prev) => {
              if (!gone.some((key) => key in prev)) return prev;
              const next = { ...prev };
              for (const key of gone) delete next[key];
              queueMicrotask(() => publishWorktreeChats(next));
              return next;
            });
          }
          onWorktreesChanged();
        });
      }}
      onReorderProject={(fromPath, toPath) => void reorderProjects(fromPath, toPath)}
      archiveOpen={archiveOpen}
      onToggleArchive={toggleArchive}
      gitByProject={gitByProject}
      chatQuery={searching ? query : ""}
      logoRefresh={logoRefresh}
      membersFor={(path) => nested.byGroup.get(projectKey(path)) ?? []}
      projectGroups={projectGroups}
      onCreateGroup={(name, paths) => void createGroup(name, paths)}
      onAddToGroup={(group, path) => void addToGroup(group, path)}
      onRemoveMember={(group, path) => void removeMember(group, path)}
      onDeleteGroup={(path) => void deleteGroup(path)}
      worktreesFor={worktreesFor}
      onRemoveWorktree={removeWorktree}
      renderWorktree={(child, owner) => {
        const owned = worktreeSidebarChats(
          child.path,
          worktreeChats,
          new Set(owner.conversations.map((row) => row.id)),
          chatIdsOnOtherProjects(groups, owner.path),
        );
        return (
        <div>
          <ProjectConversations
            conversations={orderSidebarChats(visibleConversations(owned, false), chatOrder)}
            subagentChats={owned.filter((row) => row.kind === "subagent")}
            path={child.path}
            place={{
              branch: child.branch,
              worktree: true,
              server: Boolean(owner.remote || owner.server),
              serverName: serverDisplayName(owner.server),
              ahead: gitByProject[projectGitKey(child.path)]?.ahead,
              behind: gitByProject[projectGitKey(child.path)]?.behind,
              dirty: gitByProject[projectGitKey(child.path)]?.dirty,
            }}
            dimmed={fullPage}
            reorderable={chatOrder !== "finished"}
            todoByChat={todoByChat}
            loadingId={isSameProject(child.path, workspace) ? openingId : ""}
            selectedKeys={selectedKeys}
            onSelectChat={selectChat}
            onArchiveSelected={(id, archived) => archiveSelected(child.path, id, archived, pickedRef.current)}
          />
        </div>
        );
      }}
      renderList={(group, { showArchived, place }) => (
        <ProjectConversations
          conversations={orderSidebarChats(visibleConversations(group.conversations, showArchived), chatOrder)}
          subagentChats={group.conversations.filter((row) => row.kind === "subagent")}
          path={group.path}
          place={place}
          dimmed={fullPage}
          archivedView={showArchived}
          reorderable={chatOrder !== "finished"}
          todoByChat={todoByChat}
          loadingId={isSameProject(group.path, workspace) ? openingId : ""}
          selectedKeys={selectedKeys}
          onSelectChat={selectChat}
          onArchiveSelected={(id, archived) => archiveSelected(group.path, id, archived, pickedRef.current)}
        />
      )}
    />
  );
}
