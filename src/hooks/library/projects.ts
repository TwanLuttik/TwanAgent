import { moveById, projectKey } from "../../lib/core";
import { adoptSavedProject, expandCollapsedProject, isLinkedWorktreePath, isSameProject, moveProjectGroup, expectSidebarChat, relocateProjectGroup, removeProjectGroup, toggleCollapsedProject, upsertProjectGroup } from "../../lib/all-projects";
import { acceptCreatedChat, rememberChatCheckout } from "../../lib/worktree";
import { closeEditorTab, emptyEditor, requestCloseEditorTab, selectChatTab } from "../../lib/editor";
import { isGlobalCaptainHome } from "../../lib/captain-profile";
import { forgetPaneWorkspace, movePaneWorkspace } from "../../lib/pane-sessions";
import { shellSessions } from "../../lib/shell-terminal";
import { resetComposerDrafts } from "../../lib/composer-draft";
import { liveTurnMessages } from "../../lib/turn";
import { cancelDeferredTranscript, clearTranscriptPreview } from "../../lib/transcript-open";
import { publishProjectGroups } from "../../lib/project-groups";
import { publishWorktreeList, worktreeForPath, worktreeListsFor } from "../../lib/worktree";
import type { GitWorktree } from "../../lib/tauri";
import { loadCollapsedProjects, clearFolderChatPointer, loadConversation, loadRecentWorkspaces, pushRecentWorkspace, removeRecentWorkspace, rewriteStoredProjectPaths, saveCollapsedProjects, saveConversation, saveWorkspace } from "../../lib/prefs";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import { emptySubagentDock, toggleSubagentExpanded } from "../../lib/subagent";
import type { LibraryScope } from "./scope";

export function bindProjectActions(scope: LibraryScope) {
  const {
    workspace,
    conversations,
    allProjectGroups,
    activeId,
    runningTurns,
    pendingClosePath,
    dirtyFiles,
    reloadConversations,
    keepDraftProjectRef,
    sidebarLoadedForRef,
    runningWsRef,
    workspaceRef,
    activeIdRef,
    runningIdRef,
    abortRef,
    turnsRef,
    turnMessagesRef,
    liveByChatRef,
    subagentsByChatRef,
    conversationsRef,
    setWorkspace,
    setConversations,
    setAllProjectGroups,
    setMessages,
    setActiveId,
    setRunningId,
    setEditor,
    setDirtyFiles,
    setPendingClosePath,
    setFolderOpen,
    dismissProjectSettings,
    setCollapsedProjects,
    setRecents,
    setDrafts,
    setPastesByChat,
    setDraftImages,
    setUsageByChat,
    setStreamText,
    setStreamReasoning,
    setLiveTools,
    setRunningActivity,
    setTurnStartedAt,
    setSubagents,
    setExpandedAgents,
    setOpeningId,
    rememberTabHome,
    paintedChatsRef,
    editorRef,
    setFlash,
    bumpFiles,
    editorsByProjectRef,
    shownMessages,
    expandProjectRef,
  } = scope;

  function closeFileTab(path: string) {
    const asked = requestCloseEditorTab(pendingClosePath, path, Boolean(dirtyFiles[path]));
    setPendingClosePath(asked.pending);
    if (!asked.close) return;
    setDirtyFiles((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setEditor((prev) => closeEditorTab(prev, path));
  }

  function openFolder() {
    setFolderOpen(true);
  }

  async function reorderProjects(fromPath: string, toPath: string) {
    const next = moveProjectGroup(allProjectGroups, fromPath, toPath);
    if (next === allProjectGroups) return;
    setAllProjectGroups(next);
    try {
      await api.reorderProjects(next.map((group) => group.path));
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  function toggleProjectCollapsed(path: string) {
    setCollapsedProjects((keys) => {
      const next = toggleCollapsedProject(keys, path);
      saveCollapsedProjects(next);
      return next;
    });
  }

  function expandProject(path: string) {
    setCollapsedProjects((keys) => {
      const next = expandCollapsedProject(keys, path);
      if (next.length !== keys.length) saveCollapsedProjects(next);
      return next;
    });
  }

  function projectConversations(path: string): ConversationSummary[] {
    if (isSameProject(path, workspace)) return conversations;
    return allProjectGroups.find((group) => isSameProject(group.path, path))?.conversations ?? [];
  }

  function applyProjectData(path: string, nextConversations: ConversationSummary[]) {
    if (isSameProject(path, workspace)) {
      setConversations(nextConversations);
      return;
    }
    setAllProjectGroups((prev) => upsertProjectGroup(prev, path, { conversations: nextConversations }));
  }

  function showSubagents(id: string) {
    const dock = subagentsByChatRef.current.get(id) ?? emptySubagentDock();
    setSubagents(dock.agents);
    setExpandedAgents(dock.expanded);
  }

  function hideSubagents() {
    // Already empty stays the same value, or every chat switch renders once more.
    setSubagents((prev) => (prev.length ? [] : prev));
    setExpandedAgents((prev) => (Object.keys(prev).length ? {} : prev));
  }

  function toggleSubagent(agentId: string) {
    if (!activeId) return;
    const dock = toggleSubagentExpanded(subagentsByChatRef.current, activeId, agentId);
    setSubagents(dock.agents);
    setExpandedAgents(dock.expanded);
  }

  function releaseProject(path: string) {
    if (!isSameProject(runningWsRef.current, path)) return;
    abortRef.current?.abort();
    scope.hideSubagents();
  }

  function clearWorkspace() {
    releaseProject(workspace);
    saveWorkspace("");
    setWorkspace("");
    setEditor(emptyEditor());
    setDirtyFiles({});
    setPendingClosePath(null);
    if (!runningWsRef.current) scope.hideSubagents();
    resetComposerDrafts();
    setDrafts({});
    setPastesByChat({});
    setDraftImages({});
    setUsageByChat({});
    setConversations([]);
    setActiveId("");
    setMessages([]);
    setFolderOpen(false);
  }

  async function deleteProjectFromSidebar(path: string, mode: "list" | "files" | "worktrees" = "list") {
    if (mode === "worktrees") {
      try {
        await api.deleteProjectWorktrees(path);
      } catch (e) {
        setFlash({ kind: "err", text: String(e) });
        return;
      }
      return;
    }
    dismissProjectSettings(path, isSameProject);
    try {
      // Deleting files removes the folder. Removing from the list only forgets it,
      // including a project the app created. The folder stays until the user asks.
      if (mode === "files") {
        await api.deleteProject(path);
      } else {
        await api.removeProject(path);
        await api.forgetWorkspace(path).catch(() => false);
      }
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
      return;
    }
    saveConversation(path, "");
    void shellSessions.disposeWorkspace(path);
    forgetPaneWorkspace(path);
    const leftover = removeRecentWorkspace(path);
    setRecents(leftover);
    setAllProjectGroups((prev) => removeProjectGroup(prev, path));
    setCollapsedProjects((keys) => {
      const next = expandCollapsedProject(keys, path);
      saveCollapsedProjects(next);
      return next;
    });
    releaseProject(path);
    if (!isSameProject(path, workspace)) return;
    const nextPath =
      leftover[0] || allProjectGroups.find((group) => !isSameProject(group.path, path))?.path || "";
    if (nextPath) applyWorkspace(nextPath);
    else clearWorkspace();
  }

  /**
   * A new chat that has not been saved yet. Picking a project only remembers where
   * the first prompt should land. It must not open a chat that project already has.
   */
  function assignDraftProject(path: string, opened?: { name?: string; remote?: boolean }) {
    if (!path) return;
    // `opened` marks a project just created or picked in a dialog. The list was loaded
    // before it existed, and without a row the composer shows the bare folder name.
    if (opened && !isLinkedWorktreePath(path, worktreeListsFor(path))) {
      rememberOpenedProject(path, opened.name, opened.remote);
    }
    if (isSameProject(path, workspace)) return;
    // Remember the project for the first prompt only. Opening the folder, reloading
    // its chats, or swapping the composer would move the empty chat on screen.
    keepDraftProjectRef.current = true;
    saveWorkspace(path);
    setRecents(pushRecentWorkspace(path));
    setWorkspace(path);
    expandProject(path);
  }

  /** Keep the open chat when its worktree folder is renamed out from under it. */
  function retargetOpenChat(from: string, to: string, chatId: string) {
    if (!chatId || !isSameProject(from, workspaceRef.current)) return;
    sidebarLoadedForRef.current = to;
    saveWorkspace(to);
    setRecents(pushRecentWorkspace(to));
    setWorkspace(to);
    setAllProjectGroups((prev) => {
      const current = prev.find((group) => isSameProject(group.path, from));
      const kept = prev.filter((group) => !isSameProject(group.path, from));
      return upsertProjectGroup(kept, to, {
        name: current?.name,
        conversations: current?.conversations ?? conversationsRef.current,
        journeys: current?.journeys ?? [],
      });
    });
    expandProject(to);
  }

  /**
   * An editing send opened a linked checkout. The chat follows that folder.
   * The main project stays where it is. A background chat does not steal the screen.
   */
  function placeChatOnWorktree(from: string, to: string, worktrees: GitWorktree[], chatId: string) {
    if (!chatId || !to || isSameProject(from, to)) return;
    const row =
      conversationsRef.current.find((item) => item.id === chatId) ??
      allProjectGroups.flatMap((group) => group.conversations ?? []).find((item) => item.id === chatId);
    if (row) acceptCreatedChat(to, row, worktrees);
    else if (worktrees.length) publishWorktreeList(to, worktrees);
    rememberChatCheckout(chatId, to);
    rememberTabHome(chatId, to);
    expectSidebarChat(chatId);
    clearFolderChatPointer(from, chatId);
    saveConversation(to, chatId);
    bumpFiles();
    setAllProjectGroups((prev) =>
      prev.map((group) => {
        if (isSameProject(group.path, to)) {
          if (!row || group.conversations.some((item) => item.id === chatId)) return group;
          return { ...group, conversations: [row, ...group.conversations] };
        }
        if (!isSameProject(group.path, from)) return group;
        if (!group.conversations.some((item) => item.id === chatId)) return group;
        return { ...group, conversations: group.conversations.filter((item) => item.id !== chatId) };
      }),
    );
    const onScreen = !activeIdRef.current || activeIdRef.current === chatId;
    if (!onScreen) {
      if (isSameProject(from, workspaceRef.current)) {
        conversationsRef.current = conversationsRef.current.filter((item) => item.id !== chatId);
        setConversations(conversationsRef.current);
      }
      return;
    }
    const destination = allProjectGroups.find((group) => isSameProject(group.path, to));
    const others = (destination?.conversations ?? []).filter((item) => item.id !== chatId);
    const kept = row ? [row, ...others] : others;
    conversationsRef.current = kept.length ? kept : conversationsRef.current.filter((item) => item.id === chatId);
    setConversations(conversationsRef.current);
    paintedChatsRef.current.add(chatId);
    sidebarLoadedForRef.current = to;
    saveWorkspace(to);
    setRecents(pushRecentWorkspace(to));
    if (!isSameProject(to, workspaceRef.current)) {
      const fromKey = projectKey(workspaceRef.current);
      if (fromKey) editorsByProjectRef.current[fromKey] = editorRef.current;
      const restored = editorsByProjectRef.current[projectKey(to)];
      setEditor(selectChatTab(restored ?? emptyEditor()));
    }
    setWorkspace(to);
    const main = worktrees.find((item) => item.main)?.path || worktreeListsFor(to).find((item) => item.main)?.path || "";
    if (main) expandProject(main);
  }

  /** A reply named this checkout after it was created. Move the branch and follow the folder. */
  async function adoptWorktreeName(ws: string, branch: string) {
    const name = branch.trim();
    if (!ws || !name) return;
    const current = worktreeForPath(ws, worktreeListsFor(ws));
    if (!current || current.main || current.detached) return;
    if ((current.branch ?? "").trim() === name) return;
    const chatId = runningIdRef.current;
    try {
      const renamed = await api.gitWorktreeRename(ws, ws, name);
      publishWorktreeList(renamed.opened || ws, renamed.worktrees);
      bumpFiles();
      if (renamed.opened && !isSameProject(renamed.opened, ws)) {
        retargetOpenChat(ws, renamed.opened, chatId);
        if (chatId) {
          rememberChatCheckout(chatId, renamed.opened);
          rememberTabHome(chatId, renamed.opened);
        }
      }
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
    }
  }

  function applyWorkspace(path: string, preferId = "", name = "", remote = false) {
    keepDraftProjectRef.current = false;
    const globalCaptain = isGlobalCaptainHome(path);
    const savedId = preferId || (globalCaptain ? "" : loadConversation(path));
    // Create, clone, and open all land here. The sidebar list is loaded once at
    // startup, so a folder that did not exist then never appears unless we add it now.
    // A linked checkout stays under its repo instead of becoming its own project.
    // A global captain has no project, so it must not become a sidebar folder.
    if (!globalCaptain && !isLinkedWorktreePath(path, worktreeListsFor(path))) rememberOpenedProject(path, name, remote);
    if (!isSameProject(path, workspace)) {
      // A chat still loading for the project being left must not land here.
      scope.openGeneration.current += 1;
      if (scope.openingChatRef.current) clearTranscriptPreview(scope.openingChatRef.current);
      cancelDeferredTranscript();
      scope.openingChatRef.current = "";
      const entering = allProjectGroups.find((group) => isSameProject(group.path, path));
      // Show the project we are opening from the rows it already has, in this same
      // update. Clearing first would paint the empty gap onto the cloud project.
      if (entering && entering.conversations.length > 0) {
        // The live ref still lists the project being left until the next render.
        // Opening one of these chats would otherwise keep that project's model.
        conversationsRef.current = entering.conversations;
        setConversations(entering.conversations);
        sidebarLoadedForRef.current = entering.path;
      } else {
        sidebarLoadedForRef.current = "";
      }
      setStreamText("");
      setStreamReasoning("");
      setLiveTools([]);
      if (!isSameProject(runningWsRef.current, workspace)) scope.hideSubagents();
      const foregroundHere =
        isSameProject(runningWsRef.current, path) &&
        runningIdRef.current &&
        liveByChatRef.current.has(runningIdRef.current);
      const prefer =
        (savedId && liveByChatRef.current.has(savedId) && savedId) ||
        (foregroundHere ? runningIdRef.current : "") ||
        "";
      const live = prefer
        ? liveTurnMessages({
            workspace: path,
            conversationId: prefer,
            runningWorkspace: runningWsRef.current,
            runningId: runningIdRef.current,
            live: turnMessagesRef.current,
            liveByChat: liveByChatRef.current,
          })
        : null;
      if (live && prefer) {
        const cached = liveByChatRef.current.get(prefer);
        const group = allProjectGroups.find((row) => isSameProject(row.path, path));
        scope.showOpenedChatSettings(prefer, group?.conversations.find((row) => row.id === prefer));
        setActiveId(prefer);
        runningIdRef.current = prefer;
        setRunningId(prefer);
        abortRef.current = turnsRef.current.get(prefer) ?? null;
        setMessages(live);
        setStreamText(cached?.streamText ?? "");
        setStreamReasoning(cached?.streamReasoning ?? "");
        setLiveTools(cached?.liveTools ?? []);
        setRunningActivity(cached?.activity ?? null);
        setTurnStartedAt(runningTurns[prefer]?.startedAt ?? 0);
        scope.showSubagents(prefer);
        paintedChatsRef.current.add(prefer);
        setOpeningId("");
      } else if (savedId && shownMessages.current.get(savedId)?.length) {
        const shown = shownMessages.current.get(savedId) ?? [];
        scope.showChatSettings(entering?.conversations.find((row) => row.id === savedId), savedId);
        setActiveId(savedId);
        setMessages(shown);
        paintedChatsRef.current.add(savedId);
        setOpeningId("");
        setRunningActivity(null);
        setTurnStartedAt(0);
        scope.hideSubagents();
      } else if (savedId && entering?.conversations.some((row) => row.id === savedId)) {
        // The row is selected, but its transcript is not in memory yet. Clearing
        // the list here paints the empty new-chat screen. Keep the previous
        // messages until the cached copy arrives, and mark this chat as opening.
        scope.showChatSettings(entering.conversations.find((row) => row.id === savedId), savedId);
        activeIdRef.current = savedId;
        paintedChatsRef.current.delete(savedId);
        setActiveId(savedId);
        setOpeningId(savedId);
        setRunningActivity(null);
        setTurnStartedAt(0);
        scope.hideSubagents();
      } else {
        setActiveId("");
        setMessages([]);
        setOpeningId("");
        setRunningActivity(null);
        setTurnStartedAt(0);
        scope.hideSubagents();
      }
    }
    if (!globalCaptain) {
      saveWorkspace(path);
      setRecents(pushRecentWorkspace(path));
    }
    setWorkspace(path);
    // Files belong to the project that was open. Put those back when we return,
    // instead of throwing them away and rebuilding the editor on the click.
    if (!isSameProject(path, workspace)) {
      const fromKey = projectKey(workspace);
      if (fromKey) editorsByProjectRef.current[fromKey] = editorRef.current;
      const restored = editorsByProjectRef.current[projectKey(path)];
      setEditor(savedId ? selectChatTab(restored ?? emptyEditor()) : (restored ?? emptyEditor()));
    } else if (savedId) {
      setEditor((prev) => selectChatTab(prev));
    }
    setPendingClosePath(null);
    setFolderOpen(false);
    // A linked checkout stays collapsed under its repo. Expanding it here is the
    // flash of a folder before the conversation settles back underneath.
    if (!globalCaptain && !isLinkedWorktreePath(path, worktreeListsFor(path))) expandProject(path);
  }

  /** Take a linked checkout out of the project list. The folder and its chats stay. */
  async function forgetProjectRow(path: string) {
    if (!path) return;
    try {
      await api.removeProject(path);
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
      return;
    }
    setAllProjectGroups((prev) => removeProjectGroup(prev, path));
  }

  /** Point a saved project at a folder that still exists. Chats and the open workspace follow it. */
  async function relocateProject(from: string, to: string) {
    const next = await api.relocateProject(from, to);
    rewriteStoredProjectPaths([{ from, to: next.path }]);
    movePaneWorkspace(from, next.path);
    const fromKey = projectKey(from);
    const toKey = projectKey(next.path);
    const savedEditor = editorsByProjectRef.current[fromKey];
    if (savedEditor && fromKey !== toKey) {
      if (!editorsByProjectRef.current[toKey]) editorsByProjectRef.current[toKey] = savedEditor;
      delete editorsByProjectRef.current[fromKey];
    }
    setAllProjectGroups((prev) => relocateProjectGroup(prev, from, { path: next.path, name: next.name }));
    setCollapsedProjects(loadCollapsedProjects());
    setRecents(loadRecentWorkspaces());
    try {
      publishProjectGroups(await api.listProjectGroups());
    } catch {
      // The sidebar row already points at the new folder.
    }
    applyWorkspace(next.path, "", next.name);
  }

  function rememberOpenedProject(path: string, name = "", remote = false) {
    if (!path || isGlobalCaptainHome(path)) return;
    const known = allProjectGroups.find((group) => isSameProject(group.path, path));
    if (!known || (remote && !known.server)) {
      void Promise.all([
        api.listProjects().catch(() => []),
        api.listRemoteProjects().catch(() => []),
        api.listMachines().catch(() => []),
      ]).then(([saved, remotes, machines]) =>
        setAllProjectGroups((prev) => adoptSavedProject(prev, path, saved, remotes, machines)),
      );
    }
    setAllProjectGroups((prev) => {
      if (prev.some((group) => isSameProject(group.path, path))) {
        if (!remote) return prev;
        return prev.map((group) => (isSameProject(group.path, path) ? { ...group, remote: true } : group));
      }
      return upsertProjectGroup(prev, path, {
        name: name || undefined,
        remote: remote || undefined,
        conversations: [],
        journeys: [],
      });
    });
    setRecents(pushRecentWorkspace(path));
  }

  function openProjectFromSidebar(path: string) {
    if (isSameProject(path, workspace)) {
      toggleProjectCollapsed(path);
      return;
    }
    const savedId = loadConversation(path);
    const group = allProjectGroups.find((row) => isSameProject(row.path, path));
    const row = savedId ? group?.conversations.find((item) => item.id === savedId) : undefined;
    const liveHere = isSameProject(runningWsRef.current, path) && liveByChatRef.current.has(runningIdRef.current);
    if (row && !row.archived && group && !group.remote && !group.server && !scope.hostedChatsRef.current && !liveHere) {
      // The same path as a click on the chat: the last turns paint first, and a
      // load still running for the project being left is dropped.
      void scope.openChat(savedId, undefined, path).catch((e) => setFlash({ kind: "err", text: String(e) }));
      return;
    }
    applyWorkspace(path);
  }

  /** Open a folder even when it is already showing. Removing the open worktree leaves for the main checkout first. */
  function switchToProject(path: string) {
    if (!path) return;
    applyWorkspace(path);
  }

  async function reorderChats(fromId: string, toId: string, path = workspace) {
    const rows = projectConversations(path);
    const next = moveById(rows, fromId, toId);
    if (next === rows) return;
    if (!path) return;
    try {
      const saved = await api.reorderConversations(
        path,
        next.map((row) => row.id),
      );
      applyProjectData(path, saved);
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
      if (isSameProject(path, workspace)) await reloadConversations(workspace);
    }
  }
  expandProjectRef.current = expandProject;
  scope.expandProject = expandProject;
  scope.applyWorkspace = applyWorkspace;
  scope.assignDraftProject = assignDraftProject;
  scope.projectConversations = projectConversations;
  scope.applyProjectData = applyProjectData;
  scope.showSubagents = showSubagents;
  scope.hideSubagents = hideSubagents;
  return {
    closeFileTab,
    openFolder,
    toggleProjectCollapsed,
    reorderProjects,
    clearWorkspace,
    deleteProjectFromSidebar,
    relocateProject,
    forgetProjectRow,
    adoptWorktreeName,
    placeChatOnWorktree,
    applyWorkspace,
    assignDraftProject,
    rememberOpenedProject,
    openProjectFromSidebar,
    switchToProject,
    reorderChats,
    toggleSubagent,
  };
}
