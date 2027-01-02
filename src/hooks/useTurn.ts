import { type Dispatch, type RefObject, type SetStateAction } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { isRecordingPath, RECORDING_EXTENSIONS, transcriptName } from "../lib/speech-stream";
import { transcribeFile, transcribesDrop } from "./useFileTranscripts";

/** Chats the user just stopped. Late tool events must not turn the stop button back on. */
const stoppedChats = new Set<string>();
/** A send is still opening a checkout. A second Enter must not add another one. */
const placingChats = new Set<string>();
/** Local chats whose queue waited on a turn this window only watched. */
const followedHomes = new Map<string, string>();
/** Server turns this window joined through the full stream. */
const joiningStreams = new Set<string>();
const joinedTurns = new Set<string>();
/** A newer turn announced while the one before it was still closing here. */
const waitingTurns = new Map<string, { ws: string; info: HostedTurnInfo }>();
/** New server chats whose first prompt never arrived. The server does not know them yet. */
const unbornChats = new Set<string>();
/** Hands a freshly read captain channel to the stream that owns it. */
const streamPosts = new Map<string, (stored: ChatMessage[]) => void>();
let placingNewChat = false;
import { expectSidebarChat, finishedSidebarTime, isSameProject, nextTopSort } from "../lib/all-projects";
import { resumeLocalTurn } from "../lib/agent";
import { isGlobalCaptainHome, loadCaptainProfiles } from "../lib/captain-profile";
import { captainRecord, refreshCaptains, setCaptainModel } from "../lib/captain-store";
import type { CaptainModelChoice } from "../lib/captain-model";
import { finishedCaptainTranscript, isHostedCaptain } from "../lib/hosted-captain";
import { captainShowsStream, withStoppedReply } from "../lib/captain-turn";
import { setCaptainSettingsOpen } from "../lib/create-captain";
import { dismissFinishedCommandRuns, isCommandStreamEvent, stopForegroundCommandRuns } from "../lib/command-run";
import { keepCompaction } from "../lib/compact";
import { acceptHostedFrame, appendHostedThought, cutHostedTail, hostedStatusIsTool, hostedTurnStaysOnServer, hostedTurnStopped, hostedTurnWasReplaced, linkSendBlock, replaceHostedTurn } from "../lib/hosted";
import { bindStreamDriver, isStreamHome, liveAfterEvent, liveFromSnapshot, markStreamed, noteSettled, noteSynced, promptArrived, RECONNECTING, recoveredDraft, serverTranscript, settledTranscript, withoutLostPrompt, withLateReports, type HostedLive, type HostedStreamFrame, type HostedTurnInfo } from "../lib/hosted-stream";
import { seedOnSend } from "../lib/seed-server";
import {
  activityFromToolCall,
  conversationTitleFrom,
  systemPrompt,
  worktreeCheckoutFor,
  newConversationId,
  nowIso,
  stampLatestTurnModel,
  stampMissingReplyModels,
  stampTurnDuration,
  toolActivityLabel,
  toolDetail,
  toolFileChange,
  type ChatImage,
  type ChatMessage,
  type ConversationActivity,
  type LiveToolRow,
} from "../lib/core";
import { parseChatUsage, sameChatUsage, type ChatUsage } from "../lib/context";
import {
  MAX_PROMPT_IMAGES,
  appendPromptImages,
  canSendPrompt,
  attachmentPathsFromDrop,
  fileToBase64,
  imagesForChat,
  isImageFile,
  insertImageToken,
  persistableImages,
  expandImageTokens,
  removeImageTokens,
  setImagesForChat,
  uniqueImageTokenLabel,
} from "../lib/image";
import { publishComposerDraft } from "../lib/composer-draft";
import { quotedPrompt, setReplyQuote } from "../lib/captain-reply";
import { expandFileMentions, type MentionFile } from "../lib/mention";
import { takeNewThreadKind } from "../lib/new-thread-open";
import { displayProjectMentions, expandProjectMentions, type MentionProject } from "../lib/project-mention";
import { isOpenAiModel } from "../lib/model-providers/openai";
import { openaiSpeedChoice } from "../lib/openai-speed";
import { expandPasteTokens, type PasteBlock } from "../lib/paste";
import { fileBaseName } from "../lib/file-icon";
import type { DetectedMcpServer } from "../lib/mcp";
import { parsePermissionMode, shouldPromptShell, type PermissionMode, type RemoteWorkspace } from "../lib/permission";
import {
  emptyGrokPlan,
  grokPlanFromPayload,
  planModeEngaged,
  planModeSystemLine,
  type GrokPlan,
  type PlanDecision,
  type PlanModeState,
  type PlanPrompt,
} from "../lib/plan";
import { providerProfile, providerReadyFor } from "../lib/provider";
import {
  chatCheckout,
  findStoredChat,
  freshWorktreeName,
  moveChatRecord,
  hideOpenWorktreeMarker,
  placeEditingChat,
  promptWithWorktreeName,
  worktreeNamePrompt,
  publishWorktreeList,
  rememberWorktreeName,
  storedChatFolder,
  takeWorktreeName,
  worktreeChatListed,
  worktreeChatsKnown,
  worktreeListsFor,
} from "../lib/worktree.ts";
import type { DetectedSkill } from "../lib/skill";
import { pinSidebarModel, rememberUsedModels, replyModelsUsed } from "../lib/provider-stack";
import { rememberSubagentParent, subagentChildIds, subagentParentId } from "../lib/subagent-parent";
import {
  applySubagentToChat,
  emptySubagentDock,
  subagentFromLocalEvent,
  type SubagentDockState,
  type SubagentEvent,
  type SubagentRecord,
} from "../lib/subagent";
import { screenHasTranscript, transcriptLoad } from "../lib/transcript-open";
import { beginTurnClock, endTurnClock } from "../lib/turn-clock";
import { isTodoTool } from "../lib/todo";
import { getLiveStream, setSecondaryLiveStream } from "../lib/live-stream";
import { liveUsage } from "../lib/live-turns";
import { rememberSplitPane, splitPaneCache } from "../lib/split-pane";
import { chatProviderAccount, pendingChatAccount, setPendingChatAccount } from "../lib/provider-account";
import {
  chatShouldQueue,
  NEW_THREAD_DRAFT,
  promptImageKey,
  sentPromptText,
  clearPendingForChat,
  closeDanglingToolCalls,
  clearUnseenFinished,
  composerSettingsForChat,
  claimDraftForChat,
  draftForChat,
  activityFromTurnStatus,
  isTurnFailureMessage,
  mergeFinishedTranscript,
  mergeHostedTranscript,
  messagesForSend,
  movedConversation,
  messagesShowStream,
  modelForTurn,
  rememberComposerChipChat,
  markUnseenFinished,
  patchRunningTurn,
  enqueuePending,
  pendingIndexAfterRemove,
  removePending,
  commitPartialReply,
  setDraftForChat,
  takeNextPending,
  turnAppliesToChat,
  updatePending,
  type PendingEdit,
  type PendingMessage,
  type RunningTurn,
} from "../lib/turn";
import {
  chatHomeFromTabs,
  clearFolderChatPointer,
  loadOpenTabs,
  saveComposerDraft,
  saveComposerPastes,
  saveContextWindow,
  saveConversation,
  saveEffort,
  saveModel,
  savePermission,
  loadOpenAiSpeed,
} from "../lib/prefs";
import * as api from "../lib/tauri";
import type { ConversationSummary, GitWorktree, Model, Runtime } from "../lib/tauri";

const subagentSaves = new Map<string, Promise<void>>();

function openAiServiceTier(model: string): string | undefined {
  if (!isOpenAiModel(model)) return undefined;
  return openaiSpeedChoice(model, loadOpenAiSpeed());
}

type Update<T> = Dispatch<SetStateAction<T>>;
type ShellRequest = { chatId: string; command: string; resolve: (ok: boolean) => void };
type PlanRequest = {
  chatId: string;
  prompt: PlanPrompt;
  resolve: (answer: { decision: PlanDecision; note: string }) => void;
};

export type TurnDeps = {
  workspace: string;
  activeId: string;
  messages: ChatMessage[];
  draft: string;
  draftPastes: PasteBlock[];
  draftsRef: RefObject<Record<string, string>>;
  draftImagesRef: RefObject<Record<string, ChatImage[]>>;
  promptImages: ChatImage[];
  mentionFiles: MentionFile[];
  mentionProjects: MentionProject[];
  busy: boolean;
  runtime: Runtime | null;
  model: string;
  effort: string;
  contextWindow: number;
  models: Model[];
  conversations: ConversationSummary[];
  compactionByChat: Record<string, { summary: string; through: number }>;
  persist: (
    next: ChatMessage[],
    id: string,
    ws?: string,
    usage?: ChatUsage,
    compaction?: { summary: string; through: number } | null,
    options?: { flush?: boolean; touch?: boolean },
  ) => Promise<void>;
  setFlash: (flash: { kind: "ok" | "err"; text: string } | null) => void;
  setModel: Update<string>;
  setEffort: Update<string>;
  setContextWindow: Update<number>;
  setPermission: Update<PermissionMode>;
  setDrafts: Update<Record<string, string>>;
  setPastesByChat: Update<Record<string, PasteBlock[]>>;
  setDraftImages: Update<Record<string, ChatImage[]>>;
  setPendingByChat: Update<Record<string, PendingMessage[]>>;
  setEditingPending: Update<PendingEdit | null>;
  setFolderOpen: Update<boolean>;
  setActiveId: Update<string>;
  setBusy: Update<boolean>;
  setRunningId: Update<string>;
  setRunningTurns: Update<Record<string, RunningTurn>>;
  setUnseenFinished: Update<ReadonlySet<string>>;
  viewingChatRef: RefObject<boolean>;
  setMessages: Update<ChatMessage[]>;
  setConversations: Update<ConversationSummary[]>;
  setTurnStartedAt: Update<number>;
  setStreamText: Update<string>;
  setStreamReasoning: Update<string>;
  setLiveTools: Update<LiveToolRow[]>;
  setRunningActivity: Update<ConversationActivity | null>;
  setSubagents: Update<SubagentRecord[]>;
  setExpandedAgents: Update<Record<string, boolean>>;
  setUsageByChat: Update<Record<string, ChatUsage>>;
  setUsageTick: () => void;
  bumpFiles: () => void;
  /** Opens the server copy after the first prompt uploads this folder. */
  openSeededProjectRef?: RefObject<((path: string, name: string) => void) | null>;
  /** Rename the open linked worktree once a reply names a branch. */
  adoptWorktreeName?: (ws: string, branch: string) => void;
  /** Point this chat at the linked checkout an editing send just created. */
  placeChatOnWorktree?: (from: string, to: string, worktrees: GitWorktree[], chatId: string) => void;
  setShellQueue: Update<ShellRequest[]>;
  setPlanQueue: Update<PlanRequest[]>;
  planByChatRef: RefObject<Map<string, GrokPlan>>;
  onPlanChange?: () => void;
  permissionRef: RefObject<PermissionMode>;
  modelRef: RefObject<string>;
  effortRef: RefObject<string>;
  contextWindowRef: RefObject<number>;
  conversationsRef: RefObject<ConversationSummary[]>;
  activeIdRef: RefObject<string>;
  runningIdRef: RefObject<string>;
  runningWsRef: RefObject<string>;
  busyRef: RefObject<boolean>;
  abortRef: RefObject<AbortController | null>;
  turnsRef: RefObject<Map<string, AbortController>>;
  pendingRef: RefObject<Record<string, PendingMessage[]>>;
  editingRef: RefObject<PendingEdit | null>;
  deletedIdsRef: RefObject<Set<string>>;
  mcpServersRef: RefObject<DetectedMcpServer[]>;
  skillsRef: RefObject<DetectedSkill[]>;
  remoteRef: RefObject<RemoteWorkspace | null>;
  remoteKnownRef: RefObject<boolean>;
  linkReadyRef: RefObject<boolean>;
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
  /** Painted transcript per chat. Survives the live map, which is cleared when the turn ends. */
  shownMessagesRef: RefObject<Map<string, ChatMessage[]>>;
  /** The other conversation in a split. Its tokens go to the secondary stream. */
  sideChatIdRef?: RefObject<string>;
  subagentsByChatRef: RefObject<Map<string, SubagentDockState>>;
  stickToBottomRef: RefObject<boolean>;
};

export function bindTurn(deps: TurnDeps) {
  const {
    workspace, activeId, messages, draft, draftPastes, draftsRef, draftImagesRef, mentionFiles, mentionProjects, runtime, models,
    conversations, compactionByChat, persist, setFlash, setModel, setEffort, setContextWindow, setPermission, setDraftImages,
    setPendingByChat, setEditingPending, setFolderOpen, setActiveId, setBusy, setRunningId, setRunningTurns, setUnseenFinished, setMessages, setConversations, setDrafts, setPastesByChat, setTurnStartedAt,
    setStreamText, setStreamReasoning, setLiveTools, setRunningActivity, setSubagents, setExpandedAgents, setUsageByChat, setUsageTick, bumpFiles, adoptWorktreeName, placeChatOnWorktree,
    setShellQueue, setPlanQueue, planByChatRef, onPlanChange, permissionRef, modelRef, effortRef, contextWindowRef, conversationsRef, activeIdRef, runningIdRef, runningWsRef, busyRef, abortRef, turnsRef, pendingRef, editingRef,
    deletedIdsRef, remoteRef, remoteKnownRef, linkReadyRef, turnMessagesRef, turnLiveRef, liveByChatRef, shownMessagesRef, sideChatIdRef, subagentsByChatRef, stickToBottomRef, viewingChatRef,
    openSeededProjectRef,
  } = deps;

function systemForDetached(ws: string, id: string, settings: { model: string; permission: string }): string {
  const checkout = worktreeCheckoutFor(ws, worktreeListsFor(ws));
  const planLine = providerProfile(settings.model).planMode
    ? planModeSystemLine(planForChat(id).state, `~/.grok/sessions/<workspace>/${id}/plan.md`)
    : "";
  return String(
    systemPrompt(
      ws,
      parsePermissionMode(settings.permission),
      "",
      // Skill names and MCP status are attached in the app process, after the
      // servers answer. Building them here only to have that side strip them
      // made the prompt bigger and less stable.
      undefined,
      undefined,
      remoteRef.current,
      settings.model,
      planLine,
      checkout,
    ).content ?? "",
  );
}

/** One epoch per run of a chat. A sealed epoch ignores later snapshots. */
const turnEpoch = new Map<string, number>();
const sealedEpoch = new Map<string, number>();

function turnHasSealed(id: string): boolean {
  const epoch = turnEpoch.get(id);
  return epoch !== undefined && sealedEpoch.get(id) === epoch;
}

function applyDetachedEvent(
  id: string,
  ws: string,
  visible: () => boolean,
  event: {
    kind: string;
    text?: string | null;
    tool?: { id: string; name: string; arguments: string } | null;
    messages?: ChatMessage[] | null;
    usage?: ChatUsage | null;
    channel?: boolean;
  },
) {
  // The seal already painted and saved the reply. A tool snapshot that was
  // still in flight lands after that and used to replace the screen. The
  // database kept the answer, which is why a restart showed it.
  if (turnHasSealed(id)) {
    if (event.kind === "saved" && event.usage) {
      setUsageByChat((prev) => (sameChatUsage(prev[id], event.usage!) ? prev : { ...prev, [id]: event.usage! }));
      setUsageTick();
    }
    return;
  }
  if (event.channel && event.messages) {
    const live = liveByChatRef.current.get(id);
    const messages = withTurnModel(id, event.messages);
    const covered =
      event.kind === "reply" || captainShowsStream(messages, live?.streamText ?? "", live?.streamReasoning ?? "");
    rememberLive(id, covered ? { messages, streamText: "", streamReasoning: "" } : { messages });
    if (event.usage) {
      setUsageByChat((prev) => (sameChatUsage(prev[id], event.usage!) ? prev : { ...prev, [id]: event.usage! }));
      setUsageTick();
    }
    if (visible()) {
      setMessages(messages);
      if (covered) {
        setStreamText("");
        setStreamReasoning("");
      }
    }
    return;
  }
  if (event.kind === "reply" && (event.text || event.messages?.length)) {
    const live = liveByChatRef.current.get(id);
    // The reply event can land on a short snapshot from before the tool results.
    // Replacing the screen with that snapshot drops rows the window already has,
    // and clearing the stream then leaves nothing to paint when a fatter tool
    // save arrives without the answer.
    const merged = mergeHostedTranscript(live?.messages ?? [], event.messages ?? []);
    const messages = withTurnModel(id, commitPartialReply(merged, { text: event.text ?? "" }));
    const covered =
      messagesShowStream(messages, live?.streamText ?? "", live?.streamReasoning ?? "") &&
      messagesShowStream(messages, event.text ?? "", "");
    rememberLive(id, covered ? { messages, streamText: "", streamReasoning: "" } : { messages });
    if (visible()) {
      setMessages(messages);
      if (covered) {
        setStreamText("");
        setStreamReasoning("");
      }
    }
    return;
  }
  if (event.kind === "saved" && event.messages) {
    const live = liveByChatRef.current.get(id);
    const messages = withTurnModel(id, mergeHostedTranscript(live?.messages ?? [], event.messages));
    // Clearing the buffer before this snapshot contains it hides the reply.
    // The text then only comes back when the chat is read from disk.
    const covered = messagesShowStream(messages, live?.streamText ?? "", live?.streamReasoning ?? "");
    rememberLive(id, covered ? { messages, streamText: "", streamReasoning: "" } : { messages });
    if (event.usage) {
      setUsageByChat((prev) => (sameChatUsage(prev[id], event.usage!) ? prev : { ...prev, [id]: event.usage! }));
      setUsageTick();
    }
    if (visible()) {
      setMessages(messages);
      if (covered) {
        setStreamText("");
        setStreamReasoning("");
      }
    }
    return;
  }
  if (event.kind === "delta" && event.text) {
    const live = liveByChatRef.current.get(id);
    const streamText = hideWorktreeName(`${live?.streamText ?? ""}${event.text}`, id, ws);
    rememberLive(id, { streamText });
    if (visible()) setStreamText(streamText);
    return;
  }
  if (event.kind === "reasoning" && event.text) {
    const live = liveByChatRef.current.get(id);
    const streamReasoning = `${live?.streamReasoning ?? ""}${event.text}`;
    rememberLive(id, { streamReasoning });
    if (visible()) setStreamReasoning(streamReasoning);
    return;
  }
  if (event.kind === "subagent" && event.text) {
    const subagent = subagentFromLocalEvent(event.text);
    if (!subagent) return;
    noteSubagent(id, ws, subagent, visible());
    return;
  }
  if (event.kind === "tool" && event.tool) {
    const call = event.tool;
    if (call.name === "spawn_subagent" || isTodoTool(call.name)) return;
    const activity = activityFromToolCall(call);
    const rows = [
      ...(liveByChatRef.current.get(id)?.liveTools ?? []),
      {
        label: toolActivityLabel(call),
        change: toolFileChange(call),
        detail: toolDetail(call),
        callId: call.id,
      },
    ];
    rememberLive(id, { activity, liveTools: rows });
    markRunning(id, { activity });
    if (visible()) {
      setRunningActivity(activity);
      setLiveTools(rows);
    }
    return;
  }
  if (event.kind === "shell" && event.text) {
    // A child chat is answered by the session listener, not this turn.
    const parent = conversationsRef.current.find((row) => row.id === id)?.parent_id?.trim();
    if (parent) return;
    const command = event.text;
    void confirmShell(command, id).then((ok) => {
      void api.localTurnShell(id, command, ok);
    });
    return;
  }
  if (event.kind === "plan" && event.text) {
    let prompt: PlanPrompt = { kind: "enter" };
    try {
      const parsed = JSON.parse(event.text) as { kind?: string; content?: string };
      if (parsed.kind === "exit") prompt = { kind: "exit", content: parsed.content ?? "" };
    } catch {
      prompt = { kind: "enter" };
    }
    void confirmPlan(prompt, id).then((answer) => {
      void api.localTurnPlan(id, answer.decision, answer.note);
    });
    return;
  }
  // The command feed listens for these for the whole window.
  if (isCommandStreamEvent(event.kind)) return;
  if (event.kind === "refresh") bumpFiles();
  if (event.kind === "status") {
    const activity = activityFromTurnStatus(event.text);
    rememberLive(id, { activity });
    markRunning(id, { activity });
    if (visible()) setRunningActivity(activity);
    return;
  }
  if (event.kind === "error" && event.text && visible()) setFlash({ kind: "err", text: event.text });
}

function permissionForChat(chatId: string): PermissionMode {
  const stored = conversations.find((row) => row.id === chatId)?.permission;
  if (stored) return parsePermissionMode(stored);
  if (chatId === activeIdRef.current) return permissionRef.current;
  return parsePermissionMode(permissionRef.current);
}

function confirmShell(command: string, chatId = activeIdRef.current, ask = false): Promise<boolean> {
  const mode = ask ? "ask" : permissionForChat(chatId);
  if (!shouldPromptShell(mode)) {
    return Promise.resolve(mode === "approve-all");
  }
  return new Promise((resolve) => setShellQueue((q) => [...q, { chatId, command, resolve }]));
}

function answerShell(ok: boolean, chatId = activeIdRef.current) {
  setShellQueue((q) => {
    const index = q.findIndex((item) => item.chatId === chatId);
    if (index < 0) return q;
    const next = q.slice();
    const [item] = next.splice(index, 1);
    item?.resolve(ok);
    return next;
  });
}

function planForChat(chatId: string): GrokPlan {
  return planByChatRef.current.get(chatId) ?? emptyGrokPlan();
}

function confirmPlan(prompt: PlanPrompt, chatId: string): Promise<{ decision: PlanDecision; note: string }> {
  return new Promise((resolve) => setPlanQueue((q) => [...q, { chatId, prompt, resolve }]));
}

function answerPlan(decision: PlanDecision, note = "") {
  const chatId = activeIdRef.current;
  setPlanQueue((q) => {
    const index = q.findIndex((item) => item.chatId === chatId);
    if (index < 0) return q;
    const next = q.slice();
    const [item] = next.splice(index, 1);
    item?.resolve({ decision, note });
    return next;
  });
}

function rejectPlans(chatId: string) {
  setPlanQueue((q) => {
    let changed = false;
    const next = q.filter((item) => {
      if (item.chatId !== chatId) return true;
      item.resolve({ decision: item.prompt.kind === "exit" ? "quit" : "decline", note: "" });
      changed = true;
      return false;
    });
    return changed ? next : q;
  });
}

function rejectShells(chatId: string) {
  setShellQueue((q) => {
    let changed = false;
    const next = q.filter((item) => {
      if (item.chatId !== chatId) return true;
      item.resolve(false);
      changed = true;
      return false;
    });
    return changed ? next : q;
  });
}

function rememberChatSettings(
  chatId: string,
  patch: {
    model?: string;
    effort?: string;
    contextWindow?: number;
    permission?: string;
    providerAccount?: string;
  },
  freezeModel = "",
) {
  if (!chatId || !workspace) return;
  const modelId = patch.model?.trim() ?? "";
  const effortId = patch.effort?.trim() ?? "";
  const permissionId = patch.permission?.trim() ?? "";
  const contextWindow = patch.contextWindow && patch.contextWindow > 0 ? Math.floor(patch.contextWindow) : 0;
  const accountSet = patch.providerAccount !== undefined;
  const accountId = accountSet ? chatProviderAccount(patch.providerAccount) : "";
  const rows = conversationsRef.current.map((row) => {
    if (row.id !== chatId) return row;
    // The composer can change now. The sidebar mark stays on the model already
    // shown until a prompt is sent.
    const held = modelId ? pinSidebarModel(row.models_used, freezeModel || row.model, modelId) : null;
    return {
      ...row,
      ...(modelId ? { model: modelId, ...(held ? { models_used: held } : {}) } : {}),
      ...(effortId ? { effort: effortId } : {}),
      ...(contextWindow ? { context_window: contextWindow } : {}),
      ...(permissionId ? { permission: permissionId } : {}),
      ...(accountSet ? { provider_account: accountId || null } : {}),
    };
  });
  conversationsRef.current = rows;
  setConversations(rows);
  // Save even if the user has already moved to another chat. Dropping the write
  // leaves the model copied at creation, and the next open restores it.
  const load = hostedTurnStaysOnServer(remoteRef.current)
    ? api.getConversationById(chatId)
    : api.getConversation(workspace, chatId);
  void load.then((full) => {
    const current = conversationsRef.current.find((row) => row.id === chatId);
    const held = (current?.models_used ?? []).map((model) => model.trim()).filter(Boolean);
    return api.saveConversation(workspace, {
      ...full,
      ...(held.length ? { models_used: held } : {}),
      ...(modelId ? { model: current?.model || modelId } : {}),
      ...(effortId ? { effort: current?.effort || effortId } : {}),
      ...(contextWindow ? { context_window: current?.context_window || contextWindow } : {}),
      ...(permissionId ? { permission: current?.permission || permissionId } : {}),
      ...(accountSet ? { provider_account: accountId } : {}),
    });
  }).catch((e) => {
    setFlash({ kind: "err", text: String(e) });
  });
}

/** Model id captured when a turn starts. Later composer changes do not rewrite that turn. */
const turnModelByChat = new Map<string, string>();

function noteConversationFinished(id: string, at: string) {
  const rows = finishedSidebarTime(conversationsRef.current, id, at);
  if (rows === conversationsRef.current) return;
  conversationsRef.current = rows;
  setConversations(rows);
}

function noteSentModel(chatId: string, modelId: string) {
  const sent = modelId.trim();
  if (!chatId || !sent) return;
  let changed = false;
  const rows = conversationsRef.current.map((row) => {
    if (row.id !== chatId) return row;
    const base = row.models_used?.some((id) => id.trim())
      ? row.models_used
      : row.model?.trim()
        ? [row.model.trim()]
        : [];
    const modelsUsed = rememberUsedModels(base, sent);
    const prev = row.models_used ?? [];
    if (prev.length === modelsUsed.length && prev.every((id, index) => id === modelsUsed[index])) return row;
    changed = true;
    return { ...row, models_used: modelsUsed };
  });
  if (!changed) return;
  conversationsRef.current = rows;
  setConversations(rows);
}

function rememberReplySeries(chatId: string, messages: ChatMessage[]) {
  const sent = turnModelByChat.get(chatId) ?? "";
  const series = rememberUsedModels(replyModelsUsed(messages), sent);
  if (!series.length) return;
  const current = conversationsRef.current.find((row) => row.id === chatId)?.models_used ?? [];
  if (current.length === series.length && current.every((id, index) => id === series[index])) return;
  const rows = conversationsRef.current.map((row) =>
    row.id === chatId ? { ...row, models_used: series } : row,
  );
  conversationsRef.current = rows;
  setConversations(rows);
}

function withTurnModel(id: string, next: ChatMessage[]): ChatMessage[] {
  const modelId = turnModelByChat.get(id) ?? "";
  return modelId ? stampLatestTurnModel(next, modelId) : next;
}

function freezeShownModels(chatId: string, previous: string) {
  const modelId = previous.trim();
  if (!chatId || !modelId) return;
  const shown = shownMessagesRef.current.get(chatId) ?? [];
  // The list on screen wins when the render closure is behind it. Stamping the
  // shorter copy and painting that is what dropped the model off the reply.
  const base = chatId === activeIdRef.current && messages.length >= shown.length ? messages : shown;
  const stamped = stampMissingReplyModels(base.length ? base : messages, modelId);
  if (chatId === activeIdRef.current && stamped !== messages) {
    setMessages(stamped);
    keepShownTranscript(chatId, stamped);
    const live = liveByChatRef.current.get(chatId);
    if (live) liveByChatRef.current.set(chatId, { ...live, messages: stamped });
  } else if (stamped !== shown && stamped.length) {
    shownMessagesRef.current.set(chatId, stamped);
  }
  const cached = splitPaneCache(chatId)?.messages;
  if (cached?.length) {
    const pane = stampMissingReplyModels(cached, modelId);
    if (pane !== cached) rememberSplitPane(chatId, { messages: pane });
  }
}

function pickProviderAccount(id: string, chatId = activeIdRef.current) {
  const next = chatProviderAccount(id);
  if (!chatId) {
    setPendingChatAccount(next);
    return;
  }
  rememberChatSettings(chatId, { providerAccount: next });
}

function pickModel(id: string, chatId = activeIdRef.current) {
  const nextId = id.trim();
  const focused = !chatId || chatId === activeIdRef.current;
  const row = conversationsRef.current.find((item) => item.id === chatId);
  const previous = (focused ? modelRef.current : row?.model || "").trim();
  if (chatId && previous && nextId && previous !== nextId) freezeShownModels(chatId, previous);
  const resolved = composerSettingsForChat(
    {
      model: id,
      effort: focused ? effortRef.current : row?.effort,
      contextWindow: focused ? contextWindowRef.current : row?.context_window,
      permission: focused ? permissionRef.current : row?.permission,
    },
    models,
    { model: id, effort: effortRef.current, contextWindow: contextWindowRef.current, permission: permissionRef.current },
  );
  if (focused) {
    modelRef.current = id;
    setModel(id);
    saveModel(id);
    rememberComposerChipChat(chatId || activeIdRef.current);
    if (resolved.effort !== effortRef.current) {
      effortRef.current = resolved.effort;
      setEffort(resolved.effort);
      if (resolved.effort) saveEffort(resolved.effort);
    }
    if (resolved.contextWindow !== contextWindowRef.current) {
      contextWindowRef.current = resolved.contextWindow;
      setContextWindow(resolved.contextWindow);
      if (resolved.contextWindow) saveContextWindow(resolved.contextWindow);
    }
  }
  if (chatId) {
    rememberChatSettings(
      chatId,
      {
        model: id,
        ...(resolved.effort !== (row?.effort || "") ? { effort: resolved.effort } : {}),
        ...(resolved.contextWindow !== (row?.context_window || 0) ? { contextWindow: resolved.contextWindow } : {}),
      },
      previous !== nextId ? previous : "",
    );
    keepCaptainModel(chatId, { model: nextId, effort: resolved.effort, context_window: resolved.contextWindow || null });
  }
}

/** A captain's background work follows what its composer shows. */
function keepCaptainModel(chatId: string, choice: CaptainModelChoice) {
  const captain = captainRecord(chatId);
  if (!captain || !choice.model || isGlobalCaptainHome(captain.home)) return;
  void setCaptainModel(chatId, captain.home, choice).catch(() => undefined);
}

function pickEffort(id: string, chatId = activeIdRef.current) {
  const next = id.trim();
  if (!next) return;
  if (!chatId || chatId === activeIdRef.current) {
    effortRef.current = next;
    setEffort(next);
    saveEffort(next);
  }
  if (!chatId || !workspace) return;
  rememberChatSettings(chatId, { effort: next });
  const row = conversationsRef.current.find((item) => item.id === chatId);
  if (row?.model && !captainRecord(chatId)?.settings.model) keepCaptainModel(chatId, { model: row.model, effort: next, context_window: row.context_window || null });
}

function pickContextWindow(tokens: number, chatId = activeIdRef.current) {
  if (!chatId || chatId === activeIdRef.current) {
    contextWindowRef.current = tokens;
    setContextWindow(tokens);
    saveContextWindow(tokens);
  }
  if (!chatId || !workspace) return;
  rememberChatSettings(chatId, { contextWindow: tokens });
}

function rememberPlan(chatId: string, plan: GrokPlan) {
  planByChatRef.current.set(chatId, plan);
  onPlanChange?.();
}

function pickPlanMode(mode: "off" | "pending" | "on", chatId = activeIdRef.current) {
  const modelId = !chatId || chatId === NEW_THREAD_DRAFT || chatId === activeIdRef.current
    ? modelRef.current
    : conversationsRef.current.find((row) => row.id === chatId)?.model || modelRef.current;
  if (!workspace || !providerProfile(modelId).planMode) return;
  const running = chatShouldQueue(turnsRef.current, chatId);
  const state: PlanModeState =
    mode === "on"
      ? "Active"
      : mode === "pending"
        ? "Pending"
        : running && planModeEngaged(planForChat(chatId).state)
          ? "ExitPending"
          : "Inactive";
  const current = planForChat(chatId);
  if (!chatId || chatId === NEW_THREAD_DRAFT) {
    // There is no conversation to store this on yet. Sending moves it to the new one.
    if (mode === "off") {
      planByChatRef.current.delete(chatId);
      onPlanChange?.();
    } else rememberPlan(chatId, { ...current, found: true, state: "Pending", awaitingApproval: false });
    return;
  }
  rememberPlan(chatId, { ...current, found: true, state, awaitingApproval: false });
  void api.grokPlanSet(workspace, chatId, state, false).then((row) => {
    rememberPlan(chatId, grokPlanFromPayload(row));
  }).catch((e) => {
    setFlash({ kind: "err", text: String(e) });
  });
}

function pickPermission(id: string, chatId = activeIdRef.current) {
  const next = parsePermissionMode(id);
  if (chatId === NEW_THREAD_DRAFT) {
    // A choice for the next chat leaves approvals waiting in other chats alone.
    setPermission(next);
    savePermission(next);
    return;
  }
  if (!chatId || chatId === activeIdRef.current) {
    setPermission(next);
    savePermission(next);
  }
  if (chatId && workspace) rememberChatSettings(chatId, { permission: next });
  if (shouldPromptShell(next)) return;
  const ok = next === "approve-all";
  setShellQueue((q) => {
    let changed = false;
    const rest = q.filter((item) => {
      if (chatId && item.chatId !== chatId) return true;
      item.resolve(ok);
      changed = true;
      return false;
    });
    return changed ? rest : q;
  });
}

function imageSelection(chatId = activeId): { start: number; end: number; value: string } {
  const field = composerField(chatId);
  const current = chatId === activeId ? draft : draftForChat(draftsRef.current, chatId);
  if (!field) return { start: current.length, end: current.length, value: current };
  return {
    start: field.selectionStart ?? field.value.length,
    end: field.selectionEnd ?? field.value.length,
    value: field.value,
  };
}

/** The composer the drop landed in. A split has two, so the focused one is not enough. */
function composerField(chatId: string): HTMLTextAreaElement | null {
  if (chatId) {
    const owned = document.querySelector<HTMLTextAreaElement>(`[data-composer-chat="${CSS.escape(chatId)}"]`);
    if (owned) return owned;
  }
  return document.querySelector<HTMLTextAreaElement>("[data-composer-input]");
}

const preparesByChat = new Map<string, Set<Promise<void>>>();

function trackPrepare(chatId: string, work: Promise<void>) {
  let set = preparesByChat.get(chatId);
  if (!set) {
    set = new Set();
    preparesByChat.set(chatId, set);
  }
  set.add(work);
  void work.finally(() => {
    set?.delete(work);
    if (set && set.size === 0) preparesByChat.delete(chatId);
  });
}

async function waitPrepares(chatId: string) {
  for (;;) {
    const set = preparesByChat.get(chatId);
    if (!set || set.size === 0) return;
    await Promise.all([...set]);
  }
}

function commitImages(chatId: string, images: ChatImage[]) {
  const stored = setImagesForChat(draftImagesRef.current, chatId, images);
  draftImagesRef.current = stored;
  setDraftImages(stored);
}

function commitDraft(chatId: string, text: string) {
  const stored = setDraftForChat(draftsRef.current, chatId, text);
  draftsRef.current = stored;
  publishComposerDraft(chatId, text);
  setDrafts(stored);
  saveComposerDraft(chatId, text);
}

/** Swap a dropped file for the copy on disk. Keeps the label already in the draft. */
function replaceDraftImage(chatId: string, id: string, next: ChatImage) {
  const current = imagesForChat(draftImagesRef.current, chatId);
  const prev = current.find((img) => img.id === id);
  if (!prev) return;
  if (prev.previewUrl) URL.revokeObjectURL(prev.previewUrl);
  commitImages(
    chatId,
    current.map((img) =>
      img.id === id
        ? { ...next, id, name: img.name, sourcePath: img.sourcePath, previewUrl: undefined }
        : img,
    ),
  );
}

function dropFailedAttachment(chatId: string, id: string) {
  const current = imagesForChat(draftImagesRef.current, chatId);
  const image = current.find((img) => img.id === id);
  if (!image) return;
  if (image.previewUrl) URL.revokeObjectURL(image.previewUrl);
  commitDraft(chatId, removeImageTokens(draftForChat(draftsRef.current, chatId), image));
  commitImages(
    chatId,
    current.filter((img) => img.id !== id),
  );
}

/** Insert `[name]` into the draft that was open when the drop started. */
function attachPreparedImages(
  prepared: ChatImage[],
  selection: { start: number; end: number; value: string },
  chatId = activeId,
) {
  const existing = imagesForChat(draftImagesRef.current, chatId);
  const current = draftForChat(draftsRef.current, chatId);
  const unchanged = selection.value === current;
  const start = unchanged ? selection.start : current.length;
  const end = unchanged ? selection.end : current.length;
  const labels = new Set<string>();
  const token = /\[([^\[\]\r\n]+)]/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(current))) {
    const label = match[1]?.trim();
    if (label) labels.add(label);
  }
  for (const image of existing) {
    if (image.name.trim()) labels.add(image.name.trim());
  }
  let text = current;
  let caret = start;
  const named: ChatImage[] = [];
  for (const image of prepared) {
    const label = uniqueImageTokenLabel(image.name || (image.kind === "file" ? "file" : "image.png"), labels);
    labels.add(label);
    const inserted = insertImageToken(text, caret, caret === start ? end : caret, label);
    text = inserted.draft;
    caret = inserted.cursor;
    named.push({ ...image, name: label });
  }
  commitDraft(chatId, text);
  commitImages(chatId, appendPromptImages(existing, named));
  const cursor = caret;
  requestAnimationFrame(() => {
    const node = composerField(chatId);
    if (!node || node.value !== text) return;
    node.focus();
    node.setSelectionRange(cursor, cursor);
  });
}

function placeholderAttachment(
  file: { name?: string; type?: string },
  previewUrl?: string,
  sourcePath?: string,
): ChatImage {
  const image = isImageFile(file);
  const source = sourcePath?.trim();
  return {
    id: crypto.randomUUID(),
    path: "",
    name: file.name || (image ? "image.png" : "file"),
    mime: file.type || (image ? "image/png" : "application/octet-stream"),
    width: 0,
    height: 0,
    resized: false,
    ...(previewUrl ? { previewUrl } : {}),
    ...(source ? { sourcePath: source } : {}),
    ...(image ? {} : { kind: "file" as const }),
  };
}

async function addPromptImages(files: File[], chatId = activeId) {
  if (!files.length) return;
  const held = imagesForChat(draftImagesRef.current, chatId);
  const room = MAX_PROMPT_IMAGES - held.length;
  if (room <= 0) {
    setFlash({ kind: "err", text: `You can attach up to ${MAX_PROMPT_IMAGES} files.` });
    return;
  }
  const take = files.slice(0, room);
  const selection = imageSelection(chatId);
  // Show the chip before decoding. A screenshot is large, and waiting for the
  // resized copy is what made the drop look like it missed.
  const pending = take.map((file) =>
    placeholderAttachment(file, isImageFile(file) ? URL.createObjectURL(file) : undefined),
  );
  attachPreparedImages(pending, selection, chatId);
  const work = Promise.all(
    pending.map(async (row, index) => {
      const file = take[index];
      if (!file) return;
      try {
        const name = file.name || (row.kind === "file" ? "file" : "image.png");
        const bytes = await fileToBase64(file);
        const next = row.kind === "file"
          ? await api.prepareFile(bytes, name, chatId || undefined)
          : await api.prepareImage(bytes, name, chatId || undefined);
        replaceDraftImage(chatId, row.id, next);
      } catch (e) {
        dropFailedAttachment(chatId, row.id);
        setFlash({ kind: "err", text: String(e) });
      }
    }),
  ).then(() => undefined);
  trackPrepare(chatId, work);
  await work;
}

async function pickPromptImages(chatId = activeId) {
  const picked = await open({
    multiple: true,
    title: "Add photos",
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "heif"] }],
  });
  if (!picked) return;
  const paths = (Array.isArray(picked) ? picked : [picked]).filter((path) => typeof path === "string" && path);
  if (paths.length) await addPromptImagePaths(paths, chatId);
}

/** Attaches what was said in a recording. A dropped file that cannot be read is attached as it is. */
async function addTranscript(path: string, chatId: string, dropped: boolean) {
  const name = fileBaseName(path);
  try {
    const text = await transcribeFile(path, chatId);
    if (text == null) return;
    if (!text.trim()) throw new Error(`No speech found in ${name}.`);
    if (imagesForChat(draftImagesRef.current, chatId).length >= MAX_PROMPT_IMAGES) {
      throw new Error(`You can attach up to ${MAX_PROMPT_IMAGES} files.`);
    }
    const bytes = await fileToBase64(new Blob([text], { type: "text/plain" }));
    const prepared = await api.prepareFile(bytes, transcriptName(path), chatId || undefined);
    const current = draftForChat(draftsRef.current, chatId);
    attachPreparedImages([prepared], { start: current.length, end: current.length, value: current }, chatId);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (dropped) {
      setFlash({ kind: "err", text: `${why} Attached ${name} without a transcript.` });
      await addPromptImagePaths([path], chatId, false);
    } else {
      setFlash({ kind: "err", text: why });
    }
  }
}

async function pickRecording(chatId = activeId) {
  const picked = await open({
    multiple: false,
    title: "Transcribe a recording",
    filters: [{ name: "Audio and video", extensions: RECORDING_EXTENSIONS }],
  });
  if (typeof picked === "string" && picked) await addTranscript(picked, chatId, false);
}

async function addPromptImagePaths(paths: string[], chatId = activeId, transcribe = true) {
  let images = attachmentPathsFromDrop(paths);
  if (transcribe && images.some(isRecordingPath)) {
    const spoken = await Promise.all(images.map(transcribesDrop));
    images.forEach((path, i) => {
      if (spoken[i]) void addTranscript(path, chatId, true);
    });
    images = images.filter((_, i) => !spoken[i]);
  }
  if (!images.length) return;
  const held = imagesForChat(draftImagesRef.current, chatId);
  const room = MAX_PROMPT_IMAGES - held.length;
  if (room <= 0) {
    setFlash({ kind: "err", text: `You can attach up to ${MAX_PROMPT_IMAGES} files.` });
    return;
  }
  const take = images.slice(0, room);
  const selection = imageSelection(chatId);
  const pending = take.map((path) =>
    placeholderAttachment({ name: fileBaseName(path) || path }, undefined, path),
  );
  attachPreparedImages(pending, selection, chatId);
  const work = Promise.all(
    pending.map(async (row, index) => {
      const path = take[index];
      if (!path) return;
      try {
        const staged = await api.stageDropPath(path, chatId || undefined);
        replaceDraftImage(chatId, row.id, staged);
        if (row.kind !== "file") {
          try {
            const finished = await api.finalizeImage(staged.path);
            replaceDraftImage(chatId, row.id, finished);
          } catch (e) {
            // The copy is already on screen. Resizing is only for the model.
            setFlash({ kind: "err", text: String(e) });
          }
        }
      } catch (e) {
        dropFailedAttachment(chatId, row.id);
        setFlash({ kind: "err", text: String(e) });
      }
    }),
  ).then(() => undefined);
  trackPrepare(chatId, work);
  await work;
}

function setPending(next: Record<string, PendingMessage[]>) {
  pendingRef.current = next;
  setPendingByChat(next);
}

/** The live map is removed when the turn ends. The painted list has to outlive that. */
function keepShownTranscript(id: string, messages: ChatMessage[]) {
  if (!messages.length) return;
  const store = shownMessagesRef.current;
  const prev = store.get(id);
  if (prev === messages) return;
  const keep = prev?.length ? mergeHostedTranscript(prev, messages) : messages;
  if (keep !== prev) store.set(id, keep);
}

function rememberLive(
  id: string,
  patch: Partial<{
    messages: ChatMessage[];
    streamText: string;
    streamReasoning: string;
    liveTools: LiveToolRow[];
    activity: ConversationActivity | null;
  }>,
) {
  const prev = liveByChatRef.current.get(id) ?? {
    messages: [],
    streamText: "",
    streamReasoning: "",
    liveTools: [],
    activity: null,
  };
  const next = { ...prev, ...patch };
  liveByChatRef.current.set(id, next);
  if (patch.messages) keepShownTranscript(id, next.messages);
  if (runningIdRef.current === id) {
    turnMessagesRef.current = next.messages;
    turnLiveRef.current = {
      streamText: next.streamText,
      streamReasoning: next.streamReasoning,
      liveTools: next.liveTools,
      activity: next.activity,
    };
  }
  if (sideChatIdRef?.current === id) {
    rememberSplitPane(id, {
      messages: next.messages,
      streamText: next.streamText,
      streamReasoning: next.streamReasoning,
      liveTools: next.liveTools,
      activity: next.activity,
    });
    setSecondaryLiveStream({
      streamText: next.streamText,
      streamReasoning: next.streamReasoning,
      liveTools: next.liveTools,
      runningActivity: next.activity,
    });
  }
  return next;
}

function showSubagents(id: string) {
  const dock = subagentsByChatRef.current.get(id) ?? emptySubagentDock();
  setSubagents(dock.agents);
  setExpandedAgents(dock.expanded);
}

function showLive(id: string) {
  if (!turnAppliesToChat(id, activeIdRef.current)) return;
  const live = liveByChatRef.current.get(id);
  if (!live) return;
  setMessages(live.messages);
  setStreamText(live.streamText);
  setStreamReasoning(live.streamReasoning);
  setLiveTools(live.liveTools);
  setRunningActivity(live.activity);
  setRunningId(id);
  showSubagents(id);
}

function markRunning(id: string, patch: Partial<RunningTurn> = {}) {
  if (stoppedChats.has(id)) return;
  setRunningTurns((prev) => patchRunningTurn(prev, id, patch));
}

/** A prompt is starting. Drop the previous stamp so this turn does not inherit it. */
function startRunningTurn(id: string, startedAt: number) {
  stoppedChats.delete(id);
  const stamp = beginTurnClock(id, startedAt);
  setRunningTurns((prev) => {
    const cleared = { ...prev };
    delete cleared[id];
    return patchRunningTurn(cleared, id, { activity: null, startedAt: stamp });
  });
}

function clearRunning(id: string) {
  endTurnClock(id);
  setRunningTurns((prev) => {
    if (!(id in prev)) return prev;
    const next = { ...prev };
    delete next[id];
    return next;
  });
}

function syncRunningFromTurns() {
  const ids = [...turnsRef.current.keys()];
  busyRef.current = ids.length > 0;
  setBusy(ids.length > 0);
  if (ids.length === 0) {
    runningWsRef.current = "";
    runningIdRef.current = "";
    abortRef.current = null;
    setRunningId("");
    return;
  }
  const visible = activeIdRef.current;
  const shown = ids.includes(visible) ? visible : runningIdRef.current;
  if (!shown || !ids.includes(shown)) return;
  runningIdRef.current = shown;
  abortRef.current = turnsRef.current.get(shown) ?? null;
  setRunningId(shown);
}

function takeLivePending(finishedId: string) {
  while (true) {
    const taken = takeNextPending(pendingRef.current, finishedId, editingRef.current);
    setPending(taken.pending);
    if (!taken.chatId || !taken.item) return null;
    if (deletedIdsRef.current.has(taken.chatId)) {
      setPending(clearPendingForChat(pendingRef.current, taken.chatId));
      continue;
    }
    return taken;
  }
}

function rememberEdit(next: PendingEdit | null) {
  editingRef.current = next;
  setEditingPending(next);
}

async function continueWithPending(finishedId: string, ws: string, latestMessages: ChatMessage[], hosted = false) {
  const queued = takeLivePending(finishedId);
  if (!queued) return false;
  let msgs = latestMessages;
  if (queued.chatId !== finishedId) {
    try {
      const full = hostedTurnStaysOnServer(remoteRef.current)
        ? await api.getConversationById(queued.chatId)
        : await api.getConversation(ws, queued.chatId);
      msgs = (full.messages as ChatMessage[]) ?? [];
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
      return false;
    }
  }
  await runTurn(
    ws,
    queued.chatId,
    [...msgs, userMessage(expandProjectMentions(queued.item.text, mentionProjects), queued.item.images ?? [])],
    undefined,
    hosted && queued.chatId === finishedId,
    followedHomes.has(queued.chatId),
  );
  return true;
}

/** Send what was queued behind a turn this window only watched, such as a captain's automatic run. */
async function drainFollowedQueue(chatId: string, ws: string, latest: ChatMessage[]) {
  if (!pendingRef.current[chatId]?.length || chatShouldQueue(turnsRef.current, chatId)) return;
  followedHomes.set(chatId, ws);
  let rows = latest;
  if (!rows.length) {
    try {
      rows = ((await api.getConversation(ws, chatId)).messages as ChatMessage[]) ?? [];
    } catch (e) {
      setFlash({ kind: "err", text: String(e) });
      return;
    }
    if (chatShouldQueue(turnsRef.current, chatId)) return;
  }
  await continueWithPending(chatId, ws, closeDanglingToolCalls(rows));
}

function flushPending(chatId: string) {
  if (!chatId || chatShouldQueue(turnsRef.current, chatId)) return;
  const home = followedHomes.get(chatId);
  if (home) {
    void drainFollowedQueue(chatId, home, []);
    return;
  }
  if (!workspace) return;
  void continueWithPending(chatId, workspace, messages);
}

function closePendingEdit(chatId: string) {
  rememberEdit(null);
  if (!busyRef.current || followedHomes.has(chatId)) flushPending(chatId);
}

function beginPendingEdit(index: number) {
  rememberEdit({ chatId: activeId, index });
}

function savePendingEdit(index: number, text: string) {
  const chatId = activeId;
  const saved = updatePending(pendingRef.current, chatId, index, text);
  if (!saved.saved) return;
  setPending(saved.pending);
  closePendingEdit(chatId);
}

function removePendingAt(index: number) {
  const chatId = activeId;
  const editing = editingRef.current?.chatId === chatId ? editingRef.current.index : null;
  setPending(removePending(pendingRef.current, chatId, index));
  const nextIndex = pendingIndexAfterRemove(editing, index);
  if (editing == null) return;
  if (nextIndex == null) closePendingEdit(chatId);
  else rememberEdit({ chatId, index: nextIndex });
}

function clearPrompt(id: string) {
  saveComposerDraft(id, "");
  saveComposerPastes(id, []);
  const next = setDraftForChat(draftsRef.current, id, "");
  draftsRef.current = next;
  publishComposerDraft(id, "");
  setDrafts(next);
  setPastesByChat((prev) => {
    if (!(id in prev)) return prev;
    const next = { ...prev };
    delete next[id];
    return next;
  });
  const images = imagesForChat(draftImagesRef.current, id);
  for (const image of images) {
    if (image.previewUrl) URL.revokeObjectURL(image.previewUrl);
  }
  commitImages(id, []);
}

/**
 * The first prompt of a new chat is stored under "". Sending creates the real
 * id and clears that. A keystroke can still land on "" before the composer
 * rebinds, which is what the next new chat shows. Clear it once that settles.
 */
function releaseUnsavedDraft(id: string) {
  const drop = () => {
    if (activeIdRef.current !== id) return;
    clearPrompt("");
  };
  queueMicrotask(drop);
  requestAnimationFrame(drop);
}

function userMessage(text: string, images: ChatImage[]): ChatMessage {
  const finishedAt = new Date().toISOString();
  return images.length
    ? { role: "user", content: text, images, finishedAt }
    : { role: "user", content: text, finishedAt };
}

/** Drop the name marker from what is on screen. A half-written marker stays hidden. */
function hideWorktreeName(text: string, chatId = "", ws = ""): string {
  const closed = takeWorktreeName(text);
  const fresh = closed.name ? freshWorktreeName(chatId, closed.name) : "";
  if (closed.name) rememberWorktreeName(chatId, closed.name);
  if (fresh && ws) adoptWorktreeName?.(ws, fresh);
  return hideOpenWorktreeMarker(closed.text).text;
}

/** Save the suggested branch and take the marker out of the stored reply. */
function storeWorktreeName(messages: ChatMessage[], chatId: string, ws = ""): ChatMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "assistant") return message;
    const content = String(message.content ?? "");
    const taken = takeWorktreeName(content);
    if (!taken.name && taken.text === content) return message;
    const fresh = taken.name ? freshWorktreeName(chatId, taken.name) : "";
    if (taken.name) rememberWorktreeName(chatId, taken.name);
    if (fresh && ws) adoptWorktreeName?.(ws, fresh);
    changed = true;
    return { ...message, content: taken.text };
  });
  return changed ? next : messages;
}

function partialReply(id: string): { text: string; reasoning: string } {
  const live = liveByChatRef.current.get(id);
  return { text: live?.streamText ?? "", reasoning: live?.streamReasoning ?? "" };
}

async function placeEditingSend(
  folder: string,
  permission: string,
  remote: boolean,
  chatWorkspace = "",
): Promise<{ workspace: string; created: boolean; worktrees: GitWorktree[] } | null> {
  try {
    return await placeEditingChat(
      {
        workspace: folder,
        permission,
        chatWorkspace,
        remote,
      },
      {
        list: (path) => api.gitWorktrees(path),
        add: (path, branch) => api.gitWorktreeAdd(path, branch),
      },
    );
  } catch (e) {
    setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

  let seeding = false;

async function send(targetId = activeIdRef.current, textOverride?: string, runOnServerId?: string) {
  if (seeding) return;
  const active = activeIdRef.current;
  const imageKey = promptImageKey(targetId, textOverride, active);
  const override = sentPromptText(targetId, textOverride);
  const sendingSide = Boolean(targetId) && targetId !== active;
  await waitPrepares(imageKey);
  const heldImages = imagesForChat(draftImagesRef.current, imageKey);
  // Keep the short `[name]` in the stored message. The model copy swaps it for the full path.
  // `#project` becomes `project name (path)` the same way, so the model can use that folder.
  // A choice button sends its letter and leaves whatever is in the composer.
  const typed = override !== null
    ? override
    : sendingSide
      ? expandFileMentions(draftForChat(draftsRef.current, targetId), mentionFiles)
      : expandFileMentions(expandPasteTokens(draftForChat(draftsRef.current, imageKey) || draft, draftPastes), mentionFiles);
  const text = override !== null ? override : quotedPrompt(targetId, expandProjectMentions(typed, mentionProjects).trim());
  const images = persistableImages(heldImages);
  if (!canSendPrompt(text, images)) return;
  // Captains made before a project was required have nowhere to run. The draft stays.
  if (targetId && isGlobalCaptainHome(captainRecord(targetId)?.home || chatCheckout(targetId) || workspace || "")) {
    const saved = loadCaptainProfiles().find((row) => row.id === targetId);
    const listed = conversationsRef.current.find((row) => row.id === targetId)?.title?.trim();
    setCaptainSettingsOpen({
      ...(saved ?? { id: targetId, name: listed || "Captain", avatar: "wave", color: "blue", seed: 0 }),
      project: "",
    });
    return;
  }
  const blocked = linkSendBlock({
    hasWorkspace: Boolean(workspace),
    known: remoteKnownRef.current,
    remote: remoteRef.current,
    linkReady: linkReadyRef.current,
  });
  if (blocked) {
    setFlash(blocked);
    return;
  }
  if (!workspace) {
    setFolderOpen(true);
    return;
  }
  const sendingChat = targetId ? conversationsRef.current.find((row) => row.id === targetId) : undefined;
  const focusedChip = !targetId || targetId === activeIdRef.current;
  const sendPermission = focusedChip ? permissionRef.current : sendingChat?.permission || permissionRef.current;
  const sendingModel = focusedChip ? modelRef.current : sendingChat?.model || modelRef.current;
  const signedIn = providerReadyFor(sendingModel, runtime?.providers, runtime?.ready);
  if (!signedIn.ready) {
    const profile = providerProfile(sendingModel);
    setFlash({
      kind: "err",
      text: signedIn.hint || (profile.id === "xai" ? runtime?.hint || "Grok isn’t signed in." : `Sign in to ${profile.agentName}.`),
    });
    return;
  }
  if (imageKey === NEW_THREAD_DRAFT) commitImages(NEW_THREAD_DRAFT, []);
  let ws = workspace;
  try {
    ws = await api.openFolder(ws);
  } catch (e) {
    setFlash({ kind: "err", text: String(e) });
    return;
  }
  let hostedCopy = false;
  const fromWorkspace = ws;
  const copyToServer = seedOnSend({
    serverId: runOnServerId ?? "",
    emptyChat: !targetId || (targetId === activeIdRef.current && messages.length === 0),
    localProject: !hostedTurnStaysOnServer(remoteRef.current),
    forcedText: override !== null && imageKey !== NEW_THREAD_DRAFT,
  });
  if (copyToServer && runOnServerId) {
    seeding = true;
    setBusy(true);
    busyRef.current = true;
    setFlash({ kind: "ok", text: "Copying this project to the server…" });
    try {
      const planted = await api.seedProjectOnServer(ws, runOnServerId);
      ws = planted.workspace;
      hostedCopy = true;
      openSeededProjectRef?.current?.(planted.workspace, planted.name);
      if (targetId) void api.deleteConversation(fromWorkspace, targetId).catch(() => undefined);
      setFlash(null);
    } catch (e) {
      seeding = false;
      busyRef.current = false;
      setBusy(false);
      setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      return;
    }
    seeding = false;
  }
  if (override === null) setReplyQuote(targetId, null);
  const placingKey = targetId || "";
  if ((placingKey && placingChats.has(placingKey)) || (!placingKey && placingNewChat)) {
    if (placingKey) {
      setPending(enqueuePending(pendingRef.current, placingKey, text, images));
      if (override === null || imageKey === NEW_THREAD_DRAFT) clearPrompt(placingKey);
    }
    return;
  }
  if (placingKey) placingChats.add(placingKey);
  else placingNewChat = true;
  let id = targetId;
  let turnStarted = false;
  try {
  let createdNew = false;
  const treeFrom = ws;
  let editingTree: { created: boolean; worktrees: GitWorktree[] } | null = null;
  const remoteSend = hostedCopy || hostedTurnStaysOnServer(remoteRef.current) || Boolean(remoteRef.current);
  if (!id) {
    const placed = await placeEditingSend(treeFrom, sendPermission, remoteSend);
    if (!placed) return;
    ws = placed.workspace;
    editingTree = placed;
  }
  if (!id) {
    createdNew = true;
    const now = nowIso();
    id = newConversationId();
    placingChats.add(id);
    expectSidebarChat(id);
    const chosenModel = modelRef.current;
    const chosenEffort = effortRef.current;
    const chosenWindow = contextWindowRef.current;
    const title = conversationTitleFrom([userMessage(displayProjectMentions(typed, mentionProjects).trim(), images)]);
    const sortOrder = nextTopSort(conversationsRef.current.map((row) => row.sort_order));
    let created: ConversationSummary = {
      id,
      title,
      created_at: now,
      updated_at: now,
      kind: takeNewThreadKind(),
      sort_order: sortOrder,
      model: chosenModel || null,
      effort: chosenEffort || null,
      context_window: chosenWindow || null,
      permission: permissionRef.current || null,
      // A server turn uses the key saved on that machine, not a login that exists only here.
      ...(pendingChatAccount() && !remoteSend ? { provider_account: pendingChatAccount() } : {}),
    };
    // A paired cloud project creates the chat on the server from the prompt.
    // Writing the empty row locally is what shows a second "New chat".
    if (!(hostedCopy || hostedTurnStaysOnServer(remoteRef.current))) {
      try {
        const saved = await api.saveConversation(ws, { ...created, messages: [] });
        // The database places a new chat above the list. The payload's zero is not that place.
        if (typeof saved.sort_order === "number") created = { ...created, sort_order: saved.sort_order };
      } catch (e) {
        if (editingTree?.created) await api.gitWorktreeRemove(treeFrom, ws).catch(() => undefined);
        setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return;
      }
    }
    const pendingPlanKey = imageKey === NEW_THREAD_DRAFT ? NEW_THREAD_DRAFT : "";
    const pendingPlan = planByChatRef.current.get(pendingPlanKey);
    if (pendingPlan) {
      planByChatRef.current.delete(pendingPlanKey);
      if (providerProfile(chosenModel).planMode) rememberPlan(id, pendingPlan);
    }
    const carried = hostedCopy ? [] : conversationsRef.current;
    conversationsRef.current = [created, ...carried.filter((row) => row.id !== id)];
    setConversations(conversationsRef.current);
    setActiveId(id);
    activeIdRef.current = id;
    saveConversation(ws, id);
    // The prompt was typed against the unsaved new chat (id ""). Sending gives it a
    // real id. Leave the text on that id so clearPrompt removes it, instead of
    // leaving it under "" for the next new chat.
    setDrafts(() => {
      const next = claimDraftForChat(draftsRef.current, id, (value) => !value);
      draftsRef.current = next;
      const moved = next[id];
      publishComposerDraft(id, typeof moved === "string" ? moved : "");
      publishComposerDraft("", "");
      return next;
    });
    setPastesByChat((prev) => claimDraftForChat(prev, id, (value) => value.length === 0));
    setDraftImages((prev) => claimDraftForChat(prev, id, (value) => value.length === 0));
    releaseUnsavedDraft(id);
  }
  // The empty prompt can be on screen while this chat still has messages.
  // Clearing the draft first, then sending the blank list, drops that history.
  const onScreen = turnAppliesToChat(id, activeIdRef.current);
  const hostedNow = hostedCopy || hostedTurnStaysOnServer(remoteRef.current);
  if (id) followedHomes.delete(id);
  if (!hostedNow && id && chatShouldQueue(turnsRef.current, id)) {
    setPending(enqueuePending(pendingRef.current, id, text, images));
    if (override === null || imageKey === NEW_THREAD_DRAFT) clearPrompt(id);
    return;
  }
  // A chat created by this send has no history yet. The transcript on screen
  // belongs to the conversation the new thread was opened over.
  // The row's folder is the checkout, not whichever linked tree is open.
  let movedFrom = "";
  if (!createdNew && id && !remoteSend) {
    const remembered = chatCheckout(id);
    const openHasChat = conversationsRef.current.some((row) => row.id === id);
    const folderFrom = (listed: GitWorktree[]) =>
      storedChatFolder({
        id,
        open: treeFrom,
        remembered,
        openHasChat,
        listsLoaded: listed.length > 0,
        linked: listed
          .filter((row) => !row.main && !row.bare)
          .map((row) => ({
            path: row.path,
            known: worktreeChatsKnown(row.path),
            hasChat: worktreeChatListed(row.path, id),
          })),
      });
    let listed = worktreeListsFor(treeFrom);
    // The sidebar list is enough when it already names one folder. Git and the
    // head probe stay for the case where a linked copy might still be unpublished.
    let source = folderFrom(listed);
    if (!source && remembered) {
      try {
        await api.getConversation(remembered, id, undefined, true);
        source = remembered;
      } catch {
        source = "";
      }
    }
    if (!source) {
      if (!listed.length) {
        try {
          listed = await api.gitWorktrees(treeFrom);
          if (listed.length) publishWorktreeList(treeFrom, listed);
        } catch {
          listed = [];
        }
        source = folderFrom(listed);
      }
      if (!source) {
        source = await findStoredChat(
          {
            id,
            open: treeFrom,
            remembered,
            tabHome: chatHomeFromTabs(id, loadOpenTabs()),
            worktrees: listed,
          },
          async (path) => {
            await api.getConversation(path, id, undefined, true);
            return true;
          },
        );
      }
    }
    if (!source) {
      setFlash({ kind: "err", text: "Chat not found in this repo." });
      return;
    }
    ws = source;
  } else if (!createdNew && id) {
    const known = chatCheckout(id);
    if (known) ws = known;
  }
  let history = createdNew ? [] : onScreen ? closeDanglingToolCalls(messages) : [];
  if (!createdNew && id) {
    const pendingTranscript = transcriptLoad(id);
    if (pendingTranscript) {
      const full = await pendingTranscript;
      if (full) {
        const loaded = closeDanglingToolCalls(full);
        // The screen can still be the chat we left, or only the last page.
        history = screenHasTranscript(id) ? [...messagesForSend(history, loaded)] : loaded;
      }
    }
    if (history.length === 0 && !unbornChats.has(id)) {
      try {
        const full = hostedTurnStaysOnServer(remoteRef.current)
          ? await api.getConversationById(id)
          : await api.getConversation(ws, id);
        history = [...messagesForSend(history, closeDanglingToolCalls((full.messages as ChatMessage[]) ?? []))];
      } catch (e) {
        setFlash({ kind: "err", text: String(e) });
        return;
      }
    }
  }
  if (!createdNew && id) {
    const placed = await placeEditingSend(treeFrom, sendPermission, remoteSend, remoteSend ? "" : ws);
    if (!placed) return;
    editingTree = placed;
    if (placed.created && !isSameProject(ws, placed.workspace)) {
      let stored: Awaited<ReturnType<typeof api.getConversation>>;
      const storedAt = ws;
      try {
        stored = await api.getConversation(storedAt, id);
      } catch (e) {
        await api.gitWorktreeRemove(storedAt, placed.workspace).catch(() => undefined);
        setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return;
      }
      const record = movedConversation(stored, history);
      const messages = closeDanglingToolCalls(record.messages as ChatMessage[]);
      let savedMove = false;
      const moveError = await moveChatRecord(storedAt, placed.workspace, id, { ...record, messages }, {
        save: async (path, conversation) => {
          await api.saveConversation(path, conversation);
          savedMove = true;
        },
        remove: (path, chat) => api.deleteConversation(path, chat),
      });
      if (moveError) {
        if (!savedMove) await api.gitWorktreeRemove(storedAt, placed.workspace).catch(() => undefined);
        setFlash({ kind: "err", text: moveError });
        return;
      }
      clearFolderChatPointer(storedAt, id);
      history = messages;
      movedFrom = storedAt;
      ws = placed.workspace;
    } else {
      ws = placed.workspace;
    }
  }
  const followFrom = movedFrom || treeFrom;
  if (id && editingTree && !isSameProject(followFrom, ws)) {
    placeChatOnWorktree?.(followFrom, ws, editingTree.worktrees, id);
  }
  if (id && movedFrom && !isSameProject(movedFrom, ws)) clearFolderChatPointer(movedFrom, id);
  if (id && !isSameProject(treeFrom, ws)) clearFolderChatPointer(treeFrom, id);
  if (onScreen) stickToBottomRef.current = true;
  if (override === null || imageKey === NEW_THREAD_DRAFT) clearPrompt(id);
  // The turn registers itself before the first await. Follow-ups queue on that,
  // so this lock must not stay held for the whole reply.
  placingNewChat = false;
  if (targetId) placingChats.delete(targetId);
  if (id) placingChats.delete(id);
  turnStarted = true;
  await runTurn(ws, id, [...history, userMessage(promptWithWorktreeName(text, history, id, ws), images)], undefined, hostedCopy);
  } finally {
    if (!turnStarted) {
      placingNewChat = false;
      if (targetId) placingChats.delete(targetId);
      if (id) placingChats.delete(id);
    }
  }
}

const QUIET_LIVE: HostedLive = { messages: [], streamText: "", streamReasoning: "", liveTools: [], activity: null };

/** `prev` null repaints everything. */
function paintHostedLive(id: string, prev: HostedLive | null, next: HostedLive) {
  const moved = !prev || next.messages !== prev.messages;
  rememberLive(id, next);
  // After rememberLive, whose merge would keep rows the server dropped.
  if (moved && next.messages.length) shownMessagesRef.current.set(id, next.messages);
  if (!prev || next.activity !== prev.activity) markRunning(id, { activity: next.activity });
  if (!turnAppliesToChat(id, activeIdRef.current)) return;
  if (moved && next.messages.length) setMessages(next.messages);
  if (!prev || next.streamText !== prev.streamText) setStreamText(next.streamText);
  if (!prev || next.streamReasoning !== prev.streamReasoning) setStreamReasoning(next.streamReasoning);
  if (!prev || next.liveTools !== prev.liveTools) setLiveTools(next.liveTools);
  if (!prev || next.activity !== prev.activity) setRunningActivity(next.activity);
}

function noteHostedUsage(id: string, raw: unknown) {
  const usage = parseChatUsage(raw);
  if (!usage) return;
  setUsageByChat((prev) => (sameChatUsage(prev[id], usage) ? prev : { ...prev, [id]: usage }));
  setUsageTick();
}

/**
 * One server turn on the full stream, whether this window sent it or joined it.
 * `sent` is the prompt this window painted before the server had it.
 */
async function openHostedStream(
  id: string,
  streamId: string,
  epoch: number,
  ac: AbortController,
  start: ChatMessage[],
  sent: ChatMessage | null,
  startedAt: number,
  onBegin?: (frame: HostedStreamFrame) => void,
  accepted?: Promise<unknown>,
  sentText = "",
) {
  let live: HostedLive = { ...QUIET_LIVE, messages: start };
  let lost = false;
  // `live` holds the stream's exact transcript. `shown` adds member reports it has not taken in yet.
  let shown = live;
  let channel: ChatMessage[] = [];
  let began = false;
  let over = false;
  let captain = false;
  let asking = "";
  let asked = 0;
  let clock = startedAt;
  let grace = 0;
  let resolve: (rows: ChatMessage[]) => void = () => {};
  const done = new Promise<ChatMessage[]>((r) => (resolve = r));
  const mine = () => turnEpoch.get(id) === epoch;

  const overlay = (next: HostedLive): HostedLive => {
    const messages = withLateReports(next.messages, channel);
    return messages === next.messages ? next : { ...next, messages };
  };
  const paint = (next: HostedLive) => {
    const prev = shown;
    const moved = next.messages !== live.messages;
    live = next;
    shown = moved ? overlay(next) : prev.messages === next.messages ? next : { ...next, messages: prev.messages };
    if (mine() && !stoppedChats.has(id)) paintHostedLive(id, prev, shown);
  };
  const takePosts = (stored: ChatMessage[]) => {
    if (over || !mine()) return;
    channel = stored;
    if (!began) return;
    const prev = shown;
    shown = overlay(live);
    if (shown.messages.length === prev.messages.length && shown.messages.every((row, i) => row === prev.messages[i])) {
      shown = prev;
      return;
    }
    if (!stoppedChats.has(id)) paintHostedLive(id, prev, shown);
  };
  const dismiss = () => {
    if (!asking) return;
    asking = "";
    asked++;
    // The answer came from elsewhere or the turn moved on. Nothing is sent back.
    rejectShells(id);
  };
  const ask = (command: string) => {
    if (!command || asking === command || ac.signal.aborted) return;
    dismiss();
    asking = command;
    const mineAsk = ++asked;
    // The server only asks in ask mode, whatever this window's row says.
    void confirmShell(command, id, true).then((ok) => {
      if (asked !== mineAsk || over || !mine() || ac.signal.aborted) return;
      asking = "";
      void api.hostedShellAnswer(id, ok).catch((e) => {
        if (turnAppliesToChat(id, activeIdRef.current)) setFlash({ kind: "err", text: String(e) });
      });
    });
  };
  const finish = (rows: ChatMessage[]) => {
    if (over) return;
    over = true;
    if (streamPosts.get(id) === takePosts) streamPosts.delete(id);
    window.clearTimeout(grace);
    dismiss();
    unlisten();
    ac.signal.removeEventListener("abort", onAbort);
    void api.hostedStream("detach", streamId).catch(() => undefined);
    resolve(rows);
  };
  const stop = () => {
    if (over || grace) return;
    dismiss();
    if (sent && !began) {
      // The prompt may not have left yet. Then it must not leave at all.
      void Promise.resolve(accepted)
        .then((ok) => (ok === true ? api.hostedStream("cancel", streamId) : undefined))
        .catch(() => undefined);
    } else void api.hostedCancel(id);
    live = { ...live, activity: null, liveTools: [] };
    shown = { ...shown, activity: null, liveTools: [] };
    if (mine()) {
      liveByChatRef.current.set(id, shown);
      if (turnAppliesToChat(id, activeIdRef.current)) setLiveTools([]);
    }
    // The server normally answers with what it saved. An unreachable one must not hold the chat.
    grace = window.setTimeout(() => finish(settledTranscript({ live: shown, stored: null, sent, began, stopped: true })), 8000);
  };
  const onAbort = () => {
    // A newer prompt replaces this turn on the server.
    if (!mine()) {
      hostedTurnWasReplaced(id);
      finish(live.messages);
      return;
    }
    stop();
  };
  const unlisten = await api.onHostedStream(streamId, (frame) => {
    if (over || !mine()) return;
    if (frame.kind === "snapshot") {
      if (frame.turn) joinedTurns.add(frame.turn);
      captain = frame.chat_kind === "captain" || Boolean(captainRecord(id));
      if (!began) {
        began = true;
        unbornChats.delete(id);
        if (!sent && frame.started_at) clock = Math.min(frame.started_at, Date.now());
        markStreamed(id, true);
        onBegin?.(frame);
        if (over || !mine()) return;
      }
      noteHostedUsage(id, frame.context_usage);
      const next = liveFromSnapshot(live.messages, frame);
      live = next;
      shown = overlay(next);
      if (!stoppedChats.has(id)) paintHostedLive(id, null, shown);
      const command = frame.approval?.command ?? "";
      if (command) ask(command);
      else dismiss();
    } else if (frame.kind === "event" && frame.event) {
      const event = frame.event;
      if (event.kind === "approval") ask(event.text ?? "");
      else if (event.kind === "approval_done" || event.kind === "stopping") dismiss();
      if (event.kind === "refresh") bumpFiles();
      if (event.saved?.context_usage) noteHostedUsage(id, event.saved.context_usage);
      paint(liveAfterEvent(live, event));
    } else if (frame.kind === "offline") {
      if (began) paint({ ...live, activity: { kind: "tool", label: RECONNECTING } });
    } else if (frame.kind === "end") {
      const stored = frame.conversation?.messages ?? null;
      captain ||= frame.conversation?.kind === "captain";
      if (stored) {
        noteSynced(id, true);
        noteHostedUsage(id, frame.conversation?.context_usage);
      }
      const at = sent ? start.lastIndexOf(sent) : -1;
      const before = at >= 0 ? start.slice(0, at) : [];
      const unsure = frame.delivery === "unsure";
      lost = !began && at >= 0 && (frame.delivery === "lost" || (unsure && !promptArrived(before, stored ?? [], sentText)));
      if (lost) {
        if (captain || captainRecord(id)) void refreshCaptains();
        if (!ac.signal.aborted && !frame.stopped) {
          const why =
            frame.error ||
            (stored || frame.missing
              ? "The connection dropped before your message reached the server."
              : "The connection dropped and the server could not confirm your message.");
          setFlash({ kind: "err", text: `${why.replace(/[.\s]*$/, ".")} Your message is back in the composer.` });
        }
        finish(withoutLostPrompt(before, stored));
        return;
      }
      let rows = settledTranscript({
        live: began && !stored?.length ? shown : live,
        stored,
        sent,
        began,
        stopped: Boolean(frame.stopped) || ac.signal.aborted,
        failed: Boolean(frame.error),
        taken: frame.delivery === "taken" || unsure,
      });
      if (began && stored?.length && !captain) rows = stampTurnDuration(rows, Math.max(0, Date.now() - clock), nowIso());
      if (frame.error && frame.error !== "Stopped." && turnAppliesToChat(id, activeIdRef.current)) setFlash({ kind: "err", text: frame.error });
      if (captain) void refreshCaptains();
      finish(rows);
    }
  });
  ac.signal.addEventListener("abort", onAbort);
  if (sent) markStreamed(id, true);
  if (mine()) streamPosts.set(id, takePosts);
  return {
    done,
    stop,
    began: () => began,
    lost: () => lost,
    /** The server took the older path. */
    drop: () => {
      if (mine()) markStreamed(id, false);
      finish(live.messages);
    },
    close: () => finish(live.messages),
  };
}

/** Put a prompt the server never took back in the composer, with what was queued behind it. */
function recoverLostPrompt(id: string, prompt: ChatMessage) {
  const marker = `\n\n${worktreeNamePrompt(false)}`;
  const text = String(prompt.content ?? "");
  const queued = pendingRef.current[id] ?? [];
  if (queued.length) {
    if (editingRef.current?.chatId === id) rememberEdit(null);
    setPending(clearPendingForChat(pendingRef.current, id));
  }
  const own = text.endsWith(marker) ? text.slice(0, -marker.length) : text;
  commitDraft(id, recoveredDraft([own, ...queued.map((item) => item.text)], draftForChat(draftsRef.current, id)));
  const images = [...(prompt.images ?? []), ...queued.flatMap((item) => item.images ?? [])];
  if (images.length) commitImages(id, appendPromptImages(images, imagesForChat(draftImagesRef.current, id)));
}

function finishHostedStream(id: string, ws: string, epoch: number, ac: AbortController, rows: ChatMessage[], lost = false) {
  if (turnEpoch.get(id) !== epoch) return;
  noteConversationFinished(id, nowIso());
  rememberReplySeries(id, rows);
  noteSettled(id);
  markStreamed(id, false);
  stoppedChats.delete(id);
  if (rows.length) shownMessagesRef.current.set(id, rows);
  else if (lost) {
    shownMessagesRef.current.delete(id);
    unbornChats.add(id);
  }
  if (turnsRef.current.get(id) === ac) turnsRef.current.delete(id);
  if (abortRef.current === ac) abortRef.current = null;
  liveByChatRef.current.delete(id);
  if (sideChatIdRef?.current === id) {
    rememberSplitPane(id, { messages: rows, streamText: "", streamReasoning: "", liveTools: [], activity: null });
    setSecondaryLiveStream({ streamText: "", streamReasoning: "", liveTools: [], runningActivity: null });
  }
  if (runningIdRef.current === id) {
    turnMessagesRef.current = null;
    turnLiveRef.current = { streamText: "", streamReasoning: "", liveTools: [], activity: null };
    runningIdRef.current = "";
    setRunningId("");
  }
  clearRunning(id);
  rejectShells(id);
  syncRunningFromTurns();
  if (turnAppliesToChat(id, activeIdRef.current)) {
    if (rows.length || lost) setMessages(rows);
    setStreamText("");
    setStreamReasoning("");
    setLiveTools([]);
    setRunningActivity(null);
    setTurnStartedAt(0);
  }
  const waiting = waitingTurns.get(id);
  waitingTurns.delete(id);
  if (waiting && !pendingRef.current[id]?.length) void joinHostedStream(waiting.ws || ws, waiting.info);
}

/** Attach to a turn the server is already running and paint it like one started here. */
async function joinHostedStream(ws: string, info: HostedTurnInfo) {
  const id = info.conversation_id;
  if (!id || info.stopping || joinedTurns.has(info.turn) || deletedIdsRef.current.has(id)) return;
  if (turnsRef.current.has(id) || joiningStreams.has(id)) {
    waitingTurns.set(id, { ws, info });
    return;
  }
  joiningStreams.add(id);
  const before = turnEpoch.get(id) ?? 0;
  const epoch = before + 1;
  turnEpoch.set(id, epoch);
  sealedEpoch.delete(id);
  const ac = new AbortController();
  const streamId = crypto.randomUUID();
  const held = shownMessagesRef.current.get(id) ?? [];
  try {
    const feed = await openHostedStream(id, streamId, epoch, ac, held, null, Date.now(), (frame) => {
      const startedAt = Math.min(frame.started_at || info.started_at || Date.now(), Date.now());
      turnsRef.current.set(id, ac);
      busyRef.current = true;
      setBusy(true);
      startRunningTurn(id, startedAt);
      if (frame.model) markRunning(id, { model: frame.model });
      if (isSameProject(ws, workspace) && !conversationsRef.current.some((row) => row.id === id)) {
        // A new chat reaches the server's list only after its first round.
        const at = info.created_at || new Date(startedAt).toISOString();
        const row: ConversationSummary = {
          id,
          title: frame.title || info.title || "Chat",
          created_at: at,
          updated_at: at,
          kind: frame.chat_kind || info.kind || "chat",
          model: frame.model || info.model || null,
          permission: info.permission || null,
          sort_order: nextTopSort(conversationsRef.current.map((item) => item.sort_order)),
        };
        expectSidebarChat(id);
        conversationsRef.current = [row, ...conversationsRef.current];
        setConversations((rows) => (rows.some((item) => item.id === id) ? rows : [row, ...rows]));
      }
      if (turnAppliesToChat(id, activeIdRef.current)) {
        setRunningId(id);
        runningIdRef.current = id;
        runningWsRef.current = ws;
        abortRef.current = ac;
        setTurnStartedAt(startedAt);
      } else if (!runningIdRef.current) {
        runningWsRef.current = ws;
      }
    });
    try {
      const reply = await api.hostedStream("attach", streamId, ws, id);
      if (!reply.supported) feed.close();
    } catch {
      feed.close();
    }
    const rows = await feed.done;
    joiningStreams.delete(id);
    if (turnEpoch.get(id) !== epoch) return;
    if (feed.began()) {
      finishHostedStream(id, ws, epoch, ac, rows);
      await continueWithPending(id, ws, rows, true);
      return;
    }
    // It ended before this window got there.
    joinedTurns.add(info.turn);
    if (rows.length && rows !== held) settleIdleHosted(id, rows);
    const waiting = waitingTurns.get(id);
    waitingTurns.delete(id);
    if (waiting) void joinHostedStream(waiting.ws, waiting.info);
  } catch {
    joiningStreams.delete(id);
  }
}

function settleIdleHosted(id: string, rows: ChatMessage[]) {
  if (turnsRef.current.has(id) || !rows.length) return;
  const held = shownMessagesRef.current.get(id);
  if (!held && !turnAppliesToChat(id, activeIdRef.current)) return;
  const next = serverTranscript(held ?? [], rows);
  if (next === held) return;
  liveByChatRef.current.delete(id);
  shownMessagesRef.current.set(id, next);
  if (turnAppliesToChat(id, activeIdRef.current)) setMessages(next);
}

bindStreamDriver({
  posts: (id, stored) => streamPosts.get(id)?.(stored),
  join: (ws, info) => void joinHostedStream(ws, info),
  refresh: (ws, id) => {
    if (turnsRef.current.has(id) || joiningStreams.has(id)) return;
    if (!shownMessagesRef.current.has(id) && activeIdRef.current !== id) return;
    const epoch = turnEpoch.get(id);
    void api
      .getHostedConversation(ws, id, true)
      .then((full) => {
        if (full.synced && turnEpoch.get(id) === epoch) settleIdleHosted(id, (full.messages as ChatMessage[]) ?? []);
      })
      .catch(() => undefined);
  },
});

async function runTurn(
  ws: string,
  id: string,
  next: ChatMessage[],
  after?: (done: ChatMessage[]) => Promise<void>,
  hostedCopy = false,
  /** The chat is known to be local, whatever project is open now. */
  localOnly = false,
) {
  const onServer = !localOnly && (hostedCopy || hostedTurnStaysOnServer(remoteRef.current));
  const epoch = (turnEpoch.get(id) ?? 0) + 1;
  turnEpoch.set(id, epoch);
  sealedEpoch.delete(id);
  if (onServer) cutHostedTail(id);
  waitingTurns.delete(id);
  rememberLive(id, { messages: next, streamText: "", streamReasoning: "", liveTools: [], activity: null });
  showLive(id);
  const ac = new AbortController();
  const previous = turnsRef.current.get(id);
  if (previous && onServer) replaceHostedTurn(id);
  previous?.abort();
  turnsRef.current.set(id, ac);
  busyRef.current = true;
  setBusy(true);
  const startedAt = Date.now();
  startRunningTurn(id, startedAt);
  dismissFinishedCommandRuns(id);
  setUnseenFinished((prev) => clearUnseenFinished(prev, id));
  const foreground = turnAppliesToChat(id, activeIdRef.current);
  if (foreground) {
    setRunningId(id);
    runningIdRef.current = id;
    runningWsRef.current = ws;
    abortRef.current = ac;
    setStreamText("");
    setStreamReasoning("");
    setLiveTools([]);
    setRunningActivity(null);
    setTurnStartedAt(startedAt);
  } else if (!runningIdRef.current) {
    runningWsRef.current = ws;
  }
  const visible = () => turnAppliesToChat(id, activeIdRef.current);
  let latestMessages = closeDanglingToolCalls(next);
  let latestUsage = liveUsage.get()[id];
  let latestCompaction: { summary: string; through: number } | null = compactionByChat[id] ?? null;
  let persistQueue = Promise.resolve();
  const saveMessages = (snapshot: ChatMessage[], options?: { flush?: boolean }) => {
    latestMessages = snapshot;
    persistQueue = persistQueue
      .then(() => persist(snapshot, id, ws, latestUsage, latestCompaction, options))
      .catch(() => undefined);
  };
  const chat = conversationsRef.current.find((row) => row.id === id) ?? conversations.find((row) => row.id === id);
  const focusedChip = id === activeIdRef.current;
  const chip = {
    model: focusedChip ? modelRef.current : chat?.model || modelRef.current,
    effort: focusedChip ? effortRef.current : chat?.effort || effortRef.current,
    contextWindow: focusedChip ? contextWindowRef.current : chat?.context_window || contextWindowRef.current,
    permission: focusedChip ? permissionRef.current : chat?.permission || permissionRef.current,
  };
  // Before the first reply the composer chip is the choice, even when the empty
  // chat was created with the previous conversation's model.
  const unanswered = !next.some((message) => message.role === "assistant");
  const chosenModel = modelForTurn(next, chat?.model, chip.model);
  // Opening this chat while it runs reads the model from the row. Without this,
  // the row still says the model from before the turn and the input stays there.
  if (chosenModel && chosenModel !== (chat?.model || "").trim()) {
    rememberChatSettings(id, { model: chosenModel });
  }
  const turnSettings = composerSettingsForChat(
    {
      model: unanswered ? null : chosenModel,
      effort: chat?.effort,
      contextWindow: chat?.context_window,
      permission: chat?.permission,
    },
    models,
    { ...chip, model: chosenModel || chip.model },
  );
  if (turnSettings.model) {
    turnModelByChat.set(id, turnSettings.model);
    noteSentModel(id, turnSettings.model);
    markRunning(id, { model: turnSettings.model });
  }
  if (onServer) {
    const prompt = [...next].reverse().find((message) => message.role === "user");
    const text = expandProjectMentions(
      expandImageTokens(String(prompt?.content ?? ""), prompt?.images ?? []),
      mentionProjects,
    ).trim();
    if (!text) {
      if (visible()) setFlash({ kind: "err", text: "prompt is empty" });
      turnsRef.current.delete(id);
      syncRunningFromTurns();
      return;
    }
    const streamId = crypto.randomUUID();
    const request = {
      workspace: ws,
      streamId,
      conversationId: id,
      prompt: text,
      model: turnSettings.model,
      effort: turnSettings.effort,
      permission: turnSettings.permission,
      contextWindow: turnSettings.contextWindow || undefined,
      serviceTier: openAiServiceTier(turnSettings.model),
      modelsUsed: conversationsRef.current.find((row) => row.id === id)?.models_used,
    };
    let streamed = false;
    let deciding = true;
    let listening = false;
    let unlisten: (() => void) | undefined;
    let finishWait: (() => void) | undefined;
    const onAbort = () => {
      // The stream's own listener stops it, even before the server answered.
      if (streamed || (deciding && listening)) return;
      // A newer prompt already owns the chat. Cancel would hit that turn.
      if (turnEpoch.get(id) !== epoch) {
        hostedTurnWasReplaced(id);
        finishWait?.();
        return;
      }
      void api.hostedCancel(id);
      void api.hostedCancel(streamId);
      finishWait?.();
    };
    ac.signal.addEventListener("abort", onAbort);
    try {
      const finished = new Promise<void>((resolve) => {
        finishWait = resolve;
      });
      unlisten = await api.onChat((ev) => {
        // The sender joins under streamId. A chat that was already open joined under another id.
        // Both publish the same conversation, so either `done` ends this wait.
        const own = ev.stream_id === streamId;
        const followedDone = ev.kind === "done" && ev.conversation?.id === id;
        if (!own && !followedDone) return;
        if (streamed || (deciding && !own && isStreamHome(ws))) return;
        // Tokens from the turn this prompt replaced. They are not the reply.
        if (!acceptHostedFrame(id, ev.epoch, ev.kind)) return;
        if (ev.kind === "delta" && ev.text && own) {
          const live = liveByChatRef.current.get(id);
          const streamText = `${live?.streamText ?? ""}` + ev.text;
          rememberLive(id, { streamText });
          if (visible()) setStreamText(streamText);
        } else if (ev.kind === "status" && own) {
          if (hostedTurnStopped(ev.text)) {
            rememberLive(id, { activity: null });
            if (visible()) setRunningActivity(null);
            return;
          }
          const activity = activityFromTurnStatus(ev.text);
          const live = liveByChatRef.current.get(id);
          const prior = live?.streamText ?? "";
          const tool = hostedStatusIsTool(ev.text ?? "");
          const streamReasoning = tool
            ? appendHostedThought(live?.streamReasoning ?? "", prior)
            : (live?.streamReasoning ?? "");
          rememberLive(id, {
            activity,
            streamText: tool ? "" : prior,
            streamReasoning,
          });
          markRunning(id, { activity });
          if (visible()) {
            setRunningActivity(activity);
            if (tool) {
              setStreamText("");
              setStreamReasoning(streamReasoning);
            }
          }
        } else if (ev.kind === "shell_approval" && ev.text && own) {
          const command = ev.text;
          void confirmShell(command, id).then((ok) => {
            void api.hostedShellAnswer(id, ok);
          });
        } else if (ev.kind === "error" && own) {
          rememberLive(id, { activity: null });
          // Stop ends the turn. It is not a failure the composer should toast.
          if (visible()) {
            setRunningActivity(null);
            if (ev.text !== "Stopped.") {
              setFlash({ kind: "err", text: ev.text || "the server could not finish the turn" });
            }
          }
          finishWait?.();
        } else if (ev.kind === "done") {
          const saved = ev.conversation;
          const incoming = (saved?.messages as ChatMessage[] | undefined) ?? [];
          const live = liveByChatRef.current.get(id);
          const painted = live?.messages ?? latestMessages;
          if (isHostedCaptain(saved?.kind || chat?.kind, chat?.kind === "captain" || Boolean(captainRecord(id)), painted, incoming)) {
            const channel = finishedCaptainTranscript(painted, incoming, text);
            if (channel.length) {
              latestMessages = channel;
              rememberReplySeries(id, channel);
              rememberLive(id, { messages: channel, streamText: "", streamReasoning: "", liveTools: [], activity: null });
              shownMessagesRef.current.set(id, channel);
              if (visible()) {
                setMessages(channel);
                setStreamText("");
                setStreamReasoning("");
                setRunningActivity(null);
              }
            }
            void refreshCaptains();
            finishWait?.();
            return;
          }
          // A stopped turn can publish the transcript from before this prompt.
          // The optimistic copy is already on screen, so a shorter one does not replace it.
          const held = mergeHostedTranscript(live?.messages ?? [], incoming);
          const messages = withTurnModel(
            id,
            commitPartialReply(held, {
              text: live?.streamText ?? "",
              reasoning: live?.streamReasoning ?? "",
            }),
          );
          if (messages.length) {
            latestMessages = messages;
            rememberReplySeries(id, messages);
            const covered = messagesShowStream(messages, live?.streamText ?? "", live?.streamReasoning ?? "");
            rememberLive(
              id,
              covered
                ? { messages, streamText: "", streamReasoning: "", liveTools: [], activity: null }
                : { messages, liveTools: [], activity: null },
            );
            if (visible()) {
              setMessages(messages);
              if (covered) {
                setStreamText("");
                setStreamReasoning("");
              }
              setRunningActivity(null);
            }
          }
          finishWait?.();
        }
      });
      let accept: (ok: boolean) => void = () => {};
      const accepted = new Promise<boolean>((r) => (accept = r));
      const feed = await openHostedStream(id, streamId, epoch, ac, next, prompt ?? null, startedAt, undefined, accepted, text).catch(() => null);
      listening = Boolean(feed);
      try {
        streamed = (await api.hostedTurn({ ...request, stream: Boolean(feed) })) === true;
        accept(streamed);
      } catch (e) {
        accept(false);
        listening = false;
        feed?.drop();
        throw e;
      }
      deciding = false;
      if (streamed && feed) {
        unlisten();
        unlisten = undefined;
        if (ac.signal.aborted) feed.stop();
        latestMessages = await feed.done;
        const lost = feed.lost() && prompt && turnEpoch.get(id) === epoch;
        if (lost) recoverLostPrompt(id, prompt);
        else if (latestMessages.length) unbornChats.delete(id);
        finishHostedStream(id, ws, epoch, ac, latestMessages, Boolean(lost));
        if (!lost && turnEpoch.get(id) === epoch) await continueWithPending(id, ws, latestMessages, true);
        return;
      }
      feed?.drop();
      if (listening && ac.signal.aborted) onAbort();
      // The open chat joins under another stream id. Its `done` replaces the live copy
      // and clears the stream. The sender's own join resolves `finished` directly.
      await finished;
    } catch (e) {
      if (visible()) setFlash({ kind: "err", text: String(e) });
    } finally {
      ac.signal.removeEventListener("abort", onAbort);
      unlisten?.();
      if (streamed || turnEpoch.get(id) !== epoch) return;
      noteConversationFinished(id, nowIso());
      stoppedChats.delete(id);
      if (turnsRef.current.get(id) === ac) turnsRef.current.delete(id);
      clearRunning(id);
      syncRunningFromTurns();
      // Stop ends the wait, not the transcript. The prompt stays in the live map
      // so the next send and a sidebar reload cannot paint the previous chat.
      const kept = liveByChatRef.current.get(id);
      if (kept && visible()) setMessages(kept.messages);
      if (visible()) {
        setRunningActivity(null);
        const painted = kept?.messages ?? [];
        const stream = getLiveStream();
        if (messagesShowStream(painted, stream.streamText, stream.streamReasoning)) {
          setStreamText("");
          setStreamReasoning("");
        }
        setTurnStartedAt(0);
        runningIdRef.current = "";
        setRunningId("");
      }
    }
    await continueWithPending(id, ws, latestMessages);
    return;
  }
  if (providerProfile(turnSettings.model).planMode && planForChat(id).state === "Pending") {
    try {
      const armed = grokPlanFromPayload(await api.grokPlanSet(ws, id, "Active", false));
      rememberPlan(id, armed);
    } catch (e) {
      if (visible()) setFlash({ kind: "err", text: String(e) });
    }
  }
  const captainTurn = isHostedCaptain(chat?.kind, Boolean(captainRecord(id)), next);
  try {
    const done = await resumeLocalTurn({
          captain: captainTurn,
          workspace: ws,
          conversationId: id,
          messages: next,
          model: turnSettings.model,
          effort: turnSettings.effort,
          contextWindow: turnSettings.contextWindow || undefined,
          permission: turnSettings.permission,
          serviceTier: openAiServiceTier(turnSettings.model),
          providerAccount: chatProviderAccount(
            conversationsRef.current.find((row) => row.id === id)?.provider_account,
          ),
          system: systemForDetached(ws, id, turnSettings),
          allowSpawn: true,
          signal: ac.signal,
          onEvent: (event) => {
            latestCompaction = keepCompaction(latestCompaction, event.compaction);
            if (event.usage) latestUsage = event.usage;
            applyDetachedEvent(id, ws, visible, event);
          },
        });
    // Close the epoch before the first await. A saved event queued behind the
    // persist must not paint a tool list over the reply.
    sealedEpoch.set(id, epoch);
    const partial = partialReply(id);
    const painted = liveByChatRef.current.get(id)?.messages ?? [];
    const named = storeWorktreeName(done, id, ws);
    // The stored captain channel is whole. Only a stopped turn leaves text unsaved.
    const finished = captainTurn
      ? ac.signal.aborted
        ? withStoppedReply(named, partial)
        : named
      : mergeFinishedTranscript(commitPartialReply(closeDanglingToolCalls(named), partial), painted);
    latestMessages = withTurnModel(id, stampTurnDuration(finished, Date.now() - startedAt, nowIso()));
    if (captainTurn && latestMessages.length) shownMessagesRef.current.set(id, latestMessages);
    const covered =
      captainTurn || messagesShowStream(latestMessages, partial.text, partial.reasoning);
    rememberLive(
      id,
      covered
        ? { messages: latestMessages, streamText: "", streamReasoning: "", liveTools: [], activity: null }
        : { messages: latestMessages, liveTools: [], activity: null },
    );
    if (visible()) {
      setMessages(latestMessages);
      if (covered) {
        setStreamText("");
        setStreamReasoning("");
        setLiveTools([]);
      }
      setRunningActivity(null);
    }
    await persistQueue;
    // Paint the sealed transcript again. A snapshot that slipped in during the
    // save would otherwise leave the tools up and the answer gone.
    if (visible() && turnEpoch.get(id) === epoch) {
      setMessages(latestMessages);
      if (covered) {
        setStreamText("");
        setStreamReasoning("");
        setLiveTools([]);
      }
    }
    const last = latestMessages[latestMessages.length - 1];
    const failed = Boolean(last && isTurnFailureMessage(last));
    const looking = visible() && viewingChatRef.current;
    const queued = Boolean(pendingRef.current[id]?.length);
    if (!ac.signal.aborted && !failed && !looking && !queued) {
      setUnseenFinished((prev) =>
        markUnseenFinished(prev, id, { aborted: false, failed: false, looking: false, queued: false }),
      );
    }
    await after?.(latestMessages);
  } catch (e) {
    latestMessages = withTurnModel(
      id,
      commitPartialReply(
        closeDanglingToolCalls(liveByChatRef.current.get(id)?.messages ?? next),
        partialReply(id),
      ),
    );
    if (latestMessages.length) {
      saveMessages(latestMessages, { flush: true });
      if (visible()) setMessages(latestMessages);
      await persistQueue;
    }
    if (visible()) setFlash({ kind: "err", text: String(e) });
  } finally {
    if (turnEpoch.get(id) === epoch) noteConversationFinished(id, nowIso());
    // Dropping the live entry first lets a deferred disk paint put the pre-send list back.
    keepShownTranscript(id, latestMessages);
    stoppedChats.delete(id);
    if (turnsRef.current.get(id) === ac) turnsRef.current.delete(id);
    if (abortRef.current === ac) abortRef.current = null;
    liveByChatRef.current.delete(id);
    subagentsByChatRef.current.delete(id);
    settleSubagentRuns(id);
    clearRunning(id);
    if (visible()) {
      setRunningActivity(null);
      const stream = getLiveStream();
      if (messagesShowStream(latestMessages, stream.streamText, stream.streamReasoning)) {
        setLiveTools([]);
        setStreamText("");
        setStreamReasoning("");
      }
      setTurnStartedAt(0);
      if (!chatShouldQueue(turnsRef.current, id)) {
        runningIdRef.current = "";
        setRunningId("");
      }
    }
    if (runningIdRef.current === id) {
      turnMessagesRef.current = null;
      turnLiveRef.current = { streamText: "", streamReasoning: "", liveTools: [], activity: null };
    }
    rejectShells(id);
    rejectPlans(id);
    if (planForChat(id).state === "ExitPending") {
      rememberPlan(id, { ...planForChat(id), state: "Inactive", awaitingApproval: false });
      void api.grokPlanSet(ws, id, "Inactive", false).catch(() => undefined);
    }
    syncRunningFromTurns();
    if (visible()) {
      setSubagents([]);
      setExpandedAgents({});
    }
  }

  await continueWithPending(id, ws, latestMessages);
}

function stop(targetId = activeIdRef.current) {
  const visibleId = targetId || activeIdRef.current;
  const target = visibleId ? turnsRef.current.get(visibleId) : undefined;
  const parentId = visibleId ? subagentParentId(visibleId) : "";
  const parentTurn = parentId ? turnsRef.current.get(parentId) : undefined;
  (target ?? parentTurn ?? (visibleId === activeIdRef.current ? abortRef.current : null))?.abort();
  if (!visibleId) return;
  // The button follows this map. Clear it on the click. A late tool event must not put it back
  // while the request is still closing.
  stoppedChats.add(visibleId);
  stopForegroundCommandRuns(visibleId);
  if (parentId && !target && parentTurn) stopForegroundCommandRuns(parentId);
  clearRunning(visibleId);
  rejectShells(visibleId);
  if (visibleId === activeIdRef.current) {
    setRunningActivity(null);
    setTurnStartedAt(0);
    runningIdRef.current = "";
    setRunningId("");
  }
}

function parentModel(parentId: string): string {
  const stored = conversationsRef.current.find((item) => item.id === parentId)?.model?.trim() ?? "";
  return stored || modelRef.current;
}

function mirrorSubagent(agent: SubagentRecord) {
  const messages: ChatMessage[] = agent.messages.length
    ? agent.messages
    : agent.prompt.trim()
      ? [{ role: "user", content: agent.prompt }]
      : [];
  const liveTools: LiveToolRow[] = agent.tools.map((label) => ({ label, change: null, detail: "" }));
  const activity: ConversationActivity | null =
    agent.status === "running" ? { kind: "tool", label: agent.description.trim() || "Subagent" } : null;
  rememberLive(agent.id, {
    messages,
    streamText: agent.streamText,
    streamReasoning: agent.streamReasoning,
    liveTools,
    activity,
  });
  if (activeIdRef.current !== agent.id) return;
  setMessages(messages);
  setStreamText(agent.streamText);
  setStreamReasoning(agent.streamReasoning);
  setLiveTools(liveTools);
  setRunningActivity(activity);
  setRunningId(agent.id);
}

function queueSubagentSave(workspace: string, parentId: string, agent: SubagentRecord) {
  if (!agent.id || !workspace) return;
  rememberSubagentParent(agent.id, parentId);
  const now = nowIso();
  const existing = conversationsRef.current.find((row) => row.id === agent.id);
  const model = (existing?.model || parentModel(parentId) || "").trim();
  const summary = agent.summary.trim();
  const messages: ChatMessage[] = agent.messages.length
    ? agent.messages
    : agent.prompt.trim()
      ? [{ role: "user", content: agent.prompt }]
      : [];
  const series = replyModelsUsed(messages);
  const row: ConversationSummary = {
    id: agent.id,
    title: agent.description.trim() || "Subagent",
    created_at: existing?.created_at || now,
    updated_at: now,
    kind: "subagent",
    model: model || null,
    effort: existing?.effort ?? null,
    permission: existing?.permission ?? null,
    context_window: existing?.context_window ?? null,
    provider_account:
      existing?.provider_account ??
      (chatProviderAccount(conversationsRef.current.find((row) => row.id === parentId)?.provider_account) || null),
    sort_order: existing?.sort_order ?? nextTopSort(conversationsRef.current.map((item) => item.sort_order)),
    ...(summary ? { preview: summary.slice(0, 240) } : {}),
    ...(series.length ? { models_used: series } : {}),
  };
  const rows = existing
    ? conversationsRef.current.map((item) =>
        item.id === agent.id ? { ...item, ...row, sort_order: item.sort_order, created_at: item.created_at } : item,
      )
    : [row, ...conversationsRef.current];
  conversationsRef.current = rows;
  setConversations(rows);
  const prev = subagentSaves.get(agent.id) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => api.saveConversation(workspace, { ...row, messages }))
    .then(() => undefined)
    .catch(() => undefined);
  subagentSaves.set(agent.id, next);
}

function settleSubagentRuns(parentId: string) {
  for (const child of subagentChildIds(parentId)) clearRunning(child);
}

function noteSubagent(parentId: string, workspace: string, event: SubagentEvent, showInParent: boolean) {
  const dock = applySubagentToChat(subagentsByChatRef.current, parentId, event);
  // The parent shows only an agent's status and tools. Tokens reach the child's
  // own transcript through the live stream instead of rendering the whole app.
  const token = event.type === "delta" || event.type === "reasoning";
  if (showInParent && !token) {
    setSubagents(dock.agents);
    setExpandedAgents(dock.expanded);
  }
  const agent = event.type === "start" ? event.record : dock.agents.find((row) => row.id === event.id);
  if (!agent) return;
  mirrorSubagent(agent);
  if (event.type === "start") startRunningTurn(agent.id, Date.now());
  if (agent.status === "running") {
    const label = agent.tools[agent.tools.length - 1]?.trim() || agent.description.trim() || "Subagent";
    markRunning(agent.id, { activity: { kind: "tool", label } });
  }
  if (event.type === "done" || event.type === "error") clearRunning(agent.id);
  if (event.type === "start" || event.type === "update" || event.type === "done") {
    queueSubagentSave(workspace, parentId, agent);
  }
}

  return {
    confirmShell,
    answerShell,
    answerPlan,
    pickPlanMode,
    pickModel,
    pickProviderAccount,
    pickEffort,
    pickContextWindow,
    pickPermission,
    addPromptImages,
    addPromptImagePaths,
    pickRecording,
    pickPromptImages,
    beginPendingEdit,
    savePendingEdit,
    closePendingEdit,
    removePendingAt,
    send,
    runTurn,
    stop,
    drainFollowedQueue,
  };
}
