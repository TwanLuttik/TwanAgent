import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { motion } from "motion/react";
import { McpDock } from "../../components/McpDock";
import { SkillDock } from "../../components/SkillDock";
import { ConversationDocks } from "../../components/SubagentDock";
import { ActivityStatus, ChatTranscript, DropImagesHint, PendingUserMessage } from "../../components/ChatTranscript";
import { botHomeSnapshot, subscribeBotHomes, taskOpenPath } from "../../lib/bot-homes";
import { isBotChat } from "../../lib/bot-thread";
import { BotThread } from "./BotThread";
import { SubagentCrumb, useSubagentParentId } from "../../components/SubagentCrumb";
import { conversationActivityLabel } from "../../lib/core";
import { rememberSubagentParent } from "../../lib/subagent-parent";
import { subagentRunInfo, type SubagentRecord } from "../../lib/subagent";
import { holdTranscript } from "../../lib/chat-window";
import { clearTranscriptPreview, useTranscriptPreview } from "../../lib/transcript-open";
import { composerDockPlace } from "../../lib/composer-dock";
import { chatHasRunningTurn, runningTurnStartedAt, type PendingMessage } from "../../lib/turn";
import { providerProfile } from "../../lib/provider";
import { rememberSplitPane } from "../../lib/split-pane";
import { shellApprovalLabel } from "../../lib/permission";
import { PlanApproval } from "../../components/PlanApproval";
import { useLiveStream, useLiveStreamEmpty } from "../../lib/live-stream";
import { useMain, useSidebar } from "./context";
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
    holdScrollForOlder,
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
    shellWaits,
    remoteWorkspace,
    queued,
    reauthMcpServer,
    removePendingAt,
    runningTurns,
    savePendingEdit,
    scroller,
    skillBusy,
    skills,
    subagents,
    openChat,
    openSidebarChat,
    send,
    bumpFiles,
    toggleMcpServer,
    toggleSkill,
    turnStartedAt,
    workspace,
  } = useMain();
  const activeRunning = chatHasRunningTurn(runningTurns, activeId);
  const subagentRuns = useMemo(() => subagentRunInfo(subagents, runningTurns), [subagents, runningTurns]);
  const subagentParent = useSubagentParentId(activeId);
  const openRow = conversations.find((row: { id: string; title?: string; parent_id?: string | null; kind?: string | null }) => row.id === activeId);
  const subagentTitle = openRow?.title?.trim() || "Subagent";
  const parentTitle = conversations.find((row: { id: string; title?: string }) => row.id === subagentParent)?.title?.trim() || "Chat";
  const taskParentId = openRow?.parent_id?.trim() || "";
  const taskParent = taskParentId
    ? conversations.find(
        (row: { id: string; title?: string; kind?: string | null }) => row.id === taskParentId && row.kind === "bot",
      )
    : null;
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
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;
  const openSidebarChatRef = useRef(openSidebarChat);
  openSidebarChatRef.current = openSidebarChat;
  const activeForOpen = useRef(activeId);
  activeForOpen.current = activeId;
  const onOpenConversation = useCallback((id: string) => {
    const current = activeForOpen.current;
    const task = botHomeSnapshot().bots.find((row) => row.id === current)?.tasks.find((row) => row.id === id);
    const project = task ? taskOpenPath(task) : "";
    if (project) {
      void openSidebarChatRef.current(project, id);
      return;
    }
    if (current && current !== id) rememberSubagentParent(id, current);
    void openChatRef.current(id);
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
    !transcriptPending && showingTranscript && transcriptMessages.length === 0 && !activeRunning && queued.length === 0;
  const dock = useRef({ id: activeId, centered: centeredWithoutStream, sliding: false });
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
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
        {fileDrag === activeId ? <DropImagesHint /> : null}
        {showingTranscript && subagentParent ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-30 bg-gradient-to-b from-canvas from-65% to-transparent pb-4">
            <div className="mx-auto w-full min-w-0 max-w-[720px] px-6 pt-3">
              <SubagentCrumb
                parentTitle={parentTitle}
                title={subagentTitle}
                onOpenParent={() => void openChat(subagentParent)}
              />
            </div>
          </div>
        ) : null}
        {showingTranscript && taskParent && !subagentParent ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-30 bg-gradient-to-b from-canvas from-65% to-transparent pb-4">
            <div className="mx-auto w-full min-w-0 max-w-[720px] px-6 pt-3">
              <SubagentCrumb
                parentTitle={taskParent.title?.trim() || "Bot"}
                title={openRow?.title?.trim() || "Task"}
                kind="Task"
                onOpenParent={() => void openChat(taskParent.id)}
              />
            </div>
          </div>
        ) : null}
        <div
          ref={scroller}
          className="chat-scroll no-scrollbar absolute inset-0 overflow-auto [overflow-anchor:none]"
        >
          <div
            key={showingTranscript ? transcriptId : activeId || "empty"}
            className={`chat-switch relative mx-auto w-full min-w-0 max-w-[720px] px-6 ${showingTranscript && (subagentParent || taskParent) ? "pt-14" : "pt-5"}`}
          >
            {showingTranscript ? (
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
                onLoadOlder={holdScrollForOlder}
                scrollerRef={scroller}
                pendingShell={Boolean(pendingShell)}
                pendingPlan={Boolean(pendingPlan)}
                shells={shellWaits}
                onShell={(id, allow) => answerShell(allow, id)}
                activity={runningTurns[transcriptId]?.activity}
                startedAt={runningTurnStartedAt(runningTurns, transcriptId) || turnStartedAt}
                onChooseOption={
                  transcriptId
                    ? (letter) => {
                        void send(transcriptId, letter);
                      }
                    : undefined
                }
              />
            ) : transcriptPending ? (
              <ActivityStatus label="Loading…" />
            ) : null}
            {pendingShell && (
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
          </div>
        </div>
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

/** Bottom padding flips with stream emptiness, not with each token. */
function StreamBottomPad({
  composerPad,
  centeredWithoutStream,
}: {
  composerPad: number;
  centeredWithoutStream: boolean;
}) {
  const centered = useComposerCentered(centeredWithoutStream);
  return (
    <div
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

export const ComposerDockChrome = memo(function ComposerDockChrome({ children }: { children: ReactNode }) {
  return (
    <div className="pointer-events-auto px-6 pb-3">
      <div className="mx-auto w-full min-w-0 max-w-[720px]">{children}</div>
    </div>
  );
});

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
  onLoadOlder,
  scrollerRef,
  pendingShell,
  pendingPlan,
  shells,
  onShell,
  activity,
  startedAt,
  onChooseOption,
  streamText: givenText,
  streamReasoning: givenReasoning,
  liveTools: givenTools,
  runningActivity: givenActivity,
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
  onLoadOlder: () => { scrollTop: number; scrollHeight: number } | null | void;
  scrollerRef?: RefObject<HTMLDivElement | null>;
  pendingShell: boolean;
  pendingPlan: boolean;
  shells?: readonly { chatId: string; command: string }[];
  onShell?: (chatId: string, allow: boolean) => void;
  activity: Parameters<typeof conversationActivityLabel>[0];
  startedAt: number;
  onChooseOption?: (letter: string) => void;
  streamText?: string;
  streamReasoning?: string;
  liveTools?: Parameters<typeof ChatTranscript>[0]["liveTools"];
  runningActivity?: Parameters<typeof conversationActivityLabel>[0];
}) {
  const live = useLiveStream();
  const { allProjectGroups, conversations } = useSidebar();
  const botHomes = useSyncExternalStore(subscribeBotHomes, botHomeSnapshot, botHomeSnapshot);
  const bot = isBotChat(conversationId, conversations, allProjectGroups, botHomes.bots);
  const streamText = givenText ?? live.streamText;
  const streamReasoning = givenReasoning ?? live.streamReasoning;
  const liveTools = givenTools ?? live.liveTools;
  const runningActivity = givenActivity === undefined ? live.runningActivity : givenActivity;
  const showEmpty = centeredWithoutStream && !streamText && !streamReasoning;
  return (
    <>
      {showEmpty && !bot ? (
        <p className="m-0 text-center text-[13px] text-muted">
          Ask {providerProfile(model).agentName} to inspect, edit, or run something in this folder.
        </p>
      ) : null}
      {bot ? (
        <BotThread
          messages={messages}
          streamText={streamText}
          onOpenTask={onOpenConversation}
          shells={shells}
          onShell={onShell}
        />
      ) : (
        <ChatTranscript
          messages={messages}
          streamText={streamText}
          streamReasoning={streamReasoning}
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
          onLoadOlder={onLoadOlder}
          scrollerRef={scrollerRef}
          onChooseOption={pendingShell || pendingPlan ? undefined : onChooseOption}
        />
      )}
      {transcriptPending && !activeRunning ? <ActivityStatus label="Loading…" /> : null}
      {activeRunning && !pendingShell && !pendingPlan && (
        <ActivityStatus
          label={conversationActivityLabel(activity ?? runningActivity)}
          startedAt={startedAt}
        />
      )}
    </>
  );
});
