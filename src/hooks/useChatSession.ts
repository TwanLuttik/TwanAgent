import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { bindTurn, type TurnDeps } from "./useTurn";
import { resumeLocalTurn } from "../lib/agent";
import { noteCommandStream } from "../lib/command-run";
import { insertCompactionEvent } from "../lib/compact";
import { parseChatUsage, putChatUsage, type ChatUsage } from "../lib/context";
import type { ChatMessage, ConversationActivity, LiveToolRow } from "../lib/core";
import { botHomeSnapshot } from "../lib/bot-homes";
import { BOT_STATUS_PREFIX } from "../lib/bot-thread";
import { clearLiveStream, setLiveStream } from "../lib/live-stream";
import { forgetSidebarChat, isArchivedConversation, isLocalCloudDraft, isSameProject, preferredOpenConversation, unlistedSidebarChats } from "../lib/all-projects";
import { emptySubagentDock } from "../lib/subagent";
import { parsePermissionMode } from "../lib/permission";
import {
  loadContextWindow,
  loadConversation,
  loadEffort,
  loadModel,
  loadPermission,
  saveConversation,
} from "../lib/prefs";
import { rememberTurnClock } from "../lib/turn-clock";
import { clearUnseenFinished, composerSettingsForChat, hostedChatToOpen, liveTurnMessages, localTurnsToRejoin, patchRunningTurn, rememberComposerChipChat, type RunningTurn } from "../lib/turn";
import * as api from "../lib/tauri";

type Update<T> = Dispatch<SetStateAction<T>>;

type LiveChat = {
  messages: ChatMessage[];
  streamText: string;
  streamReasoning: string;
  liveTools: LiveToolRow[];
  activity: ConversationActivity | null;
};

type TurnLibrary = {
  persist: TurnDeps["persist"];
  shownMessages: TurnDeps["shownMessagesRef"];
  adoptWorktreeName?: TurnDeps["adoptWorktreeName"];
  watchHosted?: (ws: string, id: string) => void;
  /** Join every cloud chat so a relaunch can see a turn the server is still running. */
  armHostedRuns?: (ws: string, ids: readonly string[]) => void;
  /** The saved transcript arrived. Fold it against the open tail and keep the server's clock. */
  noteHostedTranscript?: (id: string, messages: ChatMessage[], createdAt?: string) => void;
};

type SessionInput = Omit<TurnDeps, "liveByChatRef" | "persist" | "shownMessagesRef" | "adoptWorktreeName"> & {
  hostedChats: boolean;
  setCompactionByChat: Update<Record<string, { summary: string; through: number }>>;
  setOpeningId?: Update<string>;
  workspaceRef: RefObject<string>;
  sidebarLoadedForRef: RefObject<string>;
  holdEmptyChatRef?: RefObject<boolean>;
  /** A composer project pick on a new chat. Skip opening the project's saved conversation. */
  keepDraftProjectRef?: RefObject<boolean>;
  paintedChatsRef?: RefObject<Set<string>>;
  libraryRef: RefObject<TurnLibrary | null>;
};

/**
 * Loads the open project's chats and the chat on screen. A turn that is still
 * streaming wins over the copy saved on disk. Owns the live-turn map and send/stop.
 */
export function useChatSession(input: SessionInput) {
  const {
  hostedChats,
  models,
  setConversations,
  setActiveId,
  setMessages,
  setUnseenFinished,
  setSubagents,
  setExpandedAgents,
  setUsageByChat,
  setCompactionByChat,
  setOpeningId,
  setRunningTurns,
  setBusy,
  setModel,
  setEffort,
  setContextWindow,
  setPermission,
  workspaceRef,
  conversationsRef,
  activeIdRef,
  modelRef,
  effortRef,
  contextWindowRef,
  permissionRef,
  runningWsRef,
  runningIdRef,
  turnsRef,
  sidebarLoadedForRef,
  turnMessagesRef,
  turnLiveRef,
  subagentsByChatRef,
  stickToBottomRef,
  holdEmptyChatRef,
  keepDraftProjectRef,
  libraryRef,
  paintedChatsRef,
  deletedIdsRef,
} = input;
  const liveByChatRef = useRef(new Map<string, LiveChat>());
  // The library ref is filled later in the same render. Turns read it when they send.
  const shownMessagesRef: TurnDeps["shownMessagesRef"] = {
    get current() {
      const shown = libraryRef.current?.shownMessages.current;
      if (!shown) throw new Error("chat library is not ready");
      return shown;
    },
    set current(value) {
      const shown = libraryRef.current?.shownMessages;
      if (!shown) throw new Error("chat library is not ready");
      shown.current = value;
    },
  };
  const turn = bindTurn({
    ...input,
    liveByChatRef,
    persist: (next, id, ws, usage, compaction, options) =>
      libraryRef.current?.persist(next, id, ws, usage, compaction, options) ?? Promise.resolve(),
    shownMessagesRef,
    adoptWorktreeName: (ws, branch) => {
      libraryRef.current?.adoptWorktreeName?.(ws, branch);
    },
  });
  const cachePaintedForRef = useRef("");
  const rejoinedRef = useRef(new Map<string, AbortController>());
  const markedRef = useRef(new Set<string>());
  const confirmShellRef = useRef(turn.confirmShell);
  confirmShellRef.current = turn.confirmShell;
  const screenMessagesRef = useRef(input.messages);
  screenMessagesRef.current = input.messages;

  useEffect(() => {
    let gone = false;
    const stops: (() => void)[] = [];
    const chatById = (id: string) => conversationsRef.current.find((row) => row.id === id);
    const shouldTakeShell = (id: string) => {
      const row = chatById(id);
      if (row?.parent_id?.trim()) return true;
      if (row) return false;
      return !turnsRef.current.has(id);
    };
    const sameTranscript = (left: ChatMessage[], right: ChatMessage[]) => {
      if (left.length !== right.length) return false;
      return left.every((row, index) => row.role === right[index]?.role && row.content === right[index]?.content);
    };
    const refreshBot = async (id: string) => {
      if (chatById(id)?.kind !== "bot" || turnsRef.current.has(id)) return;
      const ws = workspaceRef.current;
      if (!ws) return;
      try {
        const full = await api.getConversation(ws, id);
        if (gone || turnsRef.current.has(id)) return;
        const stored = (full.messages as ChatMessage[]) ?? [];
        const screen = activeIdRef.current === id ? screenMessagesRef.current : [];
        const shown = shownMessagesRef.current.get(id) ?? [];
        const base = shown.length >= screen.length ? shown : screen;
        const hasNewNote = stored.some(
          (row) =>
            String(row.content ?? "").trim().startsWith(BOT_STATUS_PREFIX) &&
            !base.some((kept) => kept.content === row.content),
        );
        if (!hasNewNote && stored.length <= base.length) return;
        shownMessagesRef.current.set(id, stored);
        const live = liveByChatRef.current.get(id);
        if (live) {
          liveByChatRef.current.set(id, { ...live, messages: stored, streamText: "", streamReasoning: "" });
        }
        if (activeIdRef.current === id && !sameTranscript(stored, screenMessagesRef.current)) {
          setMessages(stored);
          clearLiveStream();
        }
      } catch {
        // The next open reads the note from disk.
      }
    };
    void api.onChat((event) => {
      if (gone) return;
      const id = event.stream_id;
      if (!id || turnsRef.current.has(id)) return;
      if (event.kind === "shell_approval" && event.text) {
        const command = event.text;
        void confirmShellRef.current(command, id).then((ok) => {
          void api.hostedShellAnswer(id, ok);
        });
        return;
      }
      const home = botHomeSnapshot().bots.find((row) => row.id === id);
      if (!home) return;
      if (event.kind === "delta" && event.text && activeIdRef.current === id) {
        const text = event.text;
        setLiveStream((prev) => ({ streamText: `${prev.streamText}${text}` }));
        return;
      }
      if (event.kind === "done" || event.kind === "idle") {
        void api.getBot(id, home.home).then((record) => {
          if (gone || turnsRef.current.has(id)) return;
          const stored = (record.messages as ChatMessage[]) ?? [];
          if (activeIdRef.current === id && stored.length) {
            setMessages(stored);
            clearLiveStream();
          }
        }).catch(() => undefined);
      }
    }).then((stop) => {
      if (gone) stop();
      else stops.push(stop);
    });
    void api.onLocalTurn((event) => {
      if (gone) return;
      const id = event.stream_id;
      if (!id) return;
      if (event.kind === "shell" && event.text && shouldTakeShell(id)) {
        const command = event.text;
        void confirmShellRef.current(command, id).then((ok) => {
          void api.localTurnShell(id, command, ok);
        });
        return;
      }
      if (chatById(id)?.kind !== "bot" || turnsRef.current.has(id)) return;
      if (event.kind === "delta" && event.text && activeIdRef.current === id) {
        const text = event.text;
        setLiveStream((prev) => ({ streamText: `${prev.streamText}${text}` }));
        return;
      }
      if (event.kind === "saved" || event.kind === "idle") void refreshBot(id);
    }).then((stop) => {
      if (gone) stop();
      else stops.push(stop);
    });
    return () => {
      gone = true;
      for (const stop of stops) stop();
    };
    // shownMessagesRef is a fresh object each render. Its getters read libraryRef, which stays put.
  }, [activeIdRef, conversationsRef, liveByChatRef, setMessages, turnsRef, workspaceRef]);

  const reloadConversations = useCallback(
    async (ws: string, preferId?: string) => {
      if (!ws) {
        sidebarLoadedForRef.current = "";
        cachePaintedForRef.current = "";
        setConversations([]);
        setActiveId("");
        setMessages([]);
        return;
      }
      // Paint the last server copy before this call waits on SSH. The live list
      // below replaces it. A second pass for the same project leaves the rows alone.
      if (hostedChats && !isSameProject(cachePaintedForRef.current, ws) && conversationsRef.current.length === 0) {
        try {
          const cached = await api.hostedSidebarCached(ws);
          if (!isSameProject(ws, workspaceRef.current)) return;
          if (cached.conversations.length > 0) {
            cachePaintedForRef.current = ws;
            sidebarLoadedForRef.current = ws;
            setConversations(cached.conversations);
            const savedId = preferId || (holdEmptyChatRef?.current ? "" : loadConversation(ws));
            const row = cached.conversations.find((item) => item.id === savedId);
            const transcript = row ? await api.hostedConversationCached(ws, row.id).catch(() => null) : null;
            if (!isSameProject(ws, workspaceRef.current)) return;
            if (row && transcript && !activeIdRef.current) {
              if (!isSameProject(ws, workspaceRef.current)) return;
              if (!activeIdRef.current) {
                const body = (transcript.messages as ChatMessage[]) ?? [];
                const shown =
                  transcript.compaction?.summary && transcript.compaction.through > 0
                    ? insertCompactionEvent(body, transcript.compaction.through)
                    : body;
                setActiveId(row.id);
                setMessages(shown);
                if (transcript.compaction?.summary && transcript.compaction.through > 0) {
                  setCompactionByChat((prev) => ({ ...prev, [row.id]: transcript.compaction! }));
                }
              }
            }
          }
        } catch {
          /* a missing copy just waits for the server */
        }
        if (!isSameProject(ws, workspaceRef.current)) return;
      }
      const loaded = hostedChats
        ? await api.listHostedConversations(ws)
        : await api.listConversations(ws);
      // The hosted list is the cloud project. An empty "New chat" only exists in the
      // local mount, saved before the server created the real conversation.
      const rows = hostedChats ? loaded.filter((row) => !isLocalCloudDraft(row)) : loaded;
      if (!isSameProject(ws, workspaceRef.current)) return;
      // A new chat has not joined a project yet. Its sidebar stays on the project
      // it was opened from, even when the selector points the first prompt elsewhere.
      // A click on another project's chat saves that id first, so the hold must
      // not keep the empty screen once a conversation is waiting to open.
      if (
        holdEmptyChatRef?.current &&
        !preferId &&
        (keepDraftProjectRef?.current || !loadConversation(ws))
      ) {
        return;
      }
      if (conversationsRef.current.length === 0 && rows.length > 0) {
        setConversations(rows);
      }
      if (!isSameProject(ws, workspaceRef.current)) return;
      sidebarLoadedForRef.current = ws;
      // A model switch on an empty chat updates the in-memory row before disk.
      // Replacing the list with the stale row would send the previous model.
      const fresh = conversationsRef.current;
      const listed = new Set(rows.map((row) => row.id));
      // A cloud chat is created on the server by the prompt. Until that list
      // includes it, the row only exists here. Dropping it is what lets the
      // reload open the previous conversation over the one just sent.
      const pending = unlistedSidebarChats(fresh, listed, deletedIdsRef.current, hostedChats);
      for (const id of listed) forgetSidebarChat(id);
      setConversations(
        [
          ...pending,
          ...rows.map((row) => {
            const live = fresh.find((item) => item.id === row.id);
            const liveUsed = live?.models_used?.filter((model) => model.trim()) ?? [];
            const modelChanged = Boolean(live?.model && live.model !== row.model);
            if (!live || (!modelChanged && liveUsed.length === 0)) return row;
            return {
              ...row,
              ...(modelChanged
                ? {
                    model: live.model,
                    effort: live.effort ?? row.effort,
                    context_window: live.context_window ?? row.context_window,
                    permission: live.permission ?? row.permission,
                  }
                : {}),
              ...(liveUsed.length ? { models_used: liveUsed } : {}),
            };
          }),
        ],
      );
      const visible = rows.filter((row) => !isArchivedConversation(row));
      const saved = loadConversation(ws);
      const savedRow = rows.find((row) => row.id === saved);
      const preferred = preferredOpenConversation(visible, savedRow && !isArchivedConversation(savedRow) ? saved : "");
      const currentId = activeIdRef.current;
      // The first prompt of a cloud chat is on screen before the server list
      // includes it. Preferring the last saved chat would paint that older
      // conversation while this one is still waiting on SSH.
      let want = hostedChats
        ? hostedChatToOpen({
            currentId,
            currentInRows: Boolean(currentId) && rows.some((row) => row.id === currentId),
            preferredId: preferId || preferred?.id || "",
          })
        : preferId || preferred?.id || "";
      if (currentId && rows.some((row) => row.id === currentId)) want = currentId;
      if (!hostedChats) {
        void markLiveLocalTurns(
          rows.map((row) => row.id).filter((id) => id !== want),
          {
            known: markedRef.current,
            turns: rejoinedRef.current,
            liveTurns: turnsRef?.current,
            setRunningTurns,
            setBusy,
          },
        );
      } else {
        libraryRef.current?.armHostedRuns?.(
          ws,
          rows.filter((row) => !isArchivedConversation(row)).map((row) => row.id),
        );
      }
      // A chat already on screen stays there. Reloading its transcript on every
      // project switch is the hitch that blocks the window. A chat from another
      // open tab is not in this list, and must not be replaced either.
      const keepCurrent = Boolean(currentId) && (paintedChatsRef?.current.has(currentId) || !rows.some((row) => row.id === currentId));
      const openingHere = !keepCurrent && Boolean(want) && rows.some((row) => row.id === want);
      // Start this chat before the background downloads. The list call used to
      // queue every transcript first, so the window waited behind chats nobody opened.
      const fullPromise = openingHere
        ? hostedChats
          ? api.getHostedConversation(ws, want)
          : api.getConversation(ws, want)
        : null;
      const warmLater = () => {
        if (!hostedChats) return;
        const skip = new Set<string>();
        if (currentId) skip.add(currentId);
        if (openingHere) skip.add(want);
        api.warmHostedTranscripts(
          ws,
          rows.map((row) => row.id),
          skip,
        );
      };
      if (keepCurrent) {
        setOpeningId?.("");
        warmLater();
        return;
      }
      if (!want) {
        setActiveId("");
        setMessages([]);
        setOpeningId?.("");
        warmLater();
        return;
      }
      const found = rows.find((row) => row.id === want);
      if (!found) {
        // The chat on screen was just created. The server list does not have it
        // yet, so fetching the preferred older chat would replace this prompt.
        if (hostedChats && want === currentId) {
          setOpeningId?.("");
          warmLater();
          return;
        }
        setActiveId("");
        setMessages([]);
        setOpeningId?.("");
        warmLater();
        return;
      }
      const full = fullPromise ? await fullPromise : null;
      warmLater();
      if (!full) return;
      if (!isSameProject(ws, workspaceRef.current)) return;
      stickToBottomRef.current = true;
      setActiveId(found.id);
      setUnseenFinished((prev) => clearUnseenFinished(prev, found.id));
      const transcript = (full.messages as ChatMessage[]) ?? [];
      const withNotice =
        full.compaction?.summary && full.compaction.through > 0
          ? insertCompactionEvent(transcript, full.compaction.through)
          : transcript;
      if (hostedChats) {
        libraryRef.current?.noteHostedTranscript?.(found.id, withNotice, found.created_at || full.created_at);
      }
      const live = liveTurnMessages({
        workspace: ws,
        conversationId: found.id,
        runningWorkspace: runningWsRef.current,
        runningId: runningIdRef.current,
        live: turnMessagesRef.current,
        liveByChat: liveByChatRef.current,
      });
      setMessages(live ?? withNotice);
      setOpeningId?.("");
      if (!live && withNotice !== transcript) {
        void libraryRef.current?.persist(
          withNotice,
          found.id,
          ws,
          parseChatUsage(full.context_usage) ?? undefined,
          full.compaction,
        );
      }
      const cachedLive = liveByChatRef.current.get(found.id);
      if (live || cachedLive?.streamText || cachedLive?.streamReasoning || cachedLive?.activity) {
        setLiveStream({
          streamText: cachedLive?.streamText ?? turnLiveRef.current.streamText,
          streamReasoning: cachedLive?.streamReasoning ?? turnLiveRef.current.streamReasoning,
          liveTools: cachedLive?.liveTools ?? turnLiveRef.current.liveTools,
          runningActivity: cachedLive?.activity ?? turnLiveRef.current.activity,
        });
      } else {
        clearLiveStream();
      }
      const dock = subagentsByChatRef.current.get(found.id) ?? emptySubagentDock();
      setSubagents(dock.agents);
      setExpandedAgents(dock.expanded);
      setUsageByChat((prev) => putChatUsage(prev, found.id, full.context_usage));
      if (full.compaction?.summary && full.compaction.through > 0) {
        setCompactionByChat((prev) => ({ ...prev, [found.id]: full.compaction! }));
      }
      saveConversation(ws, found.id);
      if (hostedChats) libraryRef.current?.watchHosted?.(ws, found.id);
      else {
        void rejoinLocalTurn({
          workspace: ws,
          chatId: found.id,
          turns: rejoinedRef.current,
          liveTurns: turnsRef?.current,
          onRunning: (running, startedAt) => {
            setRunningTurns?.((prev) =>
              running
                ? patchRunningTurn(prev, found.id, {
                    startedAt: rememberTurnClock(
                      found.id,
                      prev[found.id]?.startedAt || startedAt || Date.now(),
                    ),
                  })
                : clearRejoinedTurn(prev, found.id),
            );
            if (running) setBusy?.(true);
          },
          onMessages: (next) => {
            if (activeIdRef.current === found.id) setMessages(next);
          },
          onCompaction: (compaction) => {
            setCompactionByChat((prev) =>
              prev[found.id]?.summary === compaction.summary && prev[found.id]?.through === compaction.through
                ? prev
                : { ...prev, [found.id]: compaction },
            );
          },
          onUsage: (usage) => {
            setUsageByChat((prev) => ({ ...prev, [found.id]: usage }));
          },
          onStream: (text) => {
            if (activeIdRef.current !== found.id) return;
            setLiveStream((prev) => ({ streamText: `${prev.streamText}${text}` }));
          },
          onReasoning: (text) => {
            if (activeIdRef.current !== found.id) return;
            setLiveStream((prev) => ({ streamReasoning: `${prev.streamReasoning}${text}` }));
          },
        }).catch(() => undefined);
      }
      // Only retarget the composer when this reload actually opened a different chat.
      // Depending on `model` re-runs this after a chip change, and the row still has
      // the model copied at creation until the settings save lands.
      if (found.id === activeIdRef.current && modelRef.current) return;
      const next = composerSettingsForChat(
        {
          model: full.model ?? found.model,
          effort: full.effort ?? found.effort,
          contextWindow: full.context_window ?? found.context_window,
          permission: full.permission ?? found.permission,
        },
        models,
        {
          model: modelRef.current || loadModel(),
          effort: effortRef.current || loadEffort(),
          contextWindow: contextWindowRef.current || loadContextWindow(),
          permission: permissionRef.current || loadPermission(),
        },
      );
      if (next.model) {
        modelRef.current = next.model;
        setModel(next.model);
        rememberComposerChipChat(found.id);
      }
      if (next.effort) {
        effortRef.current = next.effort;
        setEffort(next.effort);
      }
      if (next.contextWindow) {
        contextWindowRef.current = next.contextWindow;
        setContextWindow(next.contextWindow);
      }
      setPermission(parsePermissionMode(next.permission));
    },
    [
      hostedChats,
      models,
      setConversations,
      setActiveId,
      setMessages,
      setUnseenFinished,
      setSubagents,
      setExpandedAgents,
      setUsageByChat,
      setCompactionByChat,
      setOpeningId,
      setRunningTurns,
      setBusy,
      setModel,
      setEffort,
      setContextWindow,
      setPermission,
      workspaceRef,
      conversationsRef,
      activeIdRef,
      modelRef,
      effortRef,
      contextWindowRef,
      permissionRef,
      runningWsRef,
      runningIdRef,
      turnsRef,
      sidebarLoadedForRef,
      turnMessagesRef,
      turnLiveRef,
      liveByChatRef,
      subagentsByChatRef,
      stickToBottomRef,
      holdEmptyChatRef,
      keepDraftProjectRef,
      libraryRef,
      paintedChatsRef,
    ],
  );

  return { reloadConversations, liveByChatRef, ...turn };
}

/**
 * The process keeps every local turn after a reload. The page's running map starts empty,
 * so a chat can still receive tokens while the sidebar says it is idle.
 * Each one is joined, so Stop and the idle event clear the same mark.
 */
export async function markLiveLocalTurns(
  chatIds: readonly string[],
  input: {
    known: Set<string>;
    turns: Map<string, AbortController>;
    liveTurns?: Map<string, AbortController>;
    setRunningTurns?: Update<Record<string, RunningTurn>>;
    setBusy?: Update<boolean>;
  },
): Promise<void> {
  if (!input.setRunningTurns || chatIds.length === 0) return;
  const live = await api.localTurns();
  const found = localTurnsToRejoin(chatIds, live, input.known, input.turns);
  if (found.length === 0) return;
  for (const id of found) input.known.add(id);
  await Promise.all(
    found.map((id) => {
      const row = live.find((item) => item.conversation_id === id);
      return rejoinLocalTurn({
        workspace: row?.workspace ?? "",
        chatId: id,
        turns: input.turns,
        liveTurns: input.liveTurns,
        onRunning: (running, startedAt) => {
          input.setRunningTurns?.((prev) =>
            running
              ? patchRunningTurn(prev, id, {
                  startedAt: rememberTurnClock(id, prev[id]?.startedAt || startedAt || Date.now()),
                })
              : clearRejoinedTurn(prev, id),
          );
          if (running) input.setBusy?.(true);
          if (!running) input.known.delete(id);
        },
        onMessages: () => undefined,
        onStream: () => undefined,
        onReasoning: () => undefined,
      });
    }),
  );
}

/** Paint a turn the app process is still running after this window was reloaded. */
export async function rejoinLocalTurn(input: {
  workspace: string;
  chatId: string;
  turns: Map<string, AbortController>;
  /** The map Stop reads. A reload has no controller from the turn that started. */
  liveTurns?: Map<string, AbortController>;
  onRunning?: (running: boolean, startedAt?: number) => void;
  onMessages: (messages: ChatMessage[]) => void;
  onStream: (text: string) => void;
  onReasoning: (text: string) => void;
  onCompaction?: (compaction: { summary: string; through: number }) => void;
  onUsage?: (usage: ChatUsage) => void;
}): Promise<void> {
  if (!input.workspace || !input.chatId || input.turns.has(input.chatId)) return;
  const running = await api.localTurns();
  const row = running.find((item) => item.conversation_id === input.chatId);
  if (!row) return;
  const ac = new AbortController();
  input.turns.set(input.chatId, ac);
  input.liveTurns?.set(input.chatId, ac);
  input.onRunning?.(true, row.started_at);
  try {
    const done = await resumeLocalTurn({
      workspace: input.workspace,
      conversationId: input.chatId,
      messages: [],
      signal: ac.signal,
      resume: true,
      onEvent: (event) => {
        if (event.compaction?.summary && event.compaction.through > 0) input.onCompaction?.(event.compaction);
        if (event.usage) input.onUsage?.(event.usage);
        if (event.kind === "command-start" || event.kind === "command" || event.kind === "command-exit") {
          noteCommandStream(input.chatId, event);
        }
        if (event.kind === "saved" && event.messages?.length) input.onMessages(event.messages);
        else if (event.kind === "delta" && event.text) input.onStream(event.text);
        else if (event.kind === "reasoning" && event.text) input.onReasoning(event.text);
      },
    });
    if (done.length) input.onMessages(done);
  } finally {
    input.onRunning?.(false);
    if (input.turns.get(input.chatId) === ac) input.turns.delete(input.chatId);
    if (input.liveTurns?.get(input.chatId) === ac) input.liveTurns.delete(input.chatId);
  }
}

function clearRejoinedTurn(running: Record<string, RunningTurn>, id: string): Record<string, RunningTurn> {
  if (!(id in running)) return running;
  const next = { ...running };
  delete next[id];
  return next;
}

/** Keep the latest value in a ref without an effect. A turn reads this, not the render that started it. */
export function useLiveRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
