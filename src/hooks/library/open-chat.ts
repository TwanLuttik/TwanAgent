import { TRANSCRIPT_PAGE_MESSAGES, cachedTranscript, cachedTranscriptIsLoaded, openedTranscriptIsCurrent, transcriptTailIsComplete } from "../../lib/chat-window";
import { afterInput } from "../../lib/after-input";
import { beginTranscriptLoad, cancelDeferredTranscript, clearTranscriptPreview, confirmTranscript, deferTranscriptCommit, doubtTranscript, hasDeferredTranscript, setTranscriptPreview, transcriptCheck } from "../../lib/transcript-open";
import { activityFromToolCall, type ChatMessage } from "../../lib/core";
import { isSameProject, patchSidebarConversations } from "../../lib/all-projects";
import { parseChatUsage, putChatUsage } from "../../lib/context";
import { selectChatTab } from "../../lib/editor";
import { insertCompactionEvent } from "../../lib/compact";
import { newThreadOpen, setNewThreadOpen } from "../../lib/new-thread-open";
import { setCreateCaptainOpen } from "../../lib/create-captain";
import { isGlobalCaptainHome } from "../../lib/captain-profile";
import { captainRecord } from "../../lib/captain-store";
import { hostedCaptainTranscript, isHostedCaptain } from "../../lib/hosted-captain";
import { clearLiveStream, clearSecondaryLiveStream, getLiveStream, setLiveStream, setSecondaryLiveStream } from "../../lib/live-stream";
import { focusedSplitMessages, rememberSplitPane, splitGroupForChat, splitPaneCache } from "../../lib/split-pane";
import { rejoinLocalTurn } from "../useChatSession";
import { rememberTurnClock } from "../../lib/turn-clock";
import { NEW_THREAD_DRAFT, chatHasRunningTurn, clearUnseenFinished, rememberComposerChipChat, mergeHostedTranscript, patchRunningTurn, refreshTranscript, transcriptEndsWith, transcriptKeepingLiveTurn, type RunningTurn } from "../../lib/turn";
import { emptyGrokPlan, grokPlanFromPayload, planModeEngaged } from "../../lib/plan";
import { providerProfile } from "../../lib/provider";
import { saveConversation } from "../../lib/prefs";
import { isStreamed, isSynced, readPredatesSettle, serverTranscript } from "../../lib/hosted-stream";
import * as api from "../../lib/tauri";
import type { LibraryScope } from "./scope";

/** "dialog" floats the composer over the open chat instead of leaving it. */
export type NewChatKind = "chat" | "captain" | "dialog";

/** Rows compared to learn whether a cached transcript is still current. */
const TRANSCRIPT_CHECK_MESSAGES = 4;

export function bindOpenChat(scope: LibraryScope) {
  const {
    workspace,
    messages,
    runningId,
    runningTurns,
    setCompactionByChat,
    activeIdRef,
    runningIdRef,
    abortRef,
    turnsRef,
    turnMessagesRef,
    turnLiveRef,
    liveByChatRef,
    planByChatRef,
    onPlanChange,
    openGeneration,
    setConversations,
    setMessages,
    setActiveId,
    setRunningId,
    setRunningTurns,
    setEditor,
    closeOverlays,
    setUsageByChat,
    setStreamText,
    setStreamReasoning,
    setLiveTools,
    setRunningActivity,
    setTurnStartedAt,
    setOpeningId,
    setUnseenFinished,
    tabHomesRef,
    rememberTabHome,
    paintedChatsRef,
    openTabsRef,
    hostedChatsRef,
    shownMessages,
    shownId,
    shownList,
    openingChatRef,
    revealListedChatRef,
    blurBrowserRef,
    startNewChatRef,
  } = scope;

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

  /** Leave the open chat for the empty composer screen. Its tab stays open. */
  async function startNewChat(kind: NewChatKind = "chat", path = "") {
    blurBrowserRef.current?.();
    closeOverlays();
    if (kind === "captain") {
      setCreateCaptainOpen(true, path);
      return;
    }
    if (kind === "dialog") {
      if (!newThreadOpen()) {
        planByChatRef.current.delete(NEW_THREAD_DRAFT);
        onPlanChange?.();
      }
      setNewThreadOpen(true);
      return;
    }
    setNewThreadOpen(false);
    // The hidden folder of a global captain is no place to start a chat.
    const home = path || (isGlobalCaptainHome(workspace) ? scope.allProjectGroups[0]?.path || "" : "");
    const fromId = activeIdRef.current;
    if (fromId) {
      // Drop a load still in flight, and stop the chat we left from painting here.
      openGeneration.current += 1;
      cancelDeferredTranscript();
      clearTranscriptPreview(openingChatRef.current || fromId);
      openingChatRef.current = "";
      activeIdRef.current = "";
      rememberComposerChipChat("");
      setActiveId("");
      setOpeningId("");
      // A fresh list, or the column keeps holding the transcript of the chat we left.
      setMessages([]);
      clearLiveStream();
      clearSecondaryLiveStream();
      setTurnStartedAt(0);
      scope.hideSubagents();
      scope.retargetForegroundTurn("");
      planByChatRef.current.delete("");
      onPlanChange?.();
    }
    // A later reload must not bring back the conversation last saved for this project.
    if (workspace) scope.keepDraftProjectRef.current = true;
    if (home) scope.assignDraftProject(home);
    setEditor((prev) => (prev.focus === "chat" ? prev : selectChatTab(prev)));
    // The column may be coming back from a file tab or a split.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!activeIdRef.current) document.querySelector<HTMLTextAreaElement>("[data-composer-input]")?.focus();
      }),
    );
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
    scope.applyWorkspace(path);
    // Load against the project that was clicked. The hook still has the previous
    // project until this render lands, and fetching with that path misses the chat.
    // The switch used to bump the open generation, which made this load look stale
    // and return before it could clear Loading….
    await openChat(id, openTabsRef.current, path);
  }

  function liveTurnHasRows(id: string): boolean {
    return (liveByChatRef.current.get(id)?.messages.length ?? 0) > 0;
  }

  /**
   * Disk must not replace a prompt already painted.
   * An empty live entry does not block the disk list. The list on screen and the
   * one stored for this chat are merged in, so a finished turn still wins after
   * its live entry is gone.
   */
  function transcriptAfterDiskRead(id: string, disk: ChatMessage[], kind?: string | null): ChatMessage[] | null {
    const streaming = isStreamed(id) ? liveByChatRef.current.get(id)?.messages : undefined;
    if (streaming?.length) return streaming;
    if (hostedChatsRef.current && isSynced(id) && disk.length && !turnsRef.current.has(id) && !liveTurnHasRows(id)) {
      // The server's exact copy. An edit or truncation made elsewhere wins over the longer one here.
      return serverTranscript(shownMessages.current.get(id) ?? [], disk);
    }
    if (hostedChatsRef.current) {
      const live = liveByChatRef.current.get(id)?.messages ?? [];
      const stored = shownMessages.current.get(id) ?? [];
      if (isHostedCaptain(kind, Boolean(captainRecord(id)), live, stored, disk)) {
        const onScreen = shownId.current === id ? shownList.current : [];
        const held = hostedCaptainTranscript(hostedCaptainTranscript(stored, live), onScreen);
        return hostedCaptainTranscript(held, disk);
      }
    }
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
      const asked = Date.now();
      const full = await api.getHostedConversation(path, id);
      if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
      if (isStreamed(id) || readPredatesSettle(id, asked, full)) return;
      if (full.synced && !turnsRef.current.has(id) && !liveTurnHasRows(id)) {
        const rows = (full.messages as ChatMessage[]) ?? [];
        if (!rows.length) return;
        const held = shownMessages.current.get(id) ?? painted;
        const next = serverTranscript(held, rows);
        if (next === held) return;
        shownMessages.current.set(id, next);
        setMessages(next);
        setUsageByChat((prev) => putChatUsage(prev, id, full.context_usage));
        return;
      }
      scope.noteHostedTranscript(id, painted, full.created_at);
      const raw = (full.messages as ChatMessage[]) ?? [];
      if (isHostedCaptain(full.kind, Boolean(captainRecord(id)), painted, raw)) {
        const live = liveByChatRef.current.get(id);
        const held = hostedCaptainTranscript(hostedCaptainTranscript(painted, shownMessages.current.get(id) ?? []), live?.messages ?? []);
        const channel = hostedCaptainTranscript(held, raw);
        if (!channel.length || channel === held) return;
        if (live) liveByChatRef.current.set(id, { ...live, messages: channel });
        shownMessages.current.set(id, channel);
        setMessages(channel);
        return;
      }
      if (liveTurnHasRows(id)) return;
      const noticed =
        full.compaction?.summary && full.compaction.through > 0
          ? insertCompactionEvent(raw, full.compaction.through)
          : raw;
      const current = shownMessages.current.get(id) ?? painted;
      const merged = refreshTranscript(mergeHostedTranscript(painted, current), noticed);
      scope.noteHostedTranscript(id, merged.length ? merged : painted, full.created_at);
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
      const check = transcriptCheck(id, painted);
      if (check === "none") return;
      if (check === "tail") {
        // This list was complete. Only its end can have moved since.
        const tail = await api.getConversation(path, id, TRANSCRIPT_CHECK_MESSAGES);
        if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
        if (transcriptEndsWith(painted, (tail.messages as ChatMessage[]) ?? [])) {
          confirmTranscript(id, painted);
          return;
        }
      }
      const full = await api.getConversation(path, id);
      if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
      const disk = (full.messages as ChatMessage[]) ?? [];
      const merged = transcriptAfterDiskRead(id, refreshTranscript(painted, disk));
      if (!merged) return;
      confirmTranscript(id, merged);
      if (merged === painted) return;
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
        doubtTranscript(id);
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
    followLocalTurn(id, path);
    if (!isSameProject(path, workspace)) scope.applyWorkspace(path, id);
    // A child captain made moments ago may have no row yet, and would open as a plain chat.
    scope.ensureChildRow(id, path);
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
      scope.finishOpen(generation, id);
      return;
    }
    const openLive = liveByChatRef.current.get(id);
    const parked = !openLive?.messages.length ? splitPaneCache(id) : null;
    // An empty list is the follow socket opening, not the saved transcript.
    if (openLive?.messages.length) {
      const turn = runningTurns[id];
      scope.showOpenedChatSettings(id, scope.rowForOpenedChat(id, path));
      setActiveId(id);
      runningIdRef.current = id;
      setRunningId(id);
      setMessages(openLive.messages);
      setStreamText(openLive.streamText);
      setStreamReasoning(openLive.streamReasoning);
      setLiveTools(openLive.liveTools);
      setRunningActivity(openLive.activity);
      setTurnStartedAt(turn?.startedAt ?? 0);
      scope.showSubagents(id);
      abortRef.current = turnsRef.current.get(id) ?? null;
      scope.refreshOpenedChatSettings(id, path, generation);
      saveConversation(path, id);
      paintedChatsRef.current.add(id);
      scope.finishOpen(generation, id);
      if (isStreamed(id)) return;
      // Members keep posting on the server after a captain's turn ends.
      if (hostedChatsRef.current && isHostedCaptain(scope.rowForOpenedChat(id, path)?.kind, Boolean(captainRecord(id)), openLive.messages)) {
        void refreshHostedTranscript(path, id, openLive.messages, generation);
        void scope.watchHosted(path, id);
      }
      return;
    }
    if (runningId === id && turnMessagesRef.current) {
      scope.showOpenedChatSettings(id, scope.rowForOpenedChat(id, path));
      setActiveId(id);
      runningIdRef.current = id;
      setRunningId(id);
      setMessages(turnMessagesRef.current);
      setStreamText(turnLiveRef.current.streamText);
      setStreamReasoning(turnLiveRef.current.streamReasoning);
      setLiveTools(turnLiveRef.current.liveTools);
      setRunningActivity(turnLiveRef.current.activity);
      setTurnStartedAt(runningTurns[id]?.startedAt ?? 0);
      scope.showSubagents(id);
      scope.refreshOpenedChatSettings(id, path, generation);
      saveConversation(path, id);
      paintedChatsRef.current.add(id);
      scope.finishOpen(generation, id);
      return;
    }
    scope.retargetForegroundTurn(id);
    if (parked?.messages.length) {
      setMessages(parked.messages);
      setStreamText(parked.streamText);
      setStreamReasoning(parked.streamReasoning);
      setLiveTools(parked.liveTools);
      setRunningActivity(parked.activity);
    }
    if (chatHasRunningTurn(runningTurns, id)) scope.showSubagents(id);
    else scope.hideSubagents();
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
    scope.showOpenedChatSettings(id, scope.rowForOpenedChat(id, path));
    const cached = cachedTranscript(shownMessages.current, id, shownId.current, shownList.current);
    const painted = cached;
    const paintedLoaded = cachedTranscriptIsLoaded(painted);
    if (paintedLoaded) {
      setMessages(painted);
      shownMessages.current.set(id, painted);
      if (hostedChatsRef.current) scope.noteHostedTranscript(id, painted, scope.rowForOpenedChat(id, path)?.created_at);
      paintedChatsRef.current.add(id);
      // This chat was already on screen. Fetching it again on the click freezes the window.
      setActiveId(id);
      saveConversation(path, id);
      setOpeningId("");
      scope.finishOpen(generation, id);
      if (hostedChatsRef.current) {
        void refreshHostedTranscript(path, id, painted, generation);
        void scope.watchHosted(path, id);
        const openedRow = scope.rowForOpenedChat(id, path);
        void ensureChatPlan(path, id, openedRow?.model);
      } else {
        // The cache can be the tool rows from before the reply was saved.
        // Idle, so this read does not hold the database ahead of the next chat's tail.
        if (transcriptCheck(id, painted) !== "none") afterInput(() => {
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
    const asked = Date.now();
    const serverLookup = hostedChatsRef.current
      ? api.getHostedConversation(path, id)
          .catch(async (error: unknown) => {
            // An older server has no conversation for a captain nobody wrote to.
            const kept = captainRecord(id) ? await api.hostedConversationCached(path, id).catch(() => null) : null;
            if (kept) return kept;
            throw error;
          })
          .then(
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
      const known = scope.rowForOpenedChat(id, path) ?? scope.ensureChildRow(id, path);
      const raw = (full.messages as ChatMessage[]) ?? [];
      const noticed =
        full.compaction?.summary && full.compaction.through > 0
          ? insertCompactionEvent(raw, full.compaction.through)
          : raw;
      // Paint before the usage lookup. That second read is what keeps the row
      // spinning and the previous chat on screen after this one is already loaded.
      // A turn that started during the fetch has already painted its prompt.
      // Store and paint only the merge, or the raw disk copy replaces it.
      const settled = hostedChatsRef.current && readPredatesSettle(id, asked, full) ? shownMessages.current.get(id) : undefined;
      const shown = settled?.length ? settled : transcriptAfterDiskRead(id, noticed, full.kind || known?.kind);
      const serverCaptain = hostedChatsRef.current && isHostedCaptain(full.kind || known?.kind, Boolean(captainRecord(id)), raw);
      if (shown) shownMessages.current.set(id, shown);
      if (shown && !hostedChatsRef.current) confirmTranscript(id, shown);
      if (hostedChatsRef.current && shown) scope.noteHostedTranscript(id, shown, known?.created_at || full.created_at);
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
        const joined = isStreamed(id) ? liveByChatRef.current.get(id) : undefined;
        if (joined) {
          runningIdRef.current = id;
          setRunningId(id);
          abortRef.current = turnsRef.current.get(id) ?? null;
          setLiveStream({ streamText: joined.streamText, streamReasoning: joined.streamReasoning, liveTools: joined.liveTools, runningActivity: joined.activity });
          setTurnStartedAt(rememberTurnClock(id, 0));
        }
      } else if (stillOpen) {
        finishLoad?.(null);
      }
      scope.showOpenedChatSettings(id, known, full);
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
      if (!serverCaptain) void scope.withBackfilledTimes(path, id, raw).then((loaded) => {
        if (!openedTranscriptIsCurrent(generation, openGeneration.current, activeIdRef.current, id)) return;
        const timed =
          full.compaction?.summary && full.compaction.through > 0
            ? insertCompactionEvent(loaded, full.compaction.through)
            : loaded;
        if (loaded === raw) return;
        if (isStreamed(id) || readPredatesSettle(id, asked, full)) return;
        if (full.synced && shown && !turnsRef.current.has(id)) {
          const current = shownMessages.current.get(id);
          if (current !== shown) return;
          const stamped = serverTranscript(loaded, current);
          shownMessages.current.set(id, stamped);
          setMessages(stamped);
          return;
        }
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
          void scope.persist(next, id, path, parseChatUsage(full.context_usage) ?? undefined, full.compaction, {
            touch: false,
          });
        }
      });
      const opened = scope.rowForOpenedChat(id, path);
      void ensureChatPlan(path, id, opened?.model);
      if (hostedChatsRef.current) {
        void scope.watchHosted(path, id);
      }
    } finally {
      if (!keepPreview) {
        finishLoad?.(null);
        clearTranscriptPreview(id);
        cancelDeferredTranscript(id);
      }
      if (generation === openGeneration.current) {
        scope.finishOpen(generation, id);
        setOpeningId("");
      }
    }
  }

  /** Move focus inside a split without fetching the chat again. The other pane keeps what it was showing. */
  function focusVisibleSplitChat(id: string, fromId: string, shown: ChatMessage[], path = workspace) {
    scope.showOpenedChatSettings(id, scope.rowForOpenedChat(id, path));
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
    scope.retargetForegroundTurn(id);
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
      scope.showSubagents(id);
    } else {
      setTurnStartedAt(0);
      scope.hideSubagents();
    }
    saveConversation(workspace, id);
  }
  startNewChatRef.current = startNewChat;
  scope.openChat = openChat;
  return {
    startNewChat,
    openSidebarChat,
    openChat,
  };
}
