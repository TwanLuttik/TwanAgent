import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { isMacOS } from "../components/WindowButtons";
import { chatScrollFor, chatScrollNearBottom, followWhenOpening, isNearBottom, rememberChatScroll } from "../lib/chat-scroll";
import { TRANSCRIPT_PAGE_MESSAGES, cachedTranscript, cachedTranscriptIsLoaded, openedTranscriptIsCurrent, rememberShownTranscript, transcriptTailIsComplete } from "../lib/chat-window";
import { afterInput } from "../lib/after-input";
import { beginTranscriptLoad, cancelDeferredTranscript, clearTranscriptPreview, deferTranscriptCommit, hasDeferredTranscript, noteScreenTranscript, setTranscriptPreview, transcriptOnScreen } from "../lib/transcript-open";
import {
  activityFromToolCall,
  backfillFinishedAt,
  conversationTitleFrom,
  lastChatLine,
  moveById,
  nowIso,
  projectKey,
  type ChatMessage,
} from "../lib/core";
import {
  conversationForOpen,
  expandCollapsedProject,
  isLinkedWorktreePath,
  isSameProject,
  moveProjectGroup,
  patchSidebarConversations,
  sidebarUpdatedAt,
  expectSidebarChat,
  forgetSidebarChat,
  prependChatInGroups,
  prependProjectChat,
  relocateProjectGroup,
  removeProjectGroup,
  renameConversationInGroups,
  patchProjectConversations,
  toggleCollapsedProject,
  upsertProjectGroup,
  type ProjectChatGroup,
} from "../lib/all-projects";
import { parseChatUsage, putChatUsage, usageToPersist, type ChatUsage } from "../lib/context";
import { displayProjectMentions, mentionProjectsNow } from "../lib/project-mention";
import { acceptCreatedChat, chatCheckout, forgetChatCheckout, markWorktreeChatSettled, rememberChatCheckout } from "../lib/worktree";
import { closeEditorTab, emptyEditor, requestCloseEditorTab, selectChatTab, type EditorState } from "../lib/editor";
import { insertCompactionEvent } from "../lib/compact";
import { acceptHostedFrame, appendHostedThought, cutHostedTail, hostedFollowSignal, hostedRejoinView, hostedRunningStartedAt, hostedStatusIsTool, hostedTurnStopped, hostedTurnWasReplaced, registerHostedTailReset, type HostedTailFrame } from "../lib/hosted";
import { persistableCompaction, persistableMessages } from "../lib/image";
import { endTurnClock, rememberTurnClock, setTurnClock } from "../lib/turn-clock";
import { setNewThreadOpen } from "../lib/new-thread-open";
import { forgetPaneWorkspace, movePaneWorkspace } from "../lib/pane-sessions";
import { getLiveStream, setLiveStream, setSecondaryLiveStream } from "../lib/live-stream";
import { closeTabChat, focusedSplitMessages, rememberSplitPane, splitGroupForChat, splitPaneCache, type TabItem } from "../lib/split-pane";
import { shellSessions } from "../lib/shell-terminal";

import { rejoinLocalTurn } from "./useChatSession";
import { canPersistTurn, chatHasRunningTurn, clearPendingForChat, clearUnseenFinished, commitPartialReply, composerChipOwnsChat, composerRowForOpen, composerSettingsForChat, foregroundRunningId, liveTurnMessages, mergeHostedTranscript, messagesShowStream, modelIdForPersist, patchRunningTurn, rememberComposerChipChat, transcriptKeepingLiveTurn, turnModelForOpenedChat, type PendingMessage, type RunningTurn } from "../lib/turn";
import { publishProjectGroups } from "../lib/project-groups";
import { publishWorktreeList, worktreeForPath, worktreeListsFor } from "../lib/worktree";
import type { GitWorktree } from "../lib/tauri";
import { parsePermissionMode, type PermissionMode } from "../lib/permission";
import { emptyGrokPlan, grokPlanFromPayload, planModeEngaged, type GrokPlan } from "../lib/plan";
import { providerProfile } from "../lib/provider";
import { rememberUsedModels, replyModelsUsed } from "../lib/provider-stack";
import { isNewChatHotkey, isSettingsHotkey } from "../lib/hotkeys";
import {
  loadCollapsedProjects,
  loadContextWindow,
  clearFolderChatPointer,
  loadConversation,
  loadEffort,
  loadModel,
  loadPermission,
  loadRecentWorkspaces,
  pushRecentWorkspace,
  removeRecentWorkspace,
  rewriteStoredProjectPaths,
  saveCollapsedProjects,
  saveConversation,
  saveWorkspace,
} from "../lib/prefs";
import * as api from "../lib/tauri";
import type { ConversationSummary } from "../lib/tauri";
import type { ConversationActivity, LiveToolRow } from "../lib/core";
import { emptySubagentDock, toggleSubagentExpanded, type SubagentDockState } from "../lib/subagent";
import { PERSIST_TRAIL_MS, createPersistQueue } from "../lib/persist-queue";

type Update<T> = Dispatch<SetStateAction<T>>;

export type RunTurn = (
  ws: string,
  id: string,
  next: ChatMessage[],
  after?: (done: ChatMessage[]) => Promise<void>,
) => Promise<void>;

export type LibraryDeps = {
  workspace: string;
  conversations: ConversationSummary[];
  allProjectGroups: ProjectChatGroup[];
  messages: ChatMessage[];
  activeId: string;
  runningId: string;
  runningTurns: Record<string, RunningTurn>;
  pendingClosePath: string | null;
  dirtyFiles: Record<string, boolean>;
  usageByChat: Record<string, ChatUsage>;
  compactionByChat: Record<string, { summary: string; through: number }>;
  setCompactionByChat: Update<Record<string, { summary: string; through: number }>>;
  model: string;
  effort: string;
  contextWindow: number;
  permission: string;
  models: { id: string; efforts?: { id: string }[]; context_windows?: number[] | null; context_window?: number | null }[];
  defaultEffort: string;
  setModel: Update<string>;
  setEffort: Update<string>;
  setContextWindow: Update<number>;
  setPermission: Update<PermissionMode>;
  openSettings: () => void;
  reloadConversations: (ws: string, preferId?: string) => Promise<void>;
  /** True while the open project keeps its chats on the paired server. */
  hostedChats: boolean;
  /** Set when a new chat picks a project. The saved chat for that project must stay closed. */
  keepDraftProjectRef: RefObject<boolean>;
  /** The project whose chat list is on screen. Cleared when the project changes. */
  sidebarLoadedForRef: RefObject<string>;
  runTurn: RunTurn;
  scroller: RefObject<HTMLDivElement | null>;
  runningWsRef: RefObject<string>;
  /** Live composer model. A turn save must not use the model from the render that started it. */
  modelRef: RefObject<string>;
  /** Workspace currently on screen. Turn saves must follow this, not the workspace from when the turn started. */
  workspaceRef: RefObject<string>;
  activeIdRef: RefObject<string>;
  runningIdRef: RefObject<string>;
  abortRef: RefObject<AbortController | null>;
  turnsRef: RefObject<Map<string, AbortController>>;
  pendingRef: RefObject<Record<string, PendingMessage[]>>;
  deletedIdsRef: RefObject<Set<string>>;
  turnMessagesRef: RefObject<ChatMessage[] | null>;
  turnLiveRef: RefObject<{
    streamText: string;
    streamReasoning: string;
    liveTools: LiveToolRow[];
    activity: ConversationActivity | null;
  }>;
  liveByChatRef: RefObject<
    Map<
      string,
      {
        messages: ChatMessage[];
        streamText: string;
        streamReasoning: string;
        liveTools: LiveToolRow[];
        activity: ConversationActivity | null;
      }
    >
  >;
  subagentsByChatRef: RefObject<Map<string, SubagentDockState>>;
  planByChatRef: RefObject<Map<string, GrokPlan>>;
  onPlanChange?: () => void;
  stickToBottomRef: RefObject<boolean>;
  /** Latest sidebar rows, so a turn save does not write a stale archive flag. */
  conversationsRef: RefObject<ConversationSummary[]>;
  /** Bumped when the visible chat or project changes, so a late load cannot overwrite it. */
  openGeneration: RefObject<number>;
  setWorkspace: Update<string>;
  setConversations: Update<ConversationSummary[]>;
  setAllProjectGroups: Update<ProjectChatGroup[]>;
  setMessages: Update<ChatMessage[]>;
  setActiveId: Update<string>;
  setRunningId: Update<string>;
  setRunningTurns: Update<Record<string, RunningTurn>>;
  setBusy: Update<boolean>;
  setEditor: Update<EditorState>;
  setDirtyFiles: Update<Record<string, boolean>>;
  setPendingClosePath: Update<string | null>;
  setFolderOpen: Update<boolean>;
  closeOverlays: () => void;
  dismissProjectSettings: (path: string, same: (left: string, right: string) => boolean) => void;
  setCollapsedProjects: Update<string[]>;
  setRecents: Update<string[]>;
  setDrafts: Update<Record<string, string>>;
  setPastesByChat: Update<Record<string, import("../lib/paste").PasteBlock[]>>;
  setDraftImages: Update<Record<string, import("../lib/core").ChatImage[]>>;
  setUsageByChat: Update<Record<string, ChatUsage>>;
  setStreamText: Update<string>;
  setStreamReasoning: Update<string>;
  setLiveTools: Update<LiveToolRow[]>;
  setRunningActivity: Update<ConversationActivity | null>;
  setTurnStartedAt: Update<number>;
  setSubagents: Update<import("../lib/subagent").SubagentRecord[]>;
  setExpandedAgents: Update<Record<string, boolean>>;
  setOpeningId: Update<string>;
  setUnseenFinished: Update<ReadonlySet<string>>;
  setPendingByChat: Update<Record<string, PendingMessage[]>>;
  setOpenTabs: Update<TabItem[]>;
  /** The global tab strip. A split chat is already visible, so focusing it must not reload. */
  openTabs?: TabItem[];
  /** Which project each open chat belongs to. Clicking the tab switches there. */
  tabHomesRef: RefObject<Record<string, string>>;
  rememberTabHome: (id: string, path: string) => void;
  /** Chats whose transcript is already on screen. Switching back must not fetch it again. */
  paintedChatsRef: RefObject<Set<string>>;
  /** The editor on screen, so a project switch can put it back later. */
  editorRef: RefObject<EditorState>;
  setFlash: (flash: { kind: "ok" | "err"; text: string } | null) => void;
  bumpFiles: () => void;
};

export function useLibrary(deps: LibraryDeps) {
  const {
    workspace, conversations, allProjectGroups, messages, activeId, runningId, runningTurns, hostedChats, keepDraftProjectRef,
    pendingClosePath, dirtyFiles, usageByChat, compactionByChat, setCompactionByChat, model, effort, contextWindow, permission, models, defaultEffort, setModel, setEffort, setContextWindow, setPermission, openSettings, reloadConversations, scroller,
    runningWsRef, modelRef, activeIdRef, runningIdRef, abortRef, turnsRef, pendingRef, deletedIdsRef, turnMessagesRef, turnLiveRef, liveByChatRef, subagentsByChatRef, planByChatRef, onPlanChange, stickToBottomRef, conversationsRef, openGeneration, workspaceRef, sidebarLoadedForRef,
    setWorkspace, setConversations, setAllProjectGroups, setMessages, setActiveId, setRunningId, setRunningTurns, setBusy, setEditor,
    setDirtyFiles, setPendingClosePath, setFolderOpen, closeOverlays, dismissProjectSettings,
    setCollapsedProjects, setRecents, setDrafts, setPastesByChat, setDraftImages, setUsageByChat, setStreamText, setStreamReasoning, setLiveTools,
    setRunningActivity, setTurnStartedAt,
    setSubagents, setExpandedAgents, setOpeningId, setUnseenFinished, setPendingByChat, setOpenTabs, setFlash, bumpFiles,
    tabHomesRef, rememberTabHome, paintedChatsRef, editorRef,
  } = deps;
  const openTabsRef = useRef<TabItem[]>(deps.openTabs ?? []);
  openTabsRef.current = deps.openTabs ?? openTabsRef.current;
  const editorsByProjectRef = useRef<Record<string, EditorState>>({});

  const hostedChatsRef = useRef(hostedChats);
  hostedChatsRef.current = hostedChats;
  const hostedWatchesRef = useRef(
    new Map<string, { streamId: string; ws: string; stop: () => void; attempt: number }>(),
  );
  /** Rejoin controllers. A send in this window owns its own and must not be cleared from a follow. */
  const rejoinedHostedRef = useRef(new Set<string>());
  /** Stop was clicked. A late frame must not put the running mark back before the turn ends. */
  const hostedHoldRef = useRef(new Set<string>());
  /** Frames seen while rejoining, before they are folded into the open tail. */
  const hostedCatchRef = useRef(
    new Map<
      string,
      {
        frames: HostedTailFrame[];
        caughtUp: boolean;
        painted: boolean;
        /** Stream painted for the open tail. Tokens after this are still live. */
        applied: string;
        timer: number;
        /** Epoch ms. A burst of replay frames must not delay the live tail forever. */
        deadline: number;
      }
    >(),
  );
  /** When the server created the chat. The first turn's clock uses this after an app restart. */
  const hostedCreatedRef = useRef(new Map<string, string>());
  const stopAllHostedRef = useRef<() => void>(() => {});
  useEffect(() => () => stopAllHostedRef.current(), []);
  useEffect(() => {
    registerHostedTailReset((chatId) => {
      const box = hostedCatchRef.current.get(chatId);
      if (box) window.clearTimeout(box.timer);
      hostedCatchRef.current.delete(chatId);
    });
    return () => registerHostedTailReset(null);
  }, []);
  const persistGen = useRef(new Map<string, number>());
  const persistTrail = useRef<ReturnType<typeof createPersistQueue<PersistPayload>> | null>(null);
  const shownMessages = useRef(new Map<string, ChatMessage[]>());
  const shownId = useRef(activeId);
  const shownList = useRef(messages);
  // The chat id we're already fetching. A second click on it must not cancel that fetch.
  const openingChatRef = useRef("");
  shownId.current = rememberShownTranscript(
    shownMessages.current,
    shownId.current,
    activeId,
    messages,
    shownList.current,
  );
  shownList.current = messages;
  noteScreenTranscript(shownId.current);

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

const expandProjectRef = useRef(expandProject);
expandProjectRef.current = expandProject;
useEffect(() => {
  let gone = false;
  let unlisten: (() => void) | undefined;
  void api.onConversationCreated((event) => {
    if (gone) return;
    try {
      const path = event.workspace;
      const chat = event.conversation;
      if (!path || !chat?.id) return;
      const main = acceptCreatedChat(path, chat, event.worktrees);
      if (main) expandProjectRef.current(main);
      expandProjectRef.current(path);
      expectSidebarChat(chat.id);
      if (event.hosted) void ensureHostedWatch(path, chat.id);
      // The project list and the thread list read this copy, not the open
      // conversation state. Updating only one of them is why a new chat is missing.
      setAllProjectGroups((prev) => prependChatInGroups(prev, path, chat));
      if (isSameProject(path, workspaceRef.current)) {
        setConversations((current) => {
          const next = prependProjectChat(current, chat);
          conversationsRef.current = next;
          return next;
        });
      }
    } catch {
      /* a bad payload should not take the window down */
    }
  }).then((stop) => {
    if (gone) stop();
    else unlisten = stop;
  });
  return () => {
    gone = true;
    unlisten?.();
  };
}, [conversationsRef, setAllProjectGroups, setConversations, workspaceRef]);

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
  setSubagents([]);
  setExpandedAgents({});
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
  hideSubagents();
}

function clearWorkspace() {
  releaseProject(workspace);
  saveWorkspace("");
  setWorkspace("");
  setEditor(emptyEditor());
  setDirtyFiles({});
  setPendingClosePath(null);
  if (!runningWsRef.current) hideSubagents();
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
function assignDraftProject(path: string) {
  if (!path || isSameProject(path, workspace)) return;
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
  const savedId = preferId || loadConversation(path);
  // Create, clone, and open all land here. The sidebar list is loaded once at
  // startup, so a folder that did not exist then never appears unless we add it now.
  // A linked checkout stays under its repo instead of becoming its own project.
  if (!isLinkedWorktreePath(path, worktreeListsFor(path))) rememberOpenedProject(path, name, remote);
  if (!isSameProject(path, workspace)) {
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
    if (!isSameProject(runningWsRef.current, workspace)) hideSubagents();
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
      showOpenedChatSettings(prefer, group?.conversations.find((row) => row.id === prefer));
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
      showSubagents(prefer);
      paintedChatsRef.current.add(prefer);
    } else if (savedId && shownMessages.current.has(savedId)) {
      const shown = shownMessages.current.get(savedId) ?? [];
      showChatSettings(entering?.conversations.find((row) => row.id === savedId), savedId);
      setActiveId(savedId);
      setMessages(shown);
      paintedChatsRef.current.add(savedId);
      setRunningActivity(null);
      setTurnStartedAt(0);
      hideSubagents();
    } else if (savedId && entering?.conversations.some((row) => row.id === savedId)) {
      // The row is selected, but its transcript is not in memory yet. Clearing
      // the list here paints the empty new-chat screen. Keep the previous
      // messages until the cached copy arrives, and mark this chat as opening.
      showChatSettings(entering.conversations.find((row) => row.id === savedId), savedId);
      activeIdRef.current = savedId;
      setActiveId(savedId);
      setOpeningId(savedId);
      setRunningActivity(null);
      setTurnStartedAt(0);
      hideSubagents();
    } else {
      setActiveId("");
      setMessages([]);
      setRunningActivity(null);
      setTurnStartedAt(0);
      hideSubagents();
    }
  }
  saveWorkspace(path);
  setRecents(pushRecentWorkspace(path));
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
  if (!isLinkedWorktreePath(path, worktreeListsFor(path))) expandProject(path);
}

const startNewChatRef = useRef<() => void>(() => {});
/** Set by the shell. True when the chat is already in a split and was only focused. */
const revealListedChatRef = useRef<((id: string) => boolean) | null>(null);
/** Set by the shell. Hides an in-app page so the chat can take the center. */
const blurBrowserRef = useRef<(() => void) | null>(null);
const openSettingsRef = useRef(openSettings);

async function ensureChatPlan(path: string, id: string, modelId: string | null | undefined) {
  if (!path || !id || !providerProfile(modelId ?? "").planMode) return;
  if (planByChatRef.current.has(id)) return;
  try {
    const plan = grokPlanFromPayload(await api.grokPlan(path, id));
    const state = plan.found && planModeEngaged(plan.state) ? plan.state : "Inactive";
    planByChatRef.current.set(id, plan.found ? { ...plan, state, awaitingApproval: false } : emptyGrokPlan());
    onPlanChange?.();
  } catch {
    planByChatRef.current.set(id, emptyGrokPlan());
  }
}

async function startNewChat() {
  blurBrowserRef.current?.();
  closeOverlays();
  setNewThreadOpen(true);
}

async function openSidebarChat(path: string, id: string) {
  closeOverlays();
  if (!path) return;
  if (isSameProject(path, workspace)) {
    // A chat already in a split stays in that pair. The list click only focuses it.
    const kept = revealListedChatRef.current?.(id);
    if (kept) return;
    await openChat(id);
    return;
  }
  saveConversation(path, id);
  applyWorkspace(path);
  // Load against the project that was clicked. The hook still has the previous
  // project until this render lands, and fetching with that path misses the chat.
  // The switch used to bump the open generation, which made this load look stale
  // and return before it could clear Loading….
  await openChat(id, openTabsRef.current, path);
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
  if (!path) return;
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
  applyWorkspace(path);
}

/** Open a folder even when it is already showing. Removing the open worktree leaves for the main checkout first. */
function switchToProject(path: string) {
  if (!path) return;
  applyWorkspace(path);
}

startNewChatRef.current = startNewChat;
openSettingsRef.current = openSettings;

useEffect(() => {
  function onKey(ev: KeyboardEvent) {
    if (isSettingsHotkey(ev, isMacOS())) {
      ev.preventDefault();
      openSettingsRef.current();
      return;
    }
    if (!isNewChatHotkey(ev, isMacOS())) return;
    ev.preventDefault();
    void startNewChatRef.current();
  }
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}, []);

function rowForOpenedChat(id: string, path = workspace) {
  const live = conversationsRef.current.length ? conversationsRef.current : conversations;
  return conversationForOpen(id, path, workspace, live, allProjectGroups);
}

function composerFallback(chatId = "") {
  // The live chip still names the conversation we left. A chat that does not
  // own it yet falls back to the saved preference, not that other model.
  const owned = !chatId || composerChipOwnsChat(chatId);
  return {
    model: (owned ? model : "") || loadModel(),
    effort: effort || defaultEffort || loadEffort(),
    contextWindow: contextWindow || loadContextWindow(),
    permission: permission || loadPermission(),
  };
}

function applyComposerSettings(next: { model: string; effort: string; contextWindow: number; permission: string }) {
  if (next.model) {
    // Aim the ref before the next render. A save in this turn must not still
    // see the conversation that was open a moment ago.
    modelRef.current = next.model;
    setModel(next.model);
  }
  if (next.effort) setEffort(next.effort);
  if (next.contextWindow) setContextWindow(next.contextWindow);
  setPermission(parsePermissionMode(next.permission));
}

function showChatSettings(row: {
  model?: string | null;
  effort?: string | null;
  context_window?: number | null;
  permission?: string | null;
} | null | undefined, chatId = "") {
  applyComposerSettings(
    composerSettingsForChat(
      {
        model: row?.model,
        effort: row?.effort,
        contextWindow: row?.context_window,
        permission: row?.permission,
      },
      models,
      composerFallback(chatId),
    ),
  );
  if (chatId) rememberComposerChipChat(chatId);
}

/**
 * Model the turn on screen is sending.
 * The shared chip is that model only when it was already aimed at this chat.
 * Selecting a conversation leaves the chip on the one the user just left.
 */
function runningTurnModel(id: string): string {
  if (!chatHasRunningTurn(runningTurns, id)) return "";
  if ((runningIdRef.current || runningId) !== id) return "";
  if (activeIdRef.current && activeIdRef.current !== id) return "";
  return turnModelForOpenedChat(modelRef.current, composerChipOwnsChat(id));
}

function showOpenedChatSettings(
  id: string,
  known: {
    model?: string | null;
    effort?: string | null;
    context_window?: number | null;
    permission?: string | null;
  } | null | undefined,
  saved?: {
    model?: string | null;
    effort?: string | null;
    context_window?: number | null;
    permission?: string | null;
  } | null,
) {
  // Disk wins once it has been read. The shared chip is not a source for a
  // chat the user only just selected, and it must not override that read.
  const row = composerRowForOpen(
    {
      model: known?.model,
      effort: known?.effort,
      contextWindow: known?.context_window,
      permission: known?.permission,
    },
    saved
      ? {
          model: saved.model,
          effort: saved.effort,
          contextWindow: saved.context_window,
          permission: saved.permission,
        }
      : null,
    saved ? "" : runningTurnModel(id),
  );
  showChatSettings({
    model: row.model,
    effort: row.effort,
    context_window: row.contextWindow,
    permission: row.permission,
  }, id);
}

/** A running chat paints from memory and used to return before its saved model was read. */
function refreshOpenedChatSettings(id: string, path: string, generation: number) {
  const known = rowForOpenedChat(id, path);
  const load = hostedChatsRef.current ? api.getConversationById(id) : api.getConversation(path, id, undefined, true);
  void load.then((full) => {
    if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
    if (full.compaction?.summary && full.compaction.through > 0) {
      setCompactionByChat((prev) => ({ ...prev, [id]: full.compaction! }));
    }
    showOpenedChatSettings(id, known, full);
  }).catch(() => undefined);
}

/** Point the composer at this chat's turn, or clear it when the chat is idle. Other turns keep running. */
function retargetForegroundTurn(id: string) {
  const shown = foregroundRunningId(runningTurns, id);
  runningIdRef.current = shown;
  setRunningId(shown);
  abortRef.current = shown ? (turnsRef.current.get(shown) ?? null) : null;
}

function finishOpen(generation: number, id: string) {
  if (generation !== openGeneration.current || openingChatRef.current !== id) return;
  openingChatRef.current = "";
}

/** A status or delta frame stores `messages: []`. That placeholder is not a transcript. */
function liveTurnHasRows(id: string): boolean {
  return (liveByChatRef.current.get(id)?.messages.length ?? 0) > 0;
}

/**
 * Disk must not replace a prompt already painted.
 * An empty live entry does not block the disk list. The list on screen and the
 * one stored for this chat are merged in, so a finished turn still wins after
 * its live entry is gone.
 */
function transcriptAfterDiskRead(id: string, disk: ChatMessage[]): ChatMessage[] | null {
  const kept = transcriptKeepingLiveTurn(
    disk,
    liveByChatRef.current.get(id)?.messages,
    liveByChatRef.current.has(id) || turnsRef.current.has(id),
  );
  if (!kept) return null;
  let next = kept;
  const stored = shownMessages.current.get(id);
  if (stored?.length && stored !== next) next = mergeHostedTranscript(stored, next);
  if (shownId.current === id) {
    const onScreen = shownList.current;
    if (onScreen.length && onScreen !== next) next = mergeHostedTranscript(onScreen, next);
  }
  return next;
}

/**
 * The sidebar cache can be the tool rows from a turn that already saved its
 * reply. Opening that chat used to return before reading the database, so the
 * answer stayed missing until a restart.
 */
async function refreshHostedTranscript(path: string, id: string, painted: ChatMessage[], generation: number) {
  try {
    const full = await api.getHostedConversation(path, id);
    if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
    noteHostedTranscript(id, painted, full.created_at);
    if (liveTurnHasRows(id)) return;
    const raw = (full.messages as ChatMessage[]) ?? [];
    const noticed =
      full.compaction?.summary && full.compaction.through > 0
        ? insertCompactionEvent(raw, full.compaction.through)
        : raw;
    const current = shownMessages.current.get(id) ?? painted;
    const merged = mergeHostedTranscript(mergeHostedTranscript(painted, current), noticed);
    noteHostedTranscript(id, merged.length ? merged : painted, full.created_at);
    if (merged === painted && merged === current) return;
    if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
    if (liveTurnHasRows(id)) return;
    if (full.compaction?.summary && full.compaction.through > 0) {
      setCompactionByChat((prev) => ({ ...prev, [id]: full.compaction! }));
    }
    if (shownId.current === id && shownList.current === merged) {
      if (shownMessages.current.get(id) !== merged) shownMessages.current.set(id, merged);
      return;
    }
    shownMessages.current.set(id, merged);
    setMessages(merged);
  } catch {
    /* the painted copy stays */
  }
}

async function repairCachedReply(path: string, id: string, painted: ChatMessage[], generation: number) {
  try {
    const full = await api.getConversation(path, id);
    if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
    const disk = (full.messages as ChatMessage[]) ?? [];
    const merged = transcriptAfterDiskRead(id, mergeHostedTranscript(painted, disk));
    if (!merged || merged === painted) return;
    shownMessages.current.set(id, merged);
    setMessages(merged);
  } catch {
    /* the cache stays; the next full read can still repair it */
  }
}

/** A turn started outside this window keeps painting after it is opened. */
function followLocalTurn(id: string, path: string) {
  if (hostedChatsRef.current || !id || !path) return;
  void rejoinLocalTurn({
    workspace: path,
    chatId: id,
    turns: turnsRef.current,
    liveTurns: turnsRef.current,
    onRunning: (running, startedAt) => {
      setRunningTurns((prev) =>
        running
          ? patchRunningTurn(prev, id, { startedAt: startedAt || prev[id]?.startedAt || Date.now() })
          : id in prev
            ? dropRunningTurn(prev, id)
            : prev,
      );
    },
    onMessages: (next) => {
      if (activeIdRef.current !== id) return;
      // A rejoin starts from an empty list, so a suffix save is shorter than the
      // transcript just opened. Keep the longer copy instead of replacing it.
      setMessages((prev) => (prev.length ? mergeHostedTranscript(prev, next) : next));
    },
    onStream: (text) => {
      if (activeIdRef.current === id) setStreamText((prev) => `${prev}${text}`);
    },
    onReasoning: (text) => {
      if (activeIdRef.current === id) setStreamReasoning((prev) => `${prev}${text}`);
    },
    onTool: (call) => {
      if (call.name === "spawn_subagent") return;
      const activity = activityFromToolCall(call);
      setRunningTurns((prev) => patchRunningTurn(prev, id, { activity }));
      if (activeIdRef.current === id) setRunningActivity(activity);
    },
  }).catch(() => undefined);
}

function dropRunningTurn(running: Record<string, RunningTurn>, id: string): Record<string, RunningTurn> {
  const next = { ...running };
  delete next[id];
  return next;
}

/** The place on screen, read before the next chat replaces this transcript. */
function captureVisibleChatScroll(id: string) {
  const el = scroller.current;
  if (!id || !el || !transcriptOnScreen(id)) return;
  rememberChatScroll(id, el.scrollTop, isNearBottom(el));
}

async function openChat(id: string, tabs = openTabsRef.current, path = workspace) {
  blurBrowserRef.current?.();
  setUnseenFinished((prev) => clearUnseenFinished(prev, id));
  closeOverlays();
  const home = tabHomesRef.current[id];
  // A saved home can be another spelling of the folder this click already
  // named, such as a lowercased TwanAgent path. Using it would open that
  // spelling, then the canonical path would leave the file pane loading.
  if (home && !(path && isSameProject(home, path))) path = home;
  else if (path && home !== path) rememberTabHome(id, path);
  if (!path) return;
  const fromId = activeIdRef.current;
  if (fromId && fromId !== id) captureVisibleChatScroll(fromId);
  followLocalTurn(id, path);
  if (!isSameProject(path, workspace)) applyWorkspace(path, id);
  setEditor((prev) => (prev.focus === "chat" ? prev : selectChatTab(prev)));
  const here = isSameProject(path, workspace);
  // This transcript is already on screen. Returning before the generation bump
  // matters: the old check incremented first, so clicking the chat you were
  // leaving cancelled the load and both rows kept that transcript.
  // An empty screen is not proof this chat has no messages. Reloading is what
  // paints them. A chat that already has rows, or a turn that is running, stays.
  // Clicking it again must not jump to the end.
  if (
    here &&
    id === activeIdRef.current &&
    shownId.current === id &&
    (messages.length > 0 || chatHasRunningTurn(runningTurns, id))
  ) {
    return;
  }
  // A second click on the chat that is already opening. Bumping the generation
  // would drop its fetch, then the next click would no-op because the id matches.
  if (here && id === openingChatRef.current) return;
  const generation = ++openGeneration.current;
  cancelDeferredTranscript();
  openingChatRef.current = id;
  // Turns read this ref, not the render. Set it now so the chat we left cannot
  // paint its reply over the one just selected.
  activeIdRef.current = id;
  // Both sides of a split stay mounted. Clicking one only changes which pane is
  // focused. Reloading it paints "Loading…" on a chat that is already on screen.
  const showing = splitGroupForChat(tabs, fromId);
  const clicked = splitGroupForChat(tabs, id);
  if (showing && clicked && showing.id === clicked.id) {
    focusVisibleSplitChat(id, fromId, splitPaneCache(id)?.messages ?? [], path);
    finishOpen(generation, id);
    return;
  }
  // A chat we have already opened keeps its place. One we have not opened starts at the end.
  stickToBottomRef.current = followWhenOpening(chatScrollFor(id), chatScrollNearBottom(id));
  const openLive = liveByChatRef.current.get(id);
  const parked = !openLive?.messages.length ? splitPaneCache(id) : null;
  // An empty list is the follow socket opening, not the saved transcript.
  if (openLive?.messages.length) {
    const turn = runningTurns[id];
    showOpenedChatSettings(id, rowForOpenedChat(id, path));
    setActiveId(id);
    runningIdRef.current = id;
    setRunningId(id);
    setMessages(openLive.messages);
    setStreamText(openLive.streamText);
    setStreamReasoning(openLive.streamReasoning);
    setLiveTools(openLive.liveTools);
    setRunningActivity(openLive.activity);
    setTurnStartedAt(turn?.startedAt ?? 0);
    showSubagents(id);
    abortRef.current = turnsRef.current.get(id) ?? null;
    refreshOpenedChatSettings(id, path, generation);
    saveConversation(path, id);
    paintedChatsRef.current.add(id);
    finishOpen(generation, id);
    return;
  }
  if (runningId === id && turnMessagesRef.current) {
    showOpenedChatSettings(id, rowForOpenedChat(id, path));
    setActiveId(id);
    runningIdRef.current = id;
    setRunningId(id);
    setMessages(turnMessagesRef.current);
    setStreamText(turnLiveRef.current.streamText);
    setStreamReasoning(turnLiveRef.current.streamReasoning);
    setLiveTools(turnLiveRef.current.liveTools);
    setRunningActivity(turnLiveRef.current.activity);
    setTurnStartedAt(runningTurns[id]?.startedAt ?? 0);
    showSubagents(id);
    refreshOpenedChatSettings(id, path, generation);
    saveConversation(path, id);
    paintedChatsRef.current.add(id);
    finishOpen(generation, id);
    return;
  }
  retargetForegroundTurn(id);
  if (parked?.messages.length) {
    setMessages(parked.messages);
    setStreamText(parked.streamText);
    setStreamReasoning(parked.streamReasoning);
    setLiveTools(parked.liveTools);
    setRunningActivity(parked.activity);
  }
  if (chatHasRunningTurn(runningTurns, id)) showSubagents(id);
  else hideSubagents();
  setStreamText("");
  setStreamReasoning("");
  setLiveTools([]);
  setRunningActivity(null);
  setTurnStartedAt(0);
  if (openLive && (openLive.streamText || openLive.streamReasoning || openLive.activity || openLive.liveTools.length)) {
    setStreamText(openLive.streamText);
    setStreamReasoning(openLive.streamReasoning);
    setLiveTools(openLive.liveTools);
    setRunningActivity(openLive.activity);
    const started = runningTurns[id]?.startedAt ?? 0;
    if (started > 0) setTurnStartedAt(started);
  }
  showOpenedChatSettings(id, rowForOpenedChat(id, path));
  const cached = cachedTranscript(shownMessages.current, id, shownId.current, shownList.current);
  const painted = cached;
  const paintedLoaded = cachedTranscriptIsLoaded(painted);
  if (paintedLoaded) {
    setMessages(painted);
    shownMessages.current.set(id, painted);
    if (hostedChatsRef.current) noteHostedTranscript(id, painted, rowForOpenedChat(id, path)?.created_at);
    paintedChatsRef.current.add(id);
    // This chat was already on screen. Fetching it again on the click freezes the window.
    setActiveId(id);
    saveConversation(path, id);
    setOpeningId("");
    finishOpen(generation, id);
    if (hostedChatsRef.current) {
      void refreshHostedTranscript(path, id, painted, generation);
      void watchHosted(path, id);
      const openedRow = rowForOpenedChat(id, path);
      void ensureChatPlan(path, id, openedRow?.model);
    } else {
      // The cache can be the tool rows from before the reply was saved.
      // Idle, so this read does not hold the database ahead of the next chat's tail.
      afterInput(() => {
        if (generation !== openGeneration.current) return;
        void repairCachedReply(path, id, painted, generation);
      });
    }
    return;
  }
  // A chat that is not in memory yet keeps the previous transcript for this one
  // frame. Swapping in an empty list here re-renders the whole chat on the click,
  // which is the pause before the sidebar row can highlight.
  setActiveId(id);
  saveConversation(path, id);
  // Read the saved copy and the server together. Waiting a frame, or waiting
  // for sqlite before SSH, is what lets the project reload download other chats first.
  const cachedLookup = hostedChatsRef.current && !painted
    ? api.hostedConversationCached(path, id).catch(() => null)
    : null;
  // A local chat reads the tail first. Starting the full read now would hold the
  // database lock, and the tail would wait behind every message in the chat.
  const serverLookup = hostedChatsRef.current
    ? api.getHostedConversation(path, id).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : null;
  setOpeningId(paintedLoaded ? "" : id);
  const finishLoad = hostedChatsRef.current ? null : beginTranscriptLoad(id);
  let keepPreview = false;
  const deferredBody = { messages: [] as ChatMessage[] };
  try {
    if (generation !== openGeneration.current) return;
    let full: Awaited<ReturnType<typeof api.getConversation>> | null = null;
    let tailWasPartial = false;
    if (!hostedChatsRef.current) {
      // The last turns are enough to paint. A short tail is the whole chat.
      const tail = await api.getConversation(path, id, TRANSCRIPT_PAGE_MESSAGES).catch(() => null);
      if (generation !== openGeneration.current) return;
      if (tail) {
        const tailMessages = (tail.messages as ChatMessage[]) ?? [];
        if (transcriptTailIsComplete(tailMessages.length)) {
          full = tail;
        } else {
          tailWasPartial = true;
          if (
            tailMessages.length > 0 &&
            openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)
          ) {
            setTranscriptPreview(id, tailMessages);
            setOpeningId("");
            // The tail unblocks Send. The turn puts the stored prefix back
            // before the model call, so this short list cannot delete it.
            finishLoad?.(tailMessages);
          }
        }
      }
    }
    if (!full) {
      if (generation !== openGeneration.current) return;
      const cachedTranscript = cachedLookup ? await cachedLookup : null;
      if (generation !== openGeneration.current) return;
      if (
        cachedTranscript &&
        openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id) &&
        !shownMessages.current.has(id)
      ) {
        const cachedBody = (cachedTranscript.messages as ChatMessage[]) ?? [];
        const shown =
          cachedTranscript.compaction?.summary && cachedTranscript.compaction.through > 0
            ? insertCompactionEvent(cachedBody, cachedTranscript.compaction.through)
            : cachedBody;
        shownMessages.current.set(id, shown);
        setMessages(shown);
        setOpeningId("");
        if (cachedTranscript.compaction?.summary && cachedTranscript.compaction.through > 0) {
          setCompactionByChat((prev) => ({ ...prev, [id]: cachedTranscript.compaction! }));
        }
      }
      const loaded = await (serverLookup ??
        api.getConversation(path, id).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ));
      if (!loaded.ok) throw loaded.error;
      full = loaded.value;
    }
    if (generation !== openGeneration.current || !full) return;
    const known = rowForOpenedChat(id, path);
    const raw = (full.messages as ChatMessage[]) ?? [];
    const noticed =
      full.compaction?.summary && full.compaction.through > 0
        ? insertCompactionEvent(raw, full.compaction.through)
        : raw;
    // Paint before the usage lookup. That second read is what keeps the row
    // spinning and the previous chat on screen after this one is already loaded.
    // A turn that started during the fetch has already painted its prompt.
    // Store and paint only the merge, or the raw disk copy replaces it.
    const shown = transcriptAfterDiskRead(id, noticed);
    if (shown) shownMessages.current.set(id, shown);
    if (hostedChatsRef.current && shown) noteHostedTranscript(id, shown, known?.created_at || full.created_at);
    paintedChatsRef.current.add(id);
    const stillOpen = openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id);
    // A full page is parsed off the click. Send already settled on the tail.
    // Scroll-up commits this list before revealing, if it is back.
    if (stillOpen && tailWasPartial) {
      deferredBody.messages = shown ?? noticed;
      keepPreview = true;
      finishLoad?.(shown ?? noticed);
      deferTranscriptCommit(id, () => {
        if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return false;
        // transcriptAfterDiskRead merges the stored list. The live map is already gone.
        const next = transcriptAfterDiskRead(id, deferredBody.messages);
        if (!next) return false;
        deferredBody.messages = next;
        if (shownMessages.current.get(id) !== next) shownMessages.current.set(id, next);
        if (shownId.current === id && shownList.current === next) return true;
        setMessages(next);
        return true;
      });
    } else if (stillOpen && shown) {
      clearTranscriptPreview(id);
      setOpeningId("");
      setMessages(shown);
      finishLoad?.(shown);
    } else if (stillOpen) {
      finishLoad?.(null);
    }
    showOpenedChatSettings(id, known, full);
    setUsageByChat((prev) => putChatUsage(prev, id, full.context_usage));
    if (full.compaction?.summary && full.compaction.through > 0) {
      setCompactionByChat((prev) => ({ ...prev, [id]: full.compaction! }));
    }
    setConversations((rows) =>
      patchSidebarConversations(
        rows,
        rows.map((row) =>
          row.id === id
            ? {
                ...row,
                effort: full.effort ?? row.effort,
                model: full.model ?? row.model,
                context_window: full.context_window ?? row.context_window,
                permission: full.permission ?? row.permission,
              }
            : row,
        ),
      ),
    );
    void withBackfilledTimes(path, id, raw).then((loaded) => {
      if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
      const timed =
        full.compaction?.summary && full.compaction.through > 0
          ? insertCompactionEvent(loaded, full.compaction.through)
          : loaded;
      if (loaded === raw) return;
      const stored = shownMessages.current.get(id) ?? [];
      const liveRows = liveByChatRef.current.get(id)?.messages ?? [];
      const onScreen = shownId.current === id ? shownList.current : [];
      let base = stored;
      if (liveRows.length) base = base.length ? mergeHostedTranscript(base, liveRows) : liveRows;
      if (onScreen.length && onScreen !== base) base = base.length ? mergeHostedTranscript(base, onScreen) : onScreen;
      const merged = base.length ? mergeHostedTranscript(base, timed) : timed;
      const next = transcriptAfterDiskRead(id, merged);
      const paintedNow = onScreen.length ? onScreen : stored.length ? stored : base;
      const paintedIsNewer =
        paintedNow.length > 0 && paintedNow !== timed && mergeHostedTranscript(paintedNow, timed) === paintedNow;
      if (next) {
        const chosen = stored.length ? mergeHostedTranscript(stored, next) : next;
        // The idle paint must not keep pointing at the pre-send disk copy.
        deferredBody.messages = chosen;
        if (chosen !== stored) {
          shownMessages.current.set(id, chosen);
          const alreadyPainted = shownId.current === id && shownList.current === chosen;
          if (!alreadyPainted && !hasDeferredTranscript(id)) setMessages(chosen);
        }
      }
      // A backfill write of the pre-send copy can land after the turn's save and drop the prompt.
      if (!paintedIsNewer && next) {
        void persist(next, id, path, parseChatUsage(full.context_usage) ?? undefined, full.compaction, {
          touch: false,
        });
      }
    });
    const opened = rowForOpenedChat(id, path);
    void ensureChatPlan(path, id, opened?.model);
    if (hostedChatsRef.current) {
      void watchHosted(path, id);
    }
  } finally {
    if (!keepPreview) {
      finishLoad?.(null);
      clearTranscriptPreview(id);
      cancelDeferredTranscript(id);
    }
    if (generation === openGeneration.current) {
      finishOpen(generation, id);
      setOpeningId("");
    }
  }
}

/** Move focus inside a split without fetching the chat again. The other pane keeps what it was showing. */
function focusVisibleSplitChat(id: string, fromId: string, shown: ChatMessage[], path = workspace) {
  showOpenedChatSettings(id, rowForOpenedChat(id, path));
  const leaving = getLiveStream();
  if (fromId) {
    rememberSplitPane(fromId, {
      messages,
      streamText: leaving.streamText,
      streamReasoning: leaving.streamReasoning,
      liveTools: leaving.liveTools,
      activity: leaving.runningActivity,
    });
  }
  const parked = splitPaneCache(id);
  const running = chatHasRunningTurn(runningTurns, id);
  const kept = focusedSplitMessages(shown.length ? shown : (shownMessages.current.get(id) ?? []), parked?.messages);
  if (kept.length) rememberSplitPane(id, { messages: kept });
  activeIdRef.current = id;
  setActiveId(id);
  retargetForegroundTurn(id);
  setMessages(kept);
  setLiveStream({
    streamText: parked?.streamText ?? "",
    streamReasoning: parked?.streamReasoning ?? "",
    liveTools: parked?.liveTools ?? [],
    runningActivity: parked?.activity ?? null,
  });
  if (fromId) {
    const left = splitPaneCache(fromId);
    setSecondaryLiveStream({
      streamText: left?.streamText ?? "",
      streamReasoning: left?.streamReasoning ?? "",
      liveTools: left?.liveTools ?? [],
      runningActivity: left?.activity ?? null,
    });
  }
  if (running) {
    setTurnStartedAt(runningTurns[id]?.startedAt ?? 0);
    showSubagents(id);
  } else {
    setTurnStartedAt(0);
    hideSubagents();
  }
  saveConversation(workspace, id);
}

function clearHostedCatch(id: string) {
  const box = hostedCatchRef.current.get(id);
  if (!box) return;
  window.clearTimeout(box.timer);
  hostedCatchRef.current.delete(id);
}

function stopHostedWatch(id: string) {
  clearHostedCatch(id);
  const row = hostedWatchesRef.current.get(id);
  if (!row) return;
  hostedWatchesRef.current.delete(id);
  row.stop();
  void api.hostedUnfollow(row.streamId);
}

function stopHostedFollow() {
  for (const id of [...hostedWatchesRef.current.keys()]) stopHostedWatch(id);
}
stopAllHostedRef.current = stopHostedFollow;

/** A cloud turn this window did not start. Stop has to reach the server, and the badge has to clear when it ends. */
function claimHostedRun(id: string, reported = 0) {
  if (!id || hostedHoldRef.current.has(id)) return;
  const rejoined = rejoinedHostedRef.current.has(id);
  if (!turnsRef.current.has(id)) {
    const ac = new AbortController();
    rejoinedHostedRef.current.add(id);
    ac.signal.addEventListener("abort", () => {
      if (turnsRef.current.get(id) === ac) turnsRef.current.delete(id);
      rejoinedHostedRef.current.delete(id);
      // A new prompt aborted this follow. The server stops the old turn itself.
      if (hostedTurnWasReplaced(id)) return;
      cutHostedTail(id);
      hostedHoldRef.current.add(id);
      void api.hostedCancel(id);
    });
    turnsRef.current.set(id, ac);
    setBusy(true);
  } else if (!rejoined) {
    return;
  }
  const saved = shownMessages.current.get(id) ?? [];
  const createdAt =
    hostedCreatedRef.current.get(id) ||
    conversationsRef.current.find((row) => row.id === id)?.created_at ||
    "";
  const userCount = saved.reduce((count, row) => count + (row.role === "user" ? 1 : 0), 0);
  const stamp = hostedRunningStartedAt({
    reported,
    remembered: rememberTurnClock(id, 0),
    createdAt,
    userCount,
    now: Date.now(),
  });
  const chosen = stamp > 0 ? setTurnClock(id, stamp) : 0;
  setRunningTurns((prev) => patchRunningTurn(prev, id, chosen > 0 ? { startedAt: chosen } : {}));
  if (shownId.current === id && runningIdRef.current !== id) {
    setRunningId(id);
    runningIdRef.current = id;
  }
  if (shownId.current === id && chosen > 0) setTurnStartedAt(chosen);
}

/** The saved transcript arrived. Fold the replay against it and keep the original start. */
function noteHostedTranscript(id: string, messages: ChatMessage[], createdAt?: string) {
  if (!id) return;
  if (createdAt) hostedCreatedRef.current.set(id, createdAt);
  const prev = shownMessages.current.get(id) ?? [];
  if (messages.length && messages.length >= prev.length) shownMessages.current.set(id, messages);
  const live = liveByChatRef.current.get(id);
  if (live && messages.length && live.messages.length < messages.length) {
    liveByChatRef.current.set(id, { ...live, messages });
  }
  settleHostedCatchUp(id);
}

function settleHostedCatchUp(id: string) {
  const box = hostedCatchRef.current.get(id);
  if (!box?.frames.length) return;
  const saved = shownMessages.current.get(id) ?? [];
  const view = hostedRejoinView(saved, box.frames);
  if (!view.running) return;
  claimHostedRun(id, view.startedAt);
  const live = liveByChatRef.current.get(id);
  const liveText = live?.streamText ?? "";
  const applied = box.applied;
  const continued = box.painted;
  // Tokens that arrived after the snapshot stay. The snapshot itself does not.
  const extra = continued && liveText.startsWith(applied) ? liveText.slice(applied.length) : "";
  const streamText = view.streamText + extra;
  const activity =
    continued && extra && live?.activity
      ? live.activity
      : view.status
        ? { kind: "tool" as const, label: view.status }
        : (live?.activity ?? null);
  box.applied = streamText;
  box.painted = true;
  const messages = live?.messages.length ? live.messages : saved;
  const streamReasoning = view.streamReasoning || live?.streamReasoning || "";
  liveByChatRef.current.set(id, {
    messages,
    streamText,
    streamReasoning,
    liveTools: live?.liveTools ?? [],
    activity,
  });
  if (shownId.current === id) {
    setStreamText(streamText);
    setStreamReasoning(streamReasoning);
    setRunningActivity(activity);
  }
}

function releaseHostedRun(id: string) {
  hostedHoldRef.current.delete(id);
  if (!rejoinedHostedRef.current.delete(id)) return;
  if (turnsRef.current.has(id)) turnsRef.current.delete(id);
  endTurnClock(id);
  setRunningTurns((prev) => {
    if (!(id in prev)) return prev;
    const next = { ...prev };
    delete next[id];
    return next;
  });
  setBusy(turnsRef.current.size > 0);
  if (runningIdRef.current === id) {
    runningIdRef.current = "";
    setRunningId("");
    setTurnStartedAt(0);
  }
}

/**
 * Join a cloud chat's live socket.
 * A relaunch has no local turn, so a delta or status is what shows it is still running.
 * `idle` is not the end: the socket also closes when this watch is replaced.
 */
function hostedFrameFromEvent(ev: { kind: string; text?: string | null; conversation?: unknown }): HostedTailFrame {
  const extra = ev.conversation as { started_at?: number; stream?: string } | null | undefined;
  const startedAt = Number(extra?.started_at ?? 0);
  return {
    kind: ev.kind,
    text: ev.text,
    startedAt: startedAt > 0 ? startedAt : undefined,
    stream: typeof extra?.stream === "string" ? extra.stream : undefined,
  };
}

/** The snapshot has not arrived yet. The timer starts on the first frame, not when SSH begins. */
function beginHostedCatch(id: string) {
  clearHostedCatch(id);
  hostedCatchRef.current.set(id, {
    frames: [],
    caughtUp: false,
    painted: false,
    applied: "",
    timer: 0,
    deadline: 0,
  });
}

function scheduleHostedCatch(id: string, soon = false) {
  const box = hostedCatchRef.current.get(id);
  if (!box || box.caughtUp) return;
  const now = Date.now();
  if (!box.deadline) box.deadline = now + (soon ? 80 : 400);
  window.clearTimeout(box.timer);
  const wait = Math.min(soon ? 30 : 60, Math.max(0, box.deadline - now));
  box.timer = window.setTimeout(() => {
    const current = hostedCatchRef.current.get(id);
    if (!current || current.caughtUp) return;
    current.caughtUp = true;
    current.timer = 0;
    settleHostedCatchUp(id);
  }, wait);
}

async function ensureHostedWatch(ws: string, id: string, attempt = 0) {
  if (!ws || !id) return;
  const existing = hostedWatchesRef.current.get(id);
  if (existing?.ws === ws && existing.attempt === attempt) return;
  if (existing) stopHostedWatch(id);
  beginHostedCatch(id);
  const streamId = crypto.randomUUID();
  hostedWatchesRef.current.set(id, { streamId, ws, stop: () => {}, attempt });
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await api.onChat((ev) => {
      if (ev.stream_id !== streamId || hostedWatchesRef.current.get(id)?.streamId !== streamId) return;
      if (!acceptHostedFrame(id, ev.epoch, ev.kind)) return;
      // Stop is a status, not a failure. Clear the command line now. The saved
      // transcript arrives on the done frame that follows.
      if (ev.kind === "status" && hostedTurnStopped(ev.text)) {
        const live = liveByChatRef.current.get(id);
        if (live) liveByChatRef.current.set(id, { ...live, activity: null });
        if (shownId.current === id) setRunningActivity(null);
        return;
      }
      const box = hostedCatchRef.current.get(id);
      if (box && !box.caughtUp) {
        if (ev.kind === "done" || ev.kind === "error") {
          window.clearTimeout(box.timer);
          box.timer = 0;
          box.caughtUp = true;
          box.frames = [];
        } else if (
          ev.kind === "delta" ||
          ev.kind === "status" ||
          ev.kind === "resume" ||
          ev.kind === "shell_approval" ||
          ev.kind === "start_task" ||
          ev.kind === "task_started"
        ) {
          box.frames.push(hostedFrameFromEvent(ev));
          scheduleHostedCatch(id, ev.kind === "resume");
          return;
        } else if (ev.kind === "idle") {
          window.clearTimeout(box.timer);
          box.timer = 0;
          box.caughtUp = true;
          settleHostedCatchUp(id);
        }
      }
      const signal = hostedFollowSignal(ev.kind);
      if (signal === "running") claimHostedRun(id);
      else if (signal === "settled") releaseHostedRun(id);
      const keptMessages = () => {
        const live = liveByChatRef.current.get(id);
        return live?.messages.length ? live.messages : (shownMessages.current.get(id) ?? []);
      };
      if (ev.kind === "delta" && ev.text) {
        const live = liveByChatRef.current.get(id);
        const saved = keptMessages();
        // A chunk the transcript already shows is the replay, not a new reply.
        let streamText = `${live?.streamText ?? ""}` + ev.text;
        if (messagesShowStream(saved, streamText)) streamText = "";
        liveByChatRef.current.set(id, {
          messages: saved,
          streamText,
          streamReasoning: live?.streamReasoning ?? "",
          liveTools: live?.liveTools ?? [],
          activity: live?.activity ?? null,
        });
        if (shownId.current === id) setStreamText(streamText);
      } else if (ev.kind === "status" && ev.text) {
        const activity = { kind: "tool" as const, label: ev.text };
        const live = liveByChatRef.current.get(id);
        const saved = keptMessages();
        const prior = live?.streamText ?? "";
        const streamText = prior && messagesShowStream(saved, prior) ? "" : prior;
        const streamReasoning = hostedStatusIsTool(ev.text ?? "")
          ? appendHostedThought(live?.streamReasoning ?? "", prior)
          : (live?.streamReasoning ?? "");
        const keptText = hostedStatusIsTool(ev.text ?? "") ? "" : streamText;
        liveByChatRef.current.set(id, {
          messages: saved,
          streamText: keptText,
          streamReasoning,
          liveTools: live?.liveTools ?? [],
          activity,
        });
        if (shownId.current === id) {
          setRunningActivity(activity);
          if (keptText !== prior) setStreamText(keptText);
          if (streamReasoning !== (live?.streamReasoning ?? "")) setStreamReasoning(streamReasoning);
        }
      } else if (ev.kind === "resume") {
        const saved = shownMessages.current.get(id) ?? [];
        const view = hostedRejoinView(saved, [hostedFrameFromEvent(ev)]);
        if (!view.running) return;
        claimHostedRun(id, view.startedAt);
        const live = liveByChatRef.current.get(id);
        const activity = view.status ? { kind: "tool" as const, label: view.status } : (live?.activity ?? null);
        liveByChatRef.current.set(id, {
          messages: live?.messages.length ? live.messages : saved,
          streamText: view.streamText,
          streamReasoning: live?.streamReasoning ?? "",
          liveTools: live?.liveTools ?? [],
          activity,
        });
        if (shownId.current === id) {
          setStreamText(view.streamText);
          setRunningActivity(activity);
        }
      } else if (ev.kind === "done" && ev.conversation) {
        const incoming = (ev.conversation.messages as ChatMessage[]) ?? [];
        const live = liveByChatRef.current.get(id);
        const held = live?.messages ?? shownMessages.current.get(id) ?? [];
        // The follow socket replays the tail. A done from the turn before this
        // prompt is shorter than the messages already on screen, so it stays.
        const merged = mergeHostedTranscript(held, incoming);
        const partial = { text: live?.streamText ?? "", reasoning: live?.streamReasoning ?? "" };
        const messages = commitPartialReply(merged, partial);
        const covered = messagesShowStream(messages, partial.text, partial.reasoning);
        if (messages.length) {
          shownMessages.current.set(id, messages);
          liveByChatRef.current.set(id, {
            messages,
            streamText: covered ? "" : (live?.streamText ?? ""),
            streamReasoning: covered ? "" : (live?.streamReasoning ?? ""),
            liveTools: covered ? [] : (live?.liveTools ?? []),
            activity: null,
          });
          if (shownId.current === id) {
            setMessages(messages);
            if (covered) {
              setStreamText("");
              setStreamReasoning("");
            }
            setRunningActivity(null);
          }
        } else if (!held.length) {
          liveByChatRef.current.delete(id);
        }
      } else if (ev.kind === "idle" || ev.kind === "error") {
        if (ev.kind === "error") {
          const live = liveByChatRef.current.get(id);
          if (live) liveByChatRef.current.set(id, { ...live, activity: null });
        }
        if (shownId.current === id) setRunningActivity(null);
        // The socket also closes when the tunnel blips. One more join; a live turn replays.
        if (
          ev.kind === "idle" &&
          attempt < 1 &&
          rejoinedHostedRef.current.has(id) &&
          hostedWatchesRef.current.get(id)?.streamId === streamId
        ) {
          hostedWatchesRef.current.get(id)?.stop();
          hostedWatchesRef.current.delete(id);
          void ensureHostedWatch(ws, id, attempt + 1);
        }
      }
    });
    const current = hostedWatchesRef.current.get(id);
    if (!current || current.streamId !== streamId) {
      unlisten();
      return;
    }
    current.stop = unlisten;
    await api.hostedFollow(ws, streamId, id);
  } catch {
    unlisten?.();
    if (hostedWatchesRef.current.get(id)?.streamId === streamId) hostedWatchesRef.current.delete(id);
  }
}

/** The open cloud chat. Frames paint here, including a turn that was already running. */
function watchHosted(ws: string, id: string) {
  void ensureHostedWatch(ws, id);
}

/** Every cloud chat in this project. A relaunch joins them so a quiet tool still counts as running. */
function armHostedRuns(ws: string, ids: readonly string[]) {
  const want = new Set(ids.filter(Boolean));
  for (const [id, row] of hostedWatchesRef.current) {
    if (row.ws !== ws || !want.has(id)) stopHostedWatch(id);
  }
  for (const id of want) void ensureHostedWatch(ws, id);
}

const finishEvents = new Map<string, { at: string; durationMs?: number | null }[]>();

async function withBackfilledTimes(ws: string, id: string, messages: ChatMessage[]): Promise<ChatMessage[]> {
  if (!messages.some((message) => message.role === "assistant" && !(message.finishedAt ?? "").trim())) {
    return messages;
  }
  let events = finishEvents.get(id);
  if (!events) {
    try {
      const rows = await api.usageForConversation(id, ws);
      events = rows.map((row) => ({ at: row.recorded_at, durationMs: row.duration_ms }));
    } catch {
      events = [];
    }
    finishEvents.set(id, events);
  }
  return backfillFinishedAt(messages, events);
}

async function archiveChats(targets: { path: string; id: string }[], archived = true) {
  const seen = new Set<string>();
  const rows = targets.filter((row) => {
    if (!row.path || !row.id) return false;
    const key = `${projectKey(row.path)}\t${row.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const failed: { path: string; id: string }[] = [];
  for (const row of rows) {
    const ok = await archiveChat(row.id, archived, row.path);
    if (!ok) failed.push(row);
  }
  if (failed.length && failed.length < rows.length) {
    setFlash({ kind: "err", text: `Archived ${rows.length - failed.length} of ${rows.length} chats.` });
  }
  return failed;
}

async function archiveChat(id: string, archived = true, path = workspace): Promise<boolean> {
  if (!path) return false;
  if (archived) {
    setPendingByChat((prev) => {
      const next = clearPendingForChat(prev, id);
      pendingRef.current = next;
      return next;
    });
    const turn = turnsRef.current.get(id);
    if (turn) turn.abort();
    else if (runningId === id) abortRef.current?.abort();
  }
  // Paint the settle before the save. A fetch that started earlier must not put the row back.
  markWorktreeChatSettled(id, archived);
  let previous: boolean | undefined;
  const paint = (flag: boolean) => {
    const patch = (rows: ConversationSummary[]) =>
      rows.map((row) => (row.id === id ? { ...row, archived: flag } : row));
    if (isSameProject(path, workspaceRef.current)) {
      setConversations((rows) => {
        if (previous === undefined) previous = rows.find((row) => row.id === id)?.archived;
        return patch(rows);
      });
      return;
    }
    setAllProjectGroups((prev) => {
      const group = prev.find((row) => isSameProject(row.path, path));
      if (previous === undefined) previous = group?.conversations.find((row) => row.id === id)?.archived;
      if (!group) return prev;
      return patchProjectConversations(prev, path, patch(group.conversations));
    });
  };
  paint(archived);
  try {
    await api.archiveConversation(path, id, archived);
  } catch (e) {
    paint(previous === true);
    markWorktreeChatSettled(id, previous === true);
    setFlash({ kind: "err", text: String(e) });
    return false;
  }
  if (!archived) return true;
  setOpenTabs((prev) => {
    const closed = closeTabChat(prev, id);
    return closed.removed ? closed.items : prev;
  });
  if (loadConversation(path) === id) saveConversation(path, "");
  if (isSameProject(path, workspace) && activeId === id) {
    await reloadConversations(workspace);
  }
  return true;
}

async function removeChat(id: string, path = workspace): Promise<boolean> {
  if (!path) return false;
  deletedIdsRef.current.add(id);
  forgetSidebarChat(id);
  const checkout = chatCheckout(id);
  forgetChatCheckout(id);
  setUnseenFinished((prev) => clearUnseenFinished(prev, id));
  setPendingByChat((prev) => {
    const next = clearPendingForChat(prev, id);
    pendingRef.current = next;
    return next;
  });
  const turn = turnsRef.current.get(id);
  if (turn) turn.abort();
  else if (runningId === id) abortRef.current?.abort();
  setUsageByChat((prev) => {
    if (!(id in prev)) return prev;
    const next = { ...prev };
    delete next[id];
    return next;
  });
  try {
    await api.deleteConversation(path, id);
  } catch (e) {
    deletedIdsRef.current.delete(id);
    if (checkout) rememberChatCheckout(id, checkout);
    setFlash({ kind: "err", text: String(e) });
    return false;
  }
  if (loadConversation(path) === id) saveConversation(path, "");
  if (isSameProject(path, workspace)) {
    if (activeId === id || activeIdRef.current === id) {
      // The reload skips a chat that is still the one on screen. Leaving this
      // id there keeps the deleted transcript up, with no row under it.
      if (activeIdRef.current === id) activeIdRef.current = "";
      paintedChatsRef.current.delete(id);
      await reloadConversations(workspace);
    } else {
      setConversations((rows) => rows.filter((r) => r.id !== id));
    }
  } else {
    setAllProjectGroups((prev) => {
      const group = prev.find((row) => isSameProject(row.path, path));
      if (!group) return prev;
      return patchProjectConversations(
        prev,
        path,
        group.conversations.filter((row) => row.id !== id),
      );
    });
  }
  return true;
}

type PersistPayload = {
  next: ChatMessage[];
  ws: string;
  usage?: ChatUsage;
  compaction?: { summary: string; through: number } | null;
  generation: number;
  /** Keep the sidebar age. A backfill save must not look like a new reply. */
  touch?: boolean;
};

/** Sidebar title and preview keep `#name`. The saved transcript still has the path. */
function projectMentionTitles(messages: ChatMessage[]): ChatMessage[] {
  const projects = mentionProjectsNow();
  if (!projects.length) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "user") return message;
    const content = String(message.content ?? "");
    const shown = displayProjectMentions(content, projects);
    if (shown === content) return message;
    changed = true;
    return { ...message, content: shown };
  });
  return changed ? next : messages;
}

async function writePersisted(id: string, payload: PersistPayload) {
  if (persistGen.current.get(id) !== payload.generation) return;
  if (!canPersistTurn(id, deletedIdsRef.current)) return;
  const { next, ws, usage, compaction } = payload;
  const titled = projectMentionTitles(next);
  const title = conversationTitleFrom(titled);
  const existing =
    conversationsRef.current.find((c) => c.id === id) ?? conversations.find((c) => c.id === id);
  // Opening a chat backfills a reply clock or a compaction notice. That is not a new reply.
  const now = sidebarUpdatedAt(payload.touch, existing?.updated_at, nowIso());
  const createdAt = existing?.created_at || now || nowIso();
  // Old terminal chats are normal chats now. Saving one drops that kind.
  const kind = existing?.kind === "terminal" ? "chat" : existing?.kind || "chat";
  // Until an assistant reply exists, the chip is the model only while it is
  // aimed at this chat. Selecting another conversation must not store that model.
  const chipModel = (modelRef.current || model || loadModel()).trim();
  const modelId = modelIdForPersist(next, existing?.model, chipModel, composerChipOwnsChat(id));
  const usedModels = (existing?.models_used ?? []).map((model) => model.trim()).filter(Boolean);
  const sent = usedModels[usedModels.length - 1] ?? "";
  const series = rememberUsedModels(replyModelsUsed(titled), sent);
  const saved = await api.saveConversation(ws, {
    id,
    title,
    created_at: createdAt,
    updated_at: now,
    kind,
    journey_id: existing?.journey_id ?? null,
    sort_order: existing?.sort_order ?? 0,
    effort: existing?.effort ?? null,
    model: modelId,
    context_window: existing?.context_window ?? null,
    permission: existing?.permission ?? null,
    archived: existing?.archived ?? false,
    ...(series.length ? { models_used: series } : {}),
    messages: persistableMessages(next),
    context_usage: usageToPersist(usage, usageByChat[id]),
    compaction: persistableCompaction(compaction ?? compactionByChat[id]),
  });
  const sortOrder = typeof saved.sort_order === "number" ? saved.sort_order : (existing?.sort_order ?? 0);
  const journeyId = saved.journey_id ?? existing?.journey_id ?? null;
  const archivedFlag = saved.archived ?? existing?.archived ?? false;
  if (persistGen.current.get(id) !== payload.generation) return;
  const summary = {
    title,
    created_at: createdAt,
    // No clock means the list already has one. An empty stamp would wipe it.
    ...(now ? { updated_at: now } : {}),
    kind,
    effort: existing?.effort ?? null,
    model: modelId,
    context_window: existing?.context_window ?? null,
    permission: existing?.permission ?? null,
    preview: lastChatLine(titled),
    ...(series.length ? { models_used: series } : {}),
  };
  if (isSameProject(ws, workspaceRef.current)) {
    setConversations((rows) => {
      const prev = rows.find((row) => row.id === id);
      const nextRow = {
        id,
        ...summary,
        created_at: prev?.created_at ?? summary.created_at,
        updated_at: now || prev?.updated_at || "",
        journey_id: prev?.journey_id ?? journeyId,
        sort_order: sortOrder,
        archived: prev?.archived ?? archivedFlag,
      };
      const idx = rows.findIndex((r) => r.id === id);
      if (idx < 0) return [nextRow, ...rows];
      // A turn save rewrites the same title on every step. Keep the row so the sidebar does not rebuild.
      return patchSidebarConversations(rows, rows.map((r, i) => (i === idx ? { ...r, ...nextRow } : r)));
    });
    return;
  }
  setAllProjectGroups((groups) =>
    renameConversationInGroups(
      groups,
      id,
      {
        ...summary,
        journey_id: journeyId,
        sort_order: sortOrder,
        archived: archivedFlag,
      },
      ws,
    ).groups,
  );
}

if (!persistTrail.current) {
  persistTrail.current = createPersistQueue<PersistPayload>({
    delay: PERSIST_TRAIL_MS,
    write: writePersisted,
  });
}

async function persist(
  next: ChatMessage[],
  id: string,
  ws = workspace,
  usage?: ChatUsage,
  compaction?: { summary: string; through: number } | null,
  options?: { flush?: boolean; touch?: boolean },
) {
  if (compaction?.summary && compaction.through > 0) {
    setCompactionByChat((prev) =>
      prev[id]?.summary === compaction.summary && prev[id]?.through === compaction.through
        ? prev
        : { ...prev, [id]: compaction },
    );
  }
  if (!canPersistTurn(id, deletedIdsRef.current)) return;
  if (!ws || !id) return;
  const generation = (persistGen.current.get(id) ?? 0) + 1;
  persistGen.current.set(id, generation);
  const trail = persistTrail.current!;
  const payload: PersistPayload = {
    next,
    ws,
    usage,
    compaction,
    generation,
    ...(options?.touch === false ? { touch: false } : {}),
  };
  // Tool steps only schedule. The turn's last save flushes so the await sees this payload.
  if (options?.flush) {
    const queued = trail.enqueue(id, payload).catch(() => undefined);
    await trail.flush(id);
    await queued;
    return;
  }
  await trail.enqueue(id, payload);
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
    startNewChat,
    openSidebarChat,
    openProjectFromSidebar,
    switchToProject,
    rememberOpenedProject,
    openChat,
    revealListedChatRef,
    blurBrowserRef,
    toggleSubagent,
    archiveChat,
    archiveChats,
    removeChat,
    persist,
    watchHosted,
    armHostedRuns,
    noteHostedTranscript,
    reorderChats,
    shownMessages,
  };
}
