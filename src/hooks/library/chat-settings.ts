import { openedTranscriptIsCurrent } from "../../lib/chat-window";
import { conversationForOpen } from "../../lib/all-projects";
import { captainRecord } from "../../lib/captain-store";
import { chatHasRunningTurn, composerChipOwnsChat, composerRowForOpen, composerSettingsForChat, foregroundRunningId, rememberComposerChipChat, turnModelForOpenedChat } from "../../lib/turn";
import { parsePermissionMode } from "../../lib/permission";
import { loadContextWindow, loadEffort, loadModel, loadPermission } from "../../lib/prefs";
import * as api from "../../lib/tauri";
import type { LibraryScope } from "./scope";

export function bindChatSettings(scope: LibraryScope) {
  const {
    workspace,
    conversations,
    allProjectGroups,
    runningId,
    runningTurns,
    setCompactionByChat,
    model,
    effort,
    contextWindow,
    permission,
    models,
    defaultEffort,
    setModel,
    setEffort,
    setContextWindow,
    setPermission,
    modelRef,
    activeIdRef,
    runningIdRef,
    abortRef,
    turnsRef,
    conversationsRef,
    openGeneration,
    setRunningId,
    hostedChatsRef,
    openingChatRef,
  } = scope;

  function rowForOpenedChat(id: string, path = workspace) {
    const live = conversationsRef.current.length ? conversationsRef.current : conversations;
    const found = conversationForOpen(id, path, workspace, live, allProjectGroups);
    // A child row inserted while switching projects is only in the live list.
    return found ?? (captainRecord(id)?.child ? live.find((row) => row.id === id) : undefined);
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
  scope.rowForOpenedChat = rowForOpenedChat;
  scope.showChatSettings = showChatSettings;
  scope.showOpenedChatSettings = showOpenedChatSettings;
  scope.refreshOpenedChatSettings = refreshOpenedChatSettings;
  scope.retargetForegroundTurn = retargetForegroundTurn;
  scope.finishOpen = finishOpen;
}
