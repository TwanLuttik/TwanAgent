import { createContext, useContext, type ReactNode } from "react";
import type { ProjectChatGroup } from "../../lib/all-projects";
import type { TabItem, TabMenu } from "../../lib/split-pane";
import type { ConversationSummary } from "../../lib/tauri";
import type { BrowserState } from "../../lib/browser";
import type { PullTabsState } from "../../lib/pull-tabs";
import type { AppOverlay } from "../../lib/overlay";
import type { TodoBadge } from "../../lib/todo";
import type { RunningTurn } from "../../lib/turn";

type MainFn = (...args: any[]) => any;

/** State and actions the main shell reads. Views pull a slice with `useMain` instead of taking a prop each. */
export type MainModel = {
  activeId: any;
  addPromptImages: MainFn;
  pickPromptImages: MainFn;
  allProjectGroups: ProjectChatGroup[];
  answerPlan: MainFn;
  answerShell: MainFn;
  applyWorkspace: MainFn;
  /** Point an unsaved new chat at another project without opening that project's chats. */
  assignDraftProject: MainFn;
  beginPendingEdit: MainFn;
  busy: any;
  chatTabs: { id: string; title: string; running: boolean }[];
  tabItems: TabItem[];
  tabHomes: Record<string, string>;
  splitChatIds: string[];
  tabMenu: TabMenu | null;
  setTabMenu: MainFn;
  splitChat: MainFn;
  splitSelected: MainFn;
  moveChatTab: MainFn;
  setSplitShare: MainFn;
  unsplitChat: MainFn;
  focusSplitPane: MainFn;
  closeChatTab: MainFn;
  clearWorkspace: MainFn;
  closeProjectChats: MainFn;
  closeFileTab: MainFn;
  closePendingEdit: MainFn;
  closeOverlays: MainFn;
  closeProjectSettings: MainFn;
  closeServers: MainFn;
  closeSettings: MainFn;
  closeUsage: MainFn;
  createCaptain: MainFn;
  updateCaptain: MainFn;
  closeDocs: MainFn;
  collapsedProjects: any;
  composerDockRef: any;
  composerPad: any;
  contextWindow: any;
  conversations: any;
  deleteProjectFromSidebar: MainFn;
  dirtyFiles: any;
  draft: any;
  drafts: Record<string, string>;
  draftImages: Record<string, import("../../lib/core").ChatImage[]>;
  draftPastes: any;
  mentionFiles: any;
  editingPending: any;
  editMcpServer: MainFn;
  editor: any;
  browser: BrowserState;
  pulls: PullTabsState;
  selectPullTab: MainFn;
  closePullTab: MainFn;
  notePullTitle: MainFn;
  openBrowserLink: MainFn;
  selectBrowserTab: MainFn;
  closeBrowserTab: MainFn;
  /** Leave the page and show the chat or the file that is about to open. */
  blurBrowser: MainFn;
  noteBrowserPage: MainFn;
  editSkill: MainFn;
  effort: any;
  expandedAgents: any;
  fileDrag: any;
  folderOpen: any;
  mcpBusy: any;
  mcpServers: any;
  messages: any;
  model: any;
  models: any;
  onSidebarResizeStart: MainFn;
  openChat: MainFn;
  /** Open a chat from this project's list without moving a split that already shows it. */
  openListedChat: MainFn;
  opened: any;
  openFolder: MainFn;
  openingId: any;
  openProjectFromSidebar: MainFn;
  openProjectSettings: MainFn;
  openServers: MainFn;
  openSettings: MainFn;
  openSidebarChat: MainFn;
  openUsage: MainFn;
  openDocs: MainFn;
  openWorkspaceFile: MainFn;
  pendingClosePath: any;
  pendingDeleteProject: any;
  pendingByChat: Record<string, { text: string; images?: import("../../lib/core").ChatImage[] }[]>;
  pendingPlan: any;
  pendingShell: any;
  /** Shell prompts waiting on a chat that is not the open turn. */
  shellWaits: { chatId: string; command: string }[];
  permission: any;
  pickContextWindow: MainFn;
  pickEffort: MainFn;
  pickModel: MainFn;
  pickProviderAccount: MainFn;
  pickPermission: MainFn;
  pickPlanMode: MainFn;
  planMode: "off" | "pending" | "on";
  pickSpeechModel: MainFn;
  dictate: MainFn;
  speechModel: any;
  speechModels: any;
  speechProgress: any;
  speechDownloading: any;
  refreshSpeech: MainFn;
  downloadSpeech: MainFn;
  overlay: AppOverlay;
  projectMenu: any;
  projectSettings: any;
  projectsRoot: any;
  legacyProjectsRoot: any;
  promptImages: any;
  queued: any;
  reauthMcpServer: MainFn;
  recents: any;
  reloadRuntime: MainFn;
  remoteWorkspace: any;
  /** True while a cloud project is still opening its server. Send stays off. */
  cloudConnecting: boolean;
  archiveChat: MainFn;
  archiveChats: MainFn;
  removeChat: MainFn;
  removePendingAt: MainFn;
  reorderChats: MainFn;
  reorderProjects: MainFn;
  runningId: any;
  runningTurns: any;
  unseenFinished: any;
  runtime: any;
  savePendingEdit: MainFn;
  scroller: any;
  stickToBottom: { current: boolean };
  send: MainFn;
  stop: MainFn;
  setDirtyFiles: MainFn;
  setDraft: MainFn;
  setDraftPastes: MainFn;
  setDraftImages: MainFn;
  setDrafts: MainFn;
  /** Replace one chat's composer text and keep it for the next open. */
  setChatDraft: MainFn;
  setEditor: MainFn;
  toggleSubagent: MainFn;
  setFolderOpen: MainFn;
  setPendingDeleteProject: MainFn;
  setProjectMenu: MainFn;
  settingsTab: any;
  setSettingsTab: MainFn;
  setSidebarWidth: MainFn;
  bumpFiles: () => void;
  showLanding: any;
  showServers: any;
  showSettings: any;
  showUsage: any;
  showDocs: any;
  sidebarDragging: any;
  sidebarWidth: any;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: MainFn;
  paneCollapsed: boolean;
  setPaneCollapsed: MainFn;
  skillBusy: any;
  skills: any;
  startNewChat: MainFn;
  subagents: any;
  toggleMcpServer: MainFn;
  toggleProjectCollapsed: MainFn;
  toggleSkill: MainFn;
  turnStartedAt: any;
  usageByChat: any;
  usageTick: any;
  workspace: any;
};

const MainContext = createContext<MainModel | null>(null);

/**
 * The conversation list. It stays off `MainModel` so a draft, a streamed token,
 * or the composer height does not rebuild every chat row.
 */
export type SidebarSlice = {
  activeId: string;
  allProjectGroups: ProjectChatGroup[];
  archiveChat: MainFn;
  archiveChats: MainFn;
  collapsedProjects: string[];
  conversations: ConversationSummary[];
  deleteProjectFromSidebar: MainFn;
  /** Point a saved project at a folder that exists, and keep its chats. */
  relocateProject: (from: string, to: string) => Promise<void>;
  /** Drop a project row without deleting its folder. A linked worktree uses this. */
  forgetProjectRow: MainFn;
  legacyProjectsRoot: string;
  /** Todo chip for the open chat. Stable until the todo content changes. */
  openTodoBadge: TodoBadge | null;
  openChat: MainFn;
  openListedChat: MainFn;
  openingId: string;
  openProjectFromSidebar: MainFn;
  /** Open a folder even when it is already the current project. Deleting a worktree uses this. */
  switchToProject: MainFn;
  rememberOpenedProject: MainFn;
  openProjectSettings: MainFn;
  openSidebarChat: MainFn;
  projectSettings: MainModel["projectSettings"];
  projectsRoot: string;
  removeChat: MainFn;
  setProjectMenu: MainFn;
  reorderChats: MainFn;
  reorderProjects: MainFn;
  runningTurns: Record<string, RunningTurn>;
  unseenFinished: ReadonlySet<string>;
  showSettings: boolean;
  showUsage: boolean;
  showDocs: boolean;
  closeSettings: MainFn;
  closeDocs: MainFn;
  /** False until the first frame has every cached chat. The list stays blank until then. */
  sidebarReady: boolean;
  startNewChat: MainFn;
  toggleProjectCollapsed: MainFn;
  workspace: string;
};

const SidebarContext = createContext<SidebarSlice | null>(null);

export function MainProvider({
  value,
  sidebar,
  children,
}: {
  value: MainModel;
  sidebar: SidebarSlice;
  children: ReactNode;
}) {
  return (
    <MainContext.Provider value={value}>
      <SidebarContext.Provider value={sidebar}>{children}</SidebarContext.Provider>
    </MainContext.Provider>
  );
}

export function useMain(): MainModel {
  const value = useContext(MainContext);
  if (!value) throw new Error("useMain must be used inside MainProvider");
  return value;
}

export function useSidebar(): SidebarSlice {
  const value = useContext(SidebarContext);
  if (!value) throw new Error("useSidebar must be used inside MainProvider");
  return value;
}
