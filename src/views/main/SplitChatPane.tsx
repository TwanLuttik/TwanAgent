import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { insertCompactionEvent } from "../../lib/compact";
import type { ChatMessage } from "../../lib/core";
import { getSecondaryLiveStream, subscribeLiveStream, subscribeSecondaryLiveStream, useSecondaryLiveStream, useSecondaryLiveStreamEmpty } from "../../lib/live-stream";
import { DropImagesHint, PendingUserMessage } from "../../components/ChatTranscript";
import { SubagentCrumb, useSubagentParentId } from "../../components/SubagentCrumb";
import { rememberSubagentParent } from "../../lib/subagent-parent";
import { subagentRunInfo } from "../../lib/subagent";
import { applyComposerPadResize, chatScrollFor, chatScrollNearBottom, consumeOwnScroll, countOwnScroll, followChatEnd, isNearBottom, nextOpeningStability, rememberChatScroll, restoreOpeningScroll, scrollChatToEnd, stickAfterUserScroll } from "../../lib/chat-scroll";
import { holdTranscript } from "../../lib/chat-window";
import { screenHasTranscript } from "../../lib/transcript-open";
import { chatHasRunningTurn, mergeHostedTranscript, pendingForChat, runningTurnStartedAt, type PendingMessage } from "../../lib/turn";
import { rememberSplitPane, splitGroupForChat, splitPaneCache, subscribeSplitPanes } from "../../lib/split-pane";
import { useMain } from "./context";
import { SessionComposer } from "./SessionComposer";
import { channelItems, channelShell, focusCaptainMember } from "../../lib/captain";
import { CaptainChannel } from "../../components/CaptainChannel";
import { CaptainLive } from "./CaptainConversation";
import { PinnedPromptHost } from "../../components/PinnedPrompt";
import { catalogModelName, ComposerDockChrome, LiveTranscript } from "./ChatColumn";
import type { SubagentRecord } from "../../lib/subagent";

const NO_SUBAGENTS: SubagentRecord[] = [];
const NO_SUBAGENT_RUNS: ReturnType<typeof subagentRunInfo> = {};

export function SplitRow({ ids }: { ids: string[] }) {
  const { activeId, tabItems } = useMain();
  const group = splitGroupForChat(tabItems, ids[0] ?? "");
  const share = group?.leftShare ?? 0.5;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0" style={{ width: `${share * 100}%` }} data-drop-chat={ids[0] || undefined}>
        <StableChatPane chatId={ids[0] ?? ""} active={ids[0] === activeId} />
      </div>
      {group ? <SplitDivider groupId={group.id} share={share} /> : null}
      <div className="flex min-h-0 min-w-0 flex-1" data-drop-chat={ids[1] || undefined}>
        <StableChatPane chatId={ids[1] ?? ""} active={ids[1] === activeId} />
      </div>
    </div>
  );
}

function SplitDivider({ groupId, share }: { groupId: string; share: number }) {
  const { setSplitShare } = useMain();
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={Math.round(share * 100)}
      aria-label="Resize panes"
      title="Drag to resize"
      onPointerDown={(event) => {
        event.preventDefault();
        const handle = event.currentTarget;
        const row = handle.parentElement;
        if (!row) return;
        handle.setPointerCapture(event.pointerId);
        const bounds = row.getBoundingClientRect();
        const move = (ev: PointerEvent) => {
          const width = bounds.width || 1;
          setSplitShare(groupId, (ev.clientX - bounds.left) / width);
        };
        const up = (ev: PointerEvent) => {
          handle.releasePointerCapture(ev.pointerId);
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      }}
      className="group relative z-20 w-1.5 shrink-0 cursor-col-resize"
    >
      <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-line/70 group-hover:bg-accent/50" />
    </div>
  );
}

/** One side of a split. It stays mounted when focus moves so its scroll does too. */
function StableChatPane({ chatId, active }: { chatId: string; active: boolean }) {
  if (!chatId) return null;
  return <SplitChatPane chatId={chatId} active={active} />;
}

/** The conversation sitting beside the focused one. It keeps its own scroller and input. */
function SplitChatPane({ chatId, active = false }: { chatId: string; active?: boolean }) {
  const {
    activeId,
    beginPendingEdit,
    closePendingEdit,
    conversations,
    openChat,
    answerShell,
    shellWaits,
    subagents,
    editingPending,
    fileDrag,
    focusSplitPane,
    mentionFiles,
    messages: liveMessages,
    model,
    models,
    pendingByChat,
    removePendingAt,
    runningTurns,
    savePendingEdit,
    send,
    tabItems,
    workspace,
  } = useMain();
  const scroller = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const followingRef = useRef(false);
  const followFrame = useRef(0);
  const lastScrollTop = useRef(0);
  const ownScroll = useRef(0);
  const openingFollow = useRef(false);
  const openedHeight = useRef(-1);
  const openStable = useRef(0);
  const relayout = useRef(false);
  const pendingRestore = useRef<number | null>(null);
  /** True while a prepend is writing scrollTop. That event is not the user leaving the bottom. */
  const scrollAdjustRef = useRef(false);
  /** False until this pane's transcript is showing. A short first paint must not decide. */
  const settledRef = useRef(false);
  const restoredFor = useRef("");
  const [storedMessages, setStoredMessages] = useState<ChatMessage[]>(() => splitPaneCache(chatId)?.messages ?? []);
  const messages = active ? liveMessages : storedMessages;
  const sendRef = useRef(send);
  sendRef.current = send;
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;
  const onOpenConversation = useCallback((id: string) => {
    if (chatId && chatId !== id) rememberSubagentParent(id, chatId);
    void openChatRef.current(id);
  }, [chatId]);
  const onChooseOption = useCallback((letter: string) => {
    if (chatId) void sendRef.current(chatId, letter);
  }, [chatId]);
  const onLoadOlder = useCallback(() => {
    const el = scroller.current;
    if (!el) return null;
    stickRef.current = false;
    scrollAdjustRef.current = true;
    // The prepend's resize pin runs in this frame. Follow again only after that paint.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        scrollAdjustRef.current = false;
        const node = scroller.current;
        if (!node) return;
        const near = isNearBottom(node);
        stickRef.current = near;
        rememberChatScroll(chatId, node.scrollTop, near);
      });
    });
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
  }, [chatId]);
  // Only a pane that has nothing to show yet is loading. Flipping focus must not
  // replace a transcript that is already on screen with Loading….
  const [loading, setLoading] = useState(
    () => (splitPaneCache(chatId)?.messages.length ?? 0) === 0,
  );
  const subagentRuns = useMemo(
    () => (chatId === activeId ? subagentRunInfo(subagents, runningTurns) : NO_SUBAGENT_RUNS),
    [chatId, activeId, subagents, runningTurns],
  );
  const subagentParent = useSubagentParentId(chatId);
  const subagentTitle = conversations.find((row: { id: string; title?: string }) => row.id === chatId)?.title?.trim() || "Subagent";
  const parentTitle = conversations.find((row: { id: string; title?: string }) => row.id === subagentParent)?.title?.trim() || "Chat";
  useEffect(() => {
    if (messages.length) rememberSplitPane(chatId, { messages });
  }, [chatId, messages]);
  useEffect(() => {
    return subscribeSplitPanes(() => {
      if (active) return;
      const cached = splitPaneCache(chatId)?.messages;
      if (cached) setStoredMessages(cached);
    });
  }, [active, chatId]);
  // The loading shell clamps scrollTop. That is not this chat's position, and it must not pin.
  // Rows, a finished load (including a real empty chat), or the committed transcript count.
  const transcriptShowing = messages.length > 0 || !loading || (active && screenHasTranscript(chatId));
  useLayoutEffect(() => {
    if (restoredFor.current !== chatId) {
      restoredFor.current = chatId;
      settledRef.current = false;
    }
    if (settledRef.current) return;
    const el = scroller.current;
    if (!el) return;
    if (!transcriptShowing) {
      stickRef.current = false;
      return;
    }
    const saved = chatScrollFor(chatId);
    const atEnd = saved == null || chatScrollNearBottom(chatId);
    const plan = restoreOpeningScroll(el, saved, atEnd);
    followingRef.current = true;
    const before = el.scrollTop;
    if (before !== plan.scrollTop) el.scrollTop = plan.scrollTop;
    ownScroll.current = countOwnScroll(ownScroll.current, el.scrollTop !== before);
    lastScrollTop.current = el.scrollTop;
    stickRef.current = plan.follow;
    openingFollow.current = plan.follow;
    openedHeight.current = -1;
    openStable.current = 0;
    pendingRestore.current = plan.pending;
    settledRef.current = true;
    if (!plan.follow) {
      requestAnimationFrame(() => {
        followingRef.current = false;
      });
    }
  }, [chatId, messages, transcriptShowing]);
  const stream = useSecondaryLiveStream();
  const streamEmpty = useSecondaryLiveStreamEmpty();
  const activeRunning = chatHasRunningTurn(runningTurns, chatId);
  const queued = pendingForChat(pendingByChat, chatId);
  const centered = !loading && messages.length === 0 && !activeRunning && queued.length === 0 && streamEmpty;
  const paneModel = active
    ? model
    : conversations.find((row: { id: string; model?: string | null }) => row.id === chatId)?.model?.trim() || model;
  const heldModelRef = useRef({ id: chatId, messages, model: paneModel });
  const heldModel = holdTranscript(heldModelRef.current, messages, chatId, paneModel);
  heldModelRef.current = heldModel;
  const [pad, setPad] = useState(96);

  useEffect(() => {
    if (active) return;
    let gone = false;
    const cached = splitPaneCache(chatId);
    if (cached?.messages.length) {
      setStoredMessages(cached.messages);
      rememberSplitPane(chatId, { messages: cached.messages });
    }
    const load = () => {
      void import("../../lib/tauri").then((api) =>
        api
          .getConversation(workspace, chatId)
          .then((full) => {
            if (gone) return;
            const body = (full.messages as ChatMessage[]) ?? [];
            const shown =
              full.compaction?.summary && full.compaction.through > 0
                ? insertCompactionEvent(body, full.compaction.through)
                : body;
            // The disk read can finish after the reply was painted from memory.
            // Replacing with the older tool rows is what hid the answer.
            const merged = mergeHostedTranscript(splitPaneCache(chatId)?.messages ?? [], shown);
            setStoredMessages(merged);
            // Focusing this pane reads the cache. Without this write the click
            // paints an empty new chat over the transcript that is on screen.
            rememberSplitPane(chatId, { messages: merged });
          })
          .catch(() => {
            if (!gone) setStoredMessages([]);
          })
          .finally(() => {
            if (!gone) setLoading(false);
          }),
      );
    };
    load();
    // A turn on this side keeps its messages in memory. Read them when the tail moves.
    const stop = subscribeSecondaryLiveStream(() => {
      const cached = splitPaneCache(chatId);
      if (cached) setStoredMessages(cached.messages);
      if (getSecondaryLiveStream().streamText || getSecondaryLiveStream().streamReasoning) setLoading(false);
    });
    return () => {
      gone = true;
      stop();
    };
  }, [workspace, chatId, active]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (pendingRestore.current != null && settledRef.current) {
      const plan = restoreOpeningScroll(el, pendingRestore.current, false);
      if (plan.pending == null) {
        followingRef.current = true;
        const before = el.scrollTop;
        if (before !== plan.scrollTop) el.scrollTop = plan.scrollTop;
        ownScroll.current = countOwnScroll(ownScroll.current, el.scrollTop !== before);
        lastScrollTop.current = el.scrollTop;
        pendingRestore.current = null;
        stickRef.current = false;
        requestAnimationFrame(() => {
          followingRef.current = false;
        });
      }
    }
    const tick = () => {
      followFrame.current = 0;
      follow();
    };
    const follow = () => {
      if (scrollAdjustRef.current || !settledRef.current || !stickRef.current) return;
      const node = scroller.current;
      if (!node) return;
      followingRef.current = true;
      const before = node.scrollTop;
      const opening = openingFollow.current;
      if (opening) scrollChatToEnd(node, true);
      const more = opening ? false : followChatEnd(node, true);
      ownScroll.current = countOwnScroll(ownScroll.current, node.scrollTop !== before);
      if (!more) {
        if (openingFollow.current) {
          const step = nextOpeningStability(openedHeight.current, node.scrollHeight, openStable.current);
          openedHeight.current = step.height;
          openStable.current = step.stable;
          if (!step.settled) {
            if (!followFrame.current) followFrame.current = requestAnimationFrame(tick);
            return;
          }
        }
        openingFollow.current = false;
        rememberChatScroll(chatId, node.scrollTop, isNearBottom(node));
        requestAnimationFrame(() => {
          if (openingFollow.current || followFrame.current) return;
          followingRef.current = false;
        });
        return;
      }
      if (followFrame.current) return;
      followFrame.current = requestAnimationFrame(tick);
    };
    const followAfterLayout = () => {
      if (!stickRef.current) return;
      if (followFrame.current) {
        relayout.current = true;
        return;
      }
      followFrame.current = requestAnimationFrame(() => {
        followFrame.current = 0;
        follow();
        if (!relayout.current) return;
        relayout.current = false;
        followAfterLayout();
      });
    };
    follow();
    // The focused pane reads the primary stream. The other pane reads the secondary one.
    const stopStream = active ? subscribeLiveStream(follow) : subscribeSecondaryLiveStream(follow);
    const content = el.firstElementChild;
    const ro = content && typeof ResizeObserver !== "undefined" ? new ResizeObserver(followAfterLayout) : null;
    if (content) ro?.observe(content);
    return () => {
      followingRef.current = false;
      if (followFrame.current) cancelAnimationFrame(followFrame.current);
      followFrame.current = 0;
      relayout.current = false;
      stopStream();
      ro?.disconnect();
    };
  }, [active, chatId, messages, pad]);

  useLayoutEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const apply = (fromResize: boolean) => {
      const next = Math.max(96, Math.round(el.getBoundingClientRect().height) + 24);
      if (fromResize) {
        const scrollerEl = scroller.current;
        const top = applyComposerPadResize(scrollerEl, next, stickRef.current && settledRef.current);
        if (scrollerEl && top != null && scrollerEl.scrollTop !== top) {
          followingRef.current = true;
          const before = scrollerEl.scrollTop;
          scrollerEl.scrollTop = top;
          ownScroll.current = countOwnScroll(ownScroll.current, scrollerEl.scrollTop !== before);
          requestAnimationFrame(() => {
            followingRef.current = false;
          });
        }
      }
      setPad(next);
    };
    apply(false);
    const ro = new ResizeObserver(() => apply(true));
    ro.observe(el);
    return () => ro.disconnect();
  }, [centered]);

  const group = splitGroupForChat(tabItems, chatId);
  const pane = group && group.chatIds[1] === chatId ? 1 : 0;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      {fileDrag === chatId ? <DropImagesHint /> : null}
      {subagentParent ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-30">
          <div className="mx-auto w-full min-w-0 max-w-[720px] px-4 pt-3">
            <SubagentCrumb
              parentTitle={parentTitle}
              title={subagentTitle}
              onOpenParent={() => void openChat(subagentParent)}
            />
          </div>
        </div>
      ) : null}
      <div
        ref={scroller}
        className={`chat-scroll chat-fade no-scrollbar absolute inset-0 overflow-auto [overflow-anchor:none] ${subagentParent ? "chat-fade-top" : ""}`}
        data-chat-fade={centered ? undefined : ""}
        style={{ "--chat-pad": `${pad}px` } as CSSProperties}
        onScroll={() => {
          const el = scroller.current;
          if (!el || scrollAdjustRef.current) return;
          const top = el.scrollTop;
          // The loading shell and the restore itself move scrollTop. That is not the user.
          if (!transcriptShowing || !settledRef.current) {
            lastScrollTop.current = top;
            return;
          }
          const caused = consumeOwnScroll(ownScroll.current);
          ownScroll.current = caused.pending;
          if (caused.own) {
            lastScrollTop.current = top;
            if (!stickRef.current) rememberChatScroll(chatId, top, isNearBottom(el));
            return;
          }
          if (stickRef.current) {
            const max = Math.max(0, el.scrollHeight - el.clientHeight);
            if (top < max - 1) {
              const before = el.scrollTop;
              el.scrollTop = max;
              ownScroll.current = countOwnScroll(ownScroll.current, el.scrollTop !== before);
            }
            lastScrollTop.current = el.scrollTop;
            rememberChatScroll(chatId, el.scrollTop, true);
            return;
          }
          const near = isNearBottom(el);
          const stick = stickAfterUserScroll(lastScrollTop.current, top, near, stickRef.current);
          lastScrollTop.current = top;
          if (!stick) {
            stickRef.current = false;
            followingRef.current = false;
            openingFollow.current = false;
            if (followFrame.current) cancelAnimationFrame(followFrame.current);
            followFrame.current = 0;
          } else {
            stickRef.current = true;
          }
          rememberChatScroll(chatId, top, stick);
        }}
        onWheel={(event) => {
          if (event.deltaY >= 0) return;
          openingFollow.current = false;
          stickRef.current = false;
          followingRef.current = false;
          if (followFrame.current) cancelAnimationFrame(followFrame.current);
          followFrame.current = 0;
        }}
        onMouseDown={() => {
          if (group) focusSplitPane(group.id, pane as 0 | 1);
        }}
      >
        <div className={`relative mx-auto w-full min-w-0 max-w-[720px] px-4 ${subagentParent ? "pt-14" : "pt-5"}`}>
          {conversations.find((row: { id: string; kind?: string | null }) => row.id === chatId)?.kind === "captain" ? (
            active ? (
              <CaptainLive
                chatId={chatId}
                messages={messages}
                shell={channelShell(
                  channelItems(messages),
                  shellWaits,
                  conversations
                    .filter((row: { id: string; parent_id?: string | null }) => row.parent_id === chatId)
                    .map((row: { id: string }) => row.id),
                )}
                onOpenTeammate={(id) => focusCaptainMember(chatId, id)}
                onAnswer={(text) => {
                  void send(chatId, text);
                }}
                onShell={(approved, id) => answerShell(approved, id || chatId)}
                activeRunning={activeRunning}
                activity={runningTurns[chatId]?.activity}
                startedAt={runningTurnStartedAt(runningTurns, chatId)}
              />
            ) : (
              <CaptainChannel
                chatId={chatId}
                messages={messages}
                streamText={stream.streamText}
                shell={channelShell(
                  channelItems(messages),
                  shellWaits,
                  conversations
                    .filter((row: { id: string; parent_id?: string | null }) => row.parent_id === chatId)
                    .map((row: { id: string }) => row.id),
                )}
                onOpenTeammate={(id) => focusCaptainMember(chatId, id)}
                onAnswer={(text) => {
                  void send(chatId, text);
                }}
                onShell={(approved, id) => answerShell(approved, id || chatId)}
              />
            )
          ) : (
          <LiveTranscript
            key={chatId}
            messages={messages}
            model={heldModel.model || paneModel}
            modelName={catalogModelName(models, heldModel.model || paneModel)}
            models={models}
            liveModel={runningTurns[chatId]?.model || ""}
            centeredWithoutStream={centered}
            activeRunning={activeRunning}
            transcriptPending={!active && loading && messages.length === 0}
            conversationId={chatId}
            mentionFiles={mentionFiles}
            subagents={chatId === activeId ? subagents : NO_SUBAGENTS}
            subagentRuns={subagentRuns}
            onOpenConversation={onOpenConversation}
            onLoadOlder={onLoadOlder}
            scrollerRef={scroller}
            pendingShell={false}
            pendingPlan={false}
            activity={runningTurns[chatId]?.activity}
            startedAt={runningTurnStartedAt(runningTurns, chatId)}
            streamText={active ? undefined : stream.streamText}
            streamReasoning={active ? undefined : stream.streamReasoning}
            liveTools={active ? undefined : stream.liveTools}
            runningActivity={active ? undefined : stream.runningActivity}
            onChooseOption={chatId ? onChooseOption : undefined}
          />
          )
          }
          {queued.map((item: PendingMessage, i: number) => (
            <PendingUserMessage
              key={`${chatId}-${i}`}
              text={item.text}
              images={item.images}
              mentionFiles={mentionFiles}
              editing={editingPending?.chatId === chatId && editingPending.index === i}
              onEdit={() => beginPendingEdit(i)}
              onSave={(text) => savePendingEdit(i, text)}
              onCancel={() => closePendingEdit(chatId)}
              onRemove={() => removePendingAt(i)}
            />
          ))}
          <div
            data-chat-pad=""
            data-chat-pad-mode={centered ? "center" : "dock"}
            style={{ paddingBottom: centered ? 24 : pad }}
          />
        </div>
      </div>
      <PinnedPromptHost />
      <div ref={dockRef} className={`pointer-events-none absolute inset-x-0 z-10 ${centered ? "top-[42%] -translate-y-1/2" : "bottom-0"}`}>
        <ComposerDockChrome>
          <SessionComposer placement="chat" chatId={chatId} />
        </ComposerDockChrome>
      </div>
      <span className="sr-only">{conversations.find((row: { id: string }) => row.id === chatId)?.title ?? ""}</span>
    </div>
  );
}
