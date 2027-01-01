import { TranscriptSkeleton } from "../../components/Skeleton";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { DitherBackground } from "../../components/DitherBackground";
import { insertCompactionEvent } from "../../lib/compact";
import type { ChatMessage } from "../../lib/core";
import { getSecondaryLiveStream, subscribeSecondaryLiveStream, useSecondaryLiveText, useSecondaryLiveStreamEmpty } from "../../lib/live-stream";
import { DropImagesHint, PendingUserMessage } from "../../components/ChatTranscript";
import { SubagentCrumb, useSubagentParentId } from "../../components/SubagentCrumb";
import { rememberSubagentParent } from "../../lib/subagent-parent";
import { subagentRunInfo } from "../../lib/subagent";
import { useChatScroller } from "../../hooks/useChatScroller";
import { useComposerDock } from "../../hooks/useComposerDock";
import { SPLIT_COMPOSER_DOCK_CENTER } from "../../lib/composer-dock";
import { holdTranscript } from "../../lib/chat-window";
import { screenHasTranscript } from "../../lib/transcript-open";
import { chatHasRunningTurn, mergeHostedTranscript, pendingForChat, runningTurnStartedAt, type PendingMessage } from "../../lib/turn";
import { rememberSplitPane, splitGroupForChat, splitPaneCache, subscribeSplitPanes } from "../../lib/split-pane";
import { useMain } from "./context";
import { SessionComposer } from "./SessionComposer";
import { channelItems, channelShell, focusCaptainMember } from "../../lib/captain";
import { captainRecord } from "../../lib/captain-store";
import { hostedCaptainTranscript } from "../../lib/hosted-captain";
import { CaptainChannel, CaptainHeader } from "../../components/CaptainChannel";
import { CaptainLive } from "./CaptainConversation";
import { PinnedPromptHost } from "../../components/PinnedPrompt";
import { catalogModelName, ComposerDockChrome, LiveTranscript } from "./ChatColumn";
import type { SubagentRecord } from "../../lib/subagent";

/** Only the channel follows the side stream, so tokens do not render the whole pane. */
function SideCaptainChannel(props: Omit<ComponentProps<typeof CaptainChannel>, "streamText">) {
  return <CaptainChannel {...props} streamText={useSecondaryLiveText()} />;
}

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
    openingId,
    pendingByChat,
    removePendingAt,
    runningTurns,
    savePendingEdit,
    send,
    stickToBottom,
    tabHomes,
    tabItems,
    workspace,
  } = useMain();
  const scroller = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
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
  // Only a pane that has nothing to show yet is loading. Flipping focus must not
  // replace a transcript that is already on screen with a loading placeholder.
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
  // The focused pane shares its follow flag, so sending a prompt returns to the end.
  useChatScroller(scroller, transcriptShowing ? chatId : "", active ? stickToBottom : undefined);
  const streamEmpty = useSecondaryLiveStreamEmpty();
  const activeRunning = chatHasRunningTurn(runningTurns, chatId);
  const queued = pendingForChat(pendingByChat, chatId);
  const captainRow = conversations.find((row: { id: string; title?: string; kind?: string | null }) => row.id === chatId);
  const captain = captainRow?.kind === "captain";
  const centered = !captain && !loading && messages.length === 0 && !activeRunning && queued.length === 0 && streamEmpty;
  useComposerDock(dockRef, centered, { at: SPLIT_COMPOSER_DOCK_CENTER });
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
            const held = splitPaneCache(chatId)?.messages ?? [];
            const merged = captainRecord(chatId)?.remote ? hostedCaptainTranscript(held, shown) : mergeHostedTranscript(held, shown);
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
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const apply = () => {
      const next = Math.max(96, Math.round(el.getBoundingClientRect().height) + 24);
      setPad(next);
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [centered]);

  const showSkeleton =
    messages.length === 0 && !activeRunning && queued.length === 0 && (active ? openingId === chatId : loading && streamEmpty);
  const group = splitGroupForChat(tabItems, chatId);
  const pane = group && group.chatIds[1] === chatId ? 1 : 0;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <DitherBackground
        show={
          centered &&
          !subagentParent &&
          conversations.find((row: { id: string; kind?: string | null }) => row.id === chatId)?.kind !== "captain"
        }
      />
      {captain ? (
        <CaptainHeader
          chatId={chatId}
          title={captainRow?.title ?? ""}
          home={tabHomes?.[chatId] || workspace || ""}
          running={activeRunning}
          tight
        />
      ) : null}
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
        className={`chat-scroll chat-fade no-scrollbar absolute inset-0 overflow-auto [overflow-anchor:none] ${captain || subagentParent ? "chat-fade-top" : ""}`}
        data-chat-fade={centered ? undefined : ""}
        style={{ "--chat-pad": `${pad}px` } as CSSProperties}
        onMouseDown={() => {
          if (group) focusSplitPane(group.id, pane as 0 | 1);
        }}
      >
        <div className={`relative mx-auto w-full min-w-0 max-w-[720px] px-4 ${captain || subagentParent ? "pt-14" : "pt-5"}`}>
          {captain ? (
            active ? (
              <CaptainLive
                chatId={chatId}
                title={captainRow?.title ?? ""}
                home={tabHomes?.[chatId] || workspace || ""}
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
                turns={runningTurns}
                startedAt={runningTurnStartedAt(runningTurns, chatId)}
              />
            ) : (
              <SideCaptainChannel
                chatId={chatId}
                title={captainRow?.title ?? ""}
                home={tabHomes?.[chatId] || workspace || ""}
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
            conversationId={chatId}
            mentionFiles={mentionFiles}
            subagents={chatId === activeId ? subagents : NO_SUBAGENTS}
            subagentRuns={subagentRuns}
            onOpenConversation={onOpenConversation}
            scrollerRef={scroller}
            pendingShell={false}
            pendingPlan={false}
            turns={runningTurns}
            startedAt={runningTurnStartedAt(runningTurns, chatId)}
            secondary={!active}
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
      {showSkeleton ? <TranscriptSkeleton pad={pad} tight channel={captain} /> : null}
      <PinnedPromptHost />
      <div ref={dockRef} data-composer-dock="" className="pointer-events-none absolute inset-x-0 z-10">
        <ComposerDockChrome>
          <SessionComposer placement="chat" chatId={chatId} />
        </ComposerDockChrome>
      </div>
      <span className="sr-only">{conversations.find((row: { id: string }) => row.id === chatId)?.title ?? ""}</span>
    </div>
  );
}
