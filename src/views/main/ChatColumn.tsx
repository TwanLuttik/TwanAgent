import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { motion, useReducedMotion } from "motion/react";
import { DitherBackground } from "../../components/DitherBackground";
import { McpDock } from "../../components/McpDock";
import { PinnedPromptHost } from "../../components/PinnedPrompt";
import { SkillDock } from "../../components/SkillDock";
import { ConversationDocks } from "../../components/SubagentDock";
import { ActivityStatus, ChatTranscript, DropImagesHint, PendingUserMessage } from "../../components/ChatTranscript";
import { SubagentCrumb, useSubagentParentId } from "../../components/SubagentCrumb";
import { conversationActivityLabel } from "../../lib/core";
import { rememberSubagentParent } from "../../lib/subagent-parent";
import { subagentRunInfo, type SubagentRecord } from "../../lib/subagent";
import { holdTranscript } from "../../lib/chat-window";
import { useTurnActivity, useTurnStepAt } from "../../hooks/useLiveTurns";
import { useChatScroller } from "../../hooks/useChatScroller";
import { clearTranscriptPreview, useTranscriptPreview } from "../../lib/transcript-open";
import { composerDockPlace } from "../../lib/composer-dock";
import { chatHasRunningTurn, runningTurnStartedAt, type PendingMessage, type RunningTurn } from "../../lib/turn";
import { providerProfile } from "../../lib/provider";
import { rememberSplitPane } from "../../lib/split-pane";
import { channelItems, channelShell, focusCaptainMember } from "../../lib/captain";
import { shellApprovalLabel } from "../../lib/permission";
import { PlanApproval } from "../../components/PlanApproval";
import { LIVE_CHANNEL, SECONDARY_LIVE_CHANNEL, useLiveLayout, useLiveStreamEmpty } from "../../lib/live-stream";
import { CaptainHeader } from "../../components/CaptainChannel";
import { CaptainLive } from "./CaptainConversation";
import { useMain } from "./context";
import { SessionComposer } from "./SessionComposer";

export function ChatColumn({ paneClosed = false }: { paneClosed?: boolean }) {
  const {
    activeId,
    answerPlan,
    answerShell,
    beginPendingEdit,
    closePendingEdit,
    composerDockRef,
    composerPad,
    editingPending,
    editMcpServer,
    editSkill,
    fileDrag,
    mcpBusy,
    mcpServers,
    mentionFiles,
    messages,
    model,
    models,
    conversations,
    openingId,
    pendingPlan,
    pendingShell,
    remoteWorkspace,
    queued,
    reauthMcpServer,
    removePendingAt,
    runningTurns,
    savePendingEdit,
    scroller,
    stickToBottom,
    skillBusy,
    skills,
    subagents,
    openChat,
    send,
    shellWaits,
    bumpFiles,
    toggleMcpServer,
    toggleSkill,
    tabHomes,
    turnStartedAt,
    workspace,
  } = useMain();
  const activeRunning = chatHasRunningTurn(runningTurns, activeId);
  const subagentRuns = useMemo(() => subagentRunInfo(subagents, runningTurns), [subagents, runningTurns]);
  const subagentParent = useSubagentParentId(activeId);
  const openRow = conversations.find((row: { id: string; title?: string; parent_id?: string | null; kind?: string | null }) => row.id === activeId);
  const captain = openRow?.kind === "captain";
  const subagentTitle = openRow?.title?.trim() || "Subagent";
  const parentTitle = conversations.find((row: { id: string; title?: string }) => row.id === subagentParent)?.title?.trim() || "Chat";
  const heldRef = useRef({ id: activeId, messages, model });
  const held = holdTranscript(heldRef.current, messages, activeId, model);
  heldRef.current = held;
  const preview = useTranscriptPreview();
  const previewMessages =
    preview && preview.id === activeId && held.id !== activeId ? preview.messages : null;
  useEffect(() => {
    // The deferred commit only sets messages. Dropping the preview in that callback
    // flushes the store before React paints the new list and the column goes blank.
    if (!activeId || held.id !== activeId) return;
    clearTranscriptPreview(activeId);
  }, [activeId, held.id]);
  const showingTranscript = held.id === activeId || previewMessages !== null;
  const transcriptMessages = previewMessages ?? held.messages;
  const transcriptId = previewMessages ? activeId : held.id;
  useChatScroller(scroller, showingTranscript ? activeId : "", stickToBottom);
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;
  const activeForOpen = useRef(activeId);
  activeForOpen.current = activeId;
  const onOpenConversation = useCallback((id: string) => {
    const current = activeForOpen.current;
    if (current && current !== id) rememberSubagentParent(id, current);
    void openChatRef.current(id);
  }, []);
  const sendRef = useRef(send);
  sendRef.current = send;
  const chooseChatRef = useRef(transcriptId);
  chooseChatRef.current = transcriptId;
  const onChooseOption = useCallback((letter: string) => {
    const id = chooseChatRef.current;
    if (id) void sendRef.current(id, letter);
  }, []);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    // activeId changes before its messages arrive. Writing now would store the
    // chat we left under the one just selected. A switch keeps the old transcript
    // up for one frame, so this must not file the incoming list under that chat.
    if (!showingTranscript || !held.id || previewMessages) return;
    rememberSplitPane(held.id, { messages: messagesRef.current });
  }, [showingTranscript, held.id, messages, previewMessages]);
  const transcriptPending =
    Boolean(openingId) && openingId === activeId && previewMessages === null && (!showingTranscript || messages.length === 0);
  const centeredWithoutStream =
    // A captain is an ongoing conversation, so its composer always stays docked.
    !captain && !transcriptPending && showingTranscript && transcriptMessages.length === 0 && !activeRunning && queued.length === 0;
  const dock = useRef({ id: activeId, centered: centeredWithoutStream, sliding: false });
  const reduceMotion = useReducedMotion();
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
        <StreamBackground blank={centeredWithoutStream && !captain && !subagentParent && !pendingShell && !pendingPlan} />
        <ConversationDocks align="end" insetEnd={paneClosed}>
          <McpDock
            servers={mcpServers}
            busyName={mcpBusy}
            onToggle={(server, enabled) => void toggleMcpServer(server, enabled)}
            onEdit={() => void editMcpServer()}
            onReauth={(server) => void reauthMcpServer(server)}
            onAdded={bumpFiles}
          />
          <SkillDock
            skills={skills}
            busyName={skillBusy}
            onToggle={(skill, enabled) => void toggleSkill(skill, enabled)}
            onEdit={(skill) => void editSkill(skill)}
          />
        </ConversationDocks>
        {captain ? (
          <CaptainHeader
            chatId={activeId}
            title={openRow?.title ?? ""}
            home={tabHomes?.[activeId] || workspace || ""}
            running={activeRunning}
          />
        ) : null}
        {fileDrag === activeId ? <DropImagesHint /> : null}
        {showingTranscript && subagentParent ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-30">
            <div className="mx-auto w-full min-w-0 max-w-[720px] px-6 pt-3">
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
          className={`chat-scroll chat-fade no-scrollbar absolute inset-0 overflow-auto [overflow-anchor:none] ${captain || (showingTranscript && subagentParent) ? "chat-fade-top" : ""}`}
        >
          <motion.div
            key={showingTranscript ? transcriptId : activeId || "empty"}
            initial={reduceMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: "easeOut" }}
            className={`relative mx-auto w-full min-w-0 max-w-[720px] px-6 ${captain || (showingTranscript && subagentParent) ? "pt-14" : "pt-5"}`}
          >
            {showingTranscript ? (
              captain ? (
                <CaptainLive
                  key={transcriptId}
                  chatId={transcriptId}
                  title={openRow?.title ?? ""}
                  home={tabHomes?.[transcriptId] || (transcriptId === activeId ? workspace : "") || ""}
                  messages={transcriptMessages}
                  shell={channelShell(
                    channelItems(transcriptMessages),
                    shellWaits,
                    conversations
                      .filter((row: { id: string; parent_id?: string | null }) => row.parent_id === transcriptId)
                      .map((row: { id: string }) => row.id),
                  )}
                  onOpenTeammate={(id) => focusCaptainMember(transcriptId, id)}
                  onAnswer={(text) => {
                    if (transcriptId) void send(transcriptId, text);
                  }}
                  onShell={(approved, chatId) => answerShell(approved, chatId || transcriptId)}
                  activeRunning={activeRunning}
                  turns={runningTurns}
                  startedAt={runningTurnStartedAt(runningTurns, transcriptId) || turnStartedAt}
                />
              ) : (
              <LiveTranscript
                key={transcriptId}
                messages={transcriptMessages}
                model={held.model || model}
                modelName={catalogModelName(models, held.model || model)}
                models={models}
                liveModel={runningTurns[transcriptId]?.model || ""}
                centeredWithoutStream={centeredWithoutStream}
                activeRunning={activeRunning}
                transcriptPending={transcriptPending}
                conversationId={transcriptId}
                mentionFiles={mentionFiles}
                subagents={subagents}
                subagentRuns={subagentRuns}
                onOpenConversation={onOpenConversation}
                scrollerRef={scroller}
                pendingShell={Boolean(pendingShell)}
                pendingPlan={Boolean(pendingPlan)}
                turns={runningTurns}
                startedAt={runningTurnStartedAt(runningTurns, transcriptId) || turnStartedAt}
                onChooseOption={transcriptId ? onChooseOption : undefined}
              />
              )
            ) : transcriptPending ? (
              <ActivityStatus label="Loading…" />
            ) : null}
            {pendingShell && !captain && (
              <div className="mb-4">
                <div className="text-[13px] text-ink">
                  {shellApprovalLabel(pendingShell.command, remoteWorkspace?.machineName)}
                </div>
                <pre className="mt-1.5 mb-2.5 overflow-auto font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-muted">
                  {pendingShell.command}
                </pre>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-on-accent hover:bg-accent-hover"
                    onClick={() => answerShell(true)}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="rounded-md px-2.5 py-1 text-[12px] text-muted hover:bg-wash hover:text-ink"
                    onClick={() => answerShell(false)}
                  >
                    Skip
                  </button>
                </div>
              </div>
            )}
            {queued.map((item: PendingMessage, i: number) => (
              <PendingUserMessage
                key={`${activeId}-${i}`}
                text={item.text}
                images={item.images}
                mentionFiles={mentionFiles}
                editing={editingPending?.chatId === activeId && editingPending.index === i}
                onEdit={() => beginPendingEdit(i)}
                onSave={(text) => savePendingEdit(i, text)}
                onCancel={() => closePendingEdit(activeId)}
                onRemove={() => removePendingAt(i)}
              />
            ))}
            <StreamBottomPad composerPad={composerPad} centeredWithoutStream={centeredWithoutStream} />
          </motion.div>
        </div>
        <PinnedPromptHost />
        {pendingPlan ? (
          <PlanApproval
            prompt={pendingPlan.prompt}
            workspace={workspace}
            onAnswer={(decision, note) => answerPlan(decision, note)}
          />
        ) : null}
        <StreamComposerDock
          dockRef={composerDockRef}
          dock={dock}
          activeId={activeId}
          centeredWithoutStream={centeredWithoutStream}
        >
          <SessionComposer placement="chat" />
        </StreamComposerDock>
        </div>
      </div>
    );
}

/** The backdrop leaves with the first message, on the same signal that docks the composer. */
function StreamBackground({ blank }: { blank: boolean }) {
  return <DitherBackground show={useComposerCentered(blank)} />;
}

/** Bottom padding flips with stream emptiness, not with each token. */
function StreamBottomPad({
  composerPad,
  centeredWithoutStream,
}: {
  composerPad: number;
  centeredWithoutStream: boolean;
}) {
  const centered = useComposerCentered(centeredWithoutStream);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return fadeChatBehindComposer(ref.current, centered ? 0 : composerPad);
  }, [centered, composerPad]);
  return (
    <div
      ref={ref}
      data-chat-pad=""
      data-chat-pad-mode={centered ? "center" : "dock"}
      style={{ paddingBottom: centered ? 24 : composerPad }}
    />
  );
}

/** Enter scrolls overflow:hidden ancestors to chase a caret that sits below the clip. */
function clearClippedAncestorScroll(start: HTMLElement | null) {
  let parent = start?.parentElement ?? null;
  while (parent && parent !== document.documentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    if ((overflow === "hidden" || overflow === "clip") && parent.scrollTop) parent.scrollTop = 0;
    parent = parent.parentElement;
  }
}

/**
 * The dock slides when the first token arrives. It subscribes only to the
 * centered boolean, so later tokens do not move the composer.
 */
function StreamComposerDock({
  dockRef,
  dock,
  activeId,
  centeredWithoutStream,
  children,
}: {
  dockRef: RefObject<HTMLDivElement | null>;
  dock: RefObject<{ id: string; centered: boolean; sliding: boolean }>;
  activeId: string;
  centeredWithoutStream: boolean;
  children: ReactNode;
}) {
  const composerCentered = useComposerCentered(centeredWithoutStream);
  const [placed, setPlaced] = useState(0);
  if (dock.current.id !== activeId) {
    // Opening a chat puts the composer in its place immediately. Sliding it
    // moves the transcript underneath.
    dock.current = { id: activeId, centered: composerCentered, sliding: false };
  } else if (dock.current.centered && !composerCentered) {
    dock.current.sliding = true;
  }
  dock.current.centered = composerCentered;
  const place = composerDockPlace(composerCentered, dock.current.sliding);
  const docked = place.y == null;
  useLayoutEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    if (docked) {
      el.style.top = "auto";
      el.style.bottom = "0px";
      el.style.transform = "none";
    }
    // Centered still uses a translate, so Enter can scroll this clip to chase the caret.
    clearClippedAncestorScroll(el);
  }, [dockRef, docked, placed, composerCentered]);
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const clipped: HTMLElement[] = [];
    let parent = el.parentElement;
    while (parent && parent !== document.documentElement) {
      const overflow = getComputedStyle(parent).overflowY;
      if (overflow === "hidden" || overflow === "clip") clipped.push(parent);
      parent = parent.parentElement;
    }
    const fix = () => {
      for (const node of clipped) if (node.scrollTop) node.scrollTop = 0;
    };
    fix();
    for (const node of clipped) node.addEventListener("scroll", fix, { passive: true });
    return () => {
      for (const node of clipped) node.removeEventListener("scroll", fix);
    };
  }, [dockRef, placed, composerCentered]);
  return (
    <motion.div
      ref={dockRef}
      data-composer-dock=""
      initial={false}
      animate={{ top: place.top, bottom: place.bottom, y: place.y ?? 0 }}
      transition={dock.current.sliding ? { duration: 0.42, ease: [0.22, 1, 0.36, 1] } : { duration: 0 }}
      onAnimationComplete={() => {
        if (!dock.current.sliding) return;
        dock.current.sliding = false;
        setPlaced((n) => n + 1);
      }}
      className="pointer-events-none absolute inset-x-0 z-10"
    >
      <ComposerDockChrome>{children}</ComposerDockChrome>
    </motion.div>
  );
}

export const ComposerDockChrome = memo(function ComposerDockChrome({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <div className="pointer-events-auto relative px-6 pb-3">
      <div className="relative mx-auto w-full min-w-0 max-w-[720px]">{children}</div>
    </div>
  );
});

/** Fade the transcript behind the docked composer. A pad of 0 turns it off. */
export function fadeChatBehindComposer(inside: HTMLElement, pad: number): (() => void) | undefined {
  const scroller = inside.closest<HTMLElement>(".chat-fade");
  if (!scroller || pad <= 0) return undefined;
  scroller.setAttribute("data-chat-fade", "");
  scroller.style.setProperty("--chat-pad", `${pad}px`);
  return () => scroller.removeAttribute("data-chat-fade");
}

/** True while the composer should sit in the middle. The empty flag is stable across tokens. */
function useComposerCentered(centeredWithoutStream: boolean): boolean {
  const streamEmpty = useLiveStreamEmpty();
  return centeredWithoutStream && streamEmpty;
}

export function catalogModelName(models: { id?: string; name?: string }[] | null | undefined, id: string): string {
  const name = models?.find((row) => row.id === id)?.name;
  return typeof name === "string" ? name.trim() : "";
}

export const LiveTranscript = memo(function LiveTranscript({
  messages,
  model,
  modelName = "",
  models,
  liveModel = "",
  centeredWithoutStream,
  activeRunning,
  transcriptPending,
  conversationId,
  mentionFiles,
  subagents = [],
  subagentRuns,
  onOpenConversation,
  scrollerRef,
  pendingShell,
  pendingPlan,
  turns,
  startedAt,
  onChooseOption,
  secondary = false,
}: {
  messages: Parameters<typeof ChatTranscript>[0]["messages"];
  model: string;
  /** Catalog name, such as "Grok 4.6". Looked up by the parent so a composer resize does not rebuild the turns. */
  modelName?: string;
  models?: { id?: string; name?: string }[];
  /** Model the open turn started with. Empty when nothing is running. */
  liveModel?: string;
  centeredWithoutStream: boolean;
  activeRunning: boolean;
  transcriptPending: boolean;
  conversationId: string;
  mentionFiles: Parameters<typeof ChatTranscript>[0]["mentionFiles"];
  subagents?: SubagentRecord[];
  subagentRuns?: ReturnType<typeof subagentRunInfo>;
  onOpenConversation?: (id: string) => void;
  scrollerRef?: RefObject<HTMLDivElement | null>;
  pendingShell: boolean;
  pendingPlan: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  startedAt: number;
  onChooseOption?: (letter: string) => void;
  /** Follow the split pane's stream instead of the focused one. */
  secondary?: boolean;
}) {
  const channel = secondary ? SECONDARY_LIVE_CHANNEL : LIVE_CHANNEL;
  const { streamText, streamReasoning, liveTools, runningActivity } = useLiveLayout(channel);
  const showEmpty = centeredWithoutStream && !streamText && !streamReasoning;
  return (
    <>
      {showEmpty ? (
        <p className="m-0 text-center text-[13px] text-muted">
          Ask {providerProfile(model).agentName} to inspect, edit, or run something in this folder.
        </p>
      ) : null}
      <ChatTranscript
          messages={messages}
          streamText={streamText}
          thoughtSource={channel.thought}
          liveTools={liveTools}
          busy={activeRunning}
          conversationId={conversationId}
          mentionFiles={mentionFiles}
          model={model}
          modelName={modelName}
          models={models}
          liveModel={liveModel}
          subagents={subagents}
          subagentRuns={subagentRuns}
          onOpenConversation={onOpenConversation}
          scrollerRef={scrollerRef}
          onChooseOption={pendingShell || pendingPlan ? undefined : onChooseOption}
        />
      {transcriptPending && !activeRunning ? <ActivityStatus label="Loading…" /> : null}
      {activeRunning && !pendingShell && !pendingPlan && (
        <TurnStatus turns={turns} id={conversationId} fallback={runningActivity} startedAt={startedAt} />
      )}
    </>
  );
});

/** Follows the turn's activity on its own, at the sidebar's pace, so a new label does not render the transcript. */
function TurnStatus({
  turns,
  id,
  fallback,
  startedAt,
}: {
  turns?: Readonly<Record<string, RunningTurn>>;
  id: string;
  fallback: RunningTurn["activity"];
  startedAt: number;
}) {
  const activity = useTurnActivity(turns, id, true);
  const stepAt = useTurnStepAt(turns, id, true);
  return (
    <ActivityStatus label={conversationActivityLabel(activity ?? fallback)} startedAt={startedAt} stepAt={stepAt} />
  );
}
