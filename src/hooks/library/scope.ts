import type { Dispatch, RefObject, SetStateAction } from "react";
import type { ChatMessage, ConversationActivity, LiveToolRow } from "../../lib/core";
import type { ChatUsage } from "../../lib/context";
import type { EditorState } from "../../lib/editor";
import type { HostedTailFrame } from "../../lib/hosted";
import type { GrokPlan } from "../../lib/plan";
import type { ProjectChatGroup } from "../../lib/all-projects";
import type { PermissionMode } from "../../lib/permission";
import { createPersistQueue } from "../../lib/persist-queue";
import type { SubagentDockState } from "../../lib/subagent";
import type { TabItem } from "../../lib/split-pane";
import type { ConversationSummary } from "../../lib/tauri";
import type { PendingMessage, RunningTurn } from "../../lib/turn";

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
  setPastesByChat: Update<Record<string, import("../../lib/paste").PasteBlock[]>>;
  setDraftImages: Update<Record<string, import("../../lib/core").ChatImage[]>>;
  setUsageByChat: Update<Record<string, ChatUsage>>;
  setStreamText: Update<string>;
  setStreamReasoning: Update<string>;
  setLiveTools: Update<LiveToolRow[]>;
  setRunningActivity: Update<ConversationActivity | null>;
  setTurnStartedAt: Update<number>;
  setSubagents: Update<import("../../lib/subagent").SubagentRecord[]>;
  setExpandedAgents: Update<Record<string, boolean>>;
  setOpeningId: Update<string>;
  setUnseenFinished: Update<ReadonlySet<string>>;
  setPendingByChat: Update<Record<string, PendingMessage[]>>;
  setOpenTabs: Update<TabItem[]>;
  /** The global tab strip. A split chat is already visible, so focusing it must not reload. */
  openTabs?: TabItem[];
  /** Which project each open chat belongs to. Clicking the tab switches there. */
  tabHomesRef: RefObject<Record<string, string>>;
  rememberTabHome: (id: string, path: string, force?: boolean) => void;
  /** Chats whose transcript is already on screen. Switching back must not fetch it again. */
  paintedChatsRef: RefObject<Set<string>>;
  /** The editor on screen, so a project switch can put it back later. */
  editorRef: RefObject<EditorState>;
  setFlash: (flash: { kind: "ok" | "err"; text: string } | null) => void;
  bumpFiles: () => void;
};

export type PersistPayload = {
  next: ChatMessage[];
  ws: string;
  usage?: ChatUsage;
  compaction?: { summary: string; through: number } | null;
  generation: number;
  /** Keep the sidebar age. A backfill save must not look like a new reply. */
  touch?: boolean;
};

export type HostedCatch = {
  frames: HostedTailFrame[];
  caughtUp: boolean;
  painted: boolean;
  /** Stream painted for the open tail. Tokens after this are still live. */
  applied: string;
  timer: number;
  /** Epoch ms. A burst of replay frames must not delay the live tail forever. */
  deadline: number;
};

export type ChatSettingsRow = {
  model?: string | null;
  effort?: string | null;
  context_window?: number | null;
  permission?: string | null;
};

export type LibraryRefs = {
  openTabsRef: RefObject<TabItem[]>;
  editorsByProjectRef: RefObject<Record<string, EditorState>>;
  hostedChatsRef: RefObject<boolean>;
  hostedWatchesRef: RefObject<Map<string, { streamId: string; ws: string; stop: () => void; attempt: number }>>;
  rejoinedHostedRef: RefObject<Set<string>>;
  hostedHoldRef: RefObject<Set<string>>;
  hostedCatchRef: RefObject<Map<string, HostedCatch>>;
  hostedCreatedRef: RefObject<Map<string, string>>;
  stopAllHostedRef: RefObject<() => void>;
  persistGen: RefObject<Map<string, number>>;
  persistTrail: RefObject<ReturnType<typeof createPersistQueue<PersistPayload>> | null>;
  shownMessages: RefObject<Map<string, ChatMessage[]>>;
  shownId: RefObject<string>;
  shownList: RefObject<ChatMessage[]>;
  openingChatRef: RefObject<string>;
  expandProjectRef: RefObject<(path: string) => void>;
  startNewChatRef: RefObject<(kind?: "chat" | "captain" | "dialog") => void>;
  revealListedChatRef: RefObject<((id: string) => boolean) | null>;
  blurBrowserRef: RefObject<(() => void) | null>;
  openSettingsRef: RefObject<() => void>;
};

export type LibraryActions = {
  expandProject: (path: string) => void;
  applyWorkspace: (path: string, preferId?: string, name?: string, remote?: boolean) => void;
  projectConversations: (path: string) => ConversationSummary[];
  applyProjectData: (path: string, nextConversations: ConversationSummary[]) => void;
  showSubagents: (id: string) => void;
  hideSubagents: () => void;
  assignDraftProject: (path: string) => void;
  showChatSettings: (row: ChatSettingsRow | null | undefined, chatId?: string) => void;
  showOpenedChatSettings: (
    id: string,
    known: ChatSettingsRow | null | undefined,
    saved?: ChatSettingsRow | null,
  ) => void;
  rowForOpenedChat: (id: string, path?: string) => ConversationSummary | undefined;
  ensureChildRow: (id: string, path: string) => ConversationSummary | undefined;
  refreshOpenedChatSettings: (id: string, path: string, generation: number) => void;
  retargetForegroundTurn: (id: string) => void;
  finishOpen: (generation: number, id: string) => void;
  openChat: (id: string, tabs?: TabItem[], path?: string) => Promise<void>;
  noteHostedTranscript: (id: string, messages: ChatMessage[], createdAt?: string) => void;
  watchHosted: (ws: string, id: string) => void;
  ensureHostedWatch: (ws: string, id: string, attempt?: number) => Promise<void>;
  withBackfilledTimes: (ws: string, id: string, messages: ChatMessage[]) => Promise<ChatMessage[]>;
  persist: (
    next: ChatMessage[],
    id: string,
    ws?: string,
    usage?: ChatUsage,
    compaction?: { summary: string; through: number } | null,
    options?: { flush?: boolean; touch?: boolean },
  ) => Promise<void>;
};

export type LibraryScope = LibraryDeps & LibraryRefs & LibraryActions;

function unset(name: string): never {
  throw new Error(`library action ${name} called before it was bound`);
}

export function createLibraryScope(deps: LibraryDeps, refs: LibraryRefs): LibraryScope {
  return {
    ...deps,
    ...refs,
    expandProject: () => unset("expandProject"),
    applyWorkspace: () => unset("applyWorkspace"),
    assignDraftProject: () => unset("assignDraftProject"),
    projectConversations: () => unset("projectConversations"),
    applyProjectData: () => unset("applyProjectData"),
    showSubagents: () => unset("showSubagents"),
    hideSubagents: () => unset("hideSubagents"),
    showChatSettings: () => unset("showChatSettings"),
    showOpenedChatSettings: () => unset("showOpenedChatSettings"),
    rowForOpenedChat: () => unset("rowForOpenedChat"),
    ensureChildRow: () => undefined,
    refreshOpenedChatSettings: () => unset("refreshOpenedChatSettings"),
    retargetForegroundTurn: () => unset("retargetForegroundTurn"),
    finishOpen: () => unset("finishOpen"),
    openChat: () => unset("openChat"),
    noteHostedTranscript: () => unset("noteHostedTranscript"),
    watchHosted: () => unset("watchHosted"),
    ensureHostedWatch: () => unset("ensureHostedWatch"),
    withBackfilledTimes: () => unset("withBackfilledTimes"),
    persist: () => unset("persist"),
  };
}
