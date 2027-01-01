import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type RefObject } from "react";
import type { ThoughtSource } from "../lib/live-stream";
import { rowBudgetKeeping, shareTranscriptTurns, thoughtLayout, transcriptTurnStarts } from "../lib/transcript";
import { HELD_GROWTH, findHeldTop, heldRows, holdTop, type HeldTop } from "../lib/chat-hold";
import { letteredChoice, type LetteredChoice } from "../lib/lettered-choice";
import { ChatMarkdown, PlainLinks } from "./ChatMarkdown";
import { OptionSelector } from "./OptionSelector";
import { FilePathTip, PromptImages } from "./PromptImages";
import { shotsHeight } from "../lib/page-shot";
import { loadScreenshotSize } from "../lib/prefs";
import { Symbol } from "./Symbol";
import { Button, IconButton } from "./ui/button";
import { bubbleClass } from "./ui/styles";
import { forgetSeenToolSignature, ToolTrail } from "./ToolTrail";
import { CHAT_NEAR_BOTTOM_PX, anchorPrompt, chatAnchorFor } from "../lib/chat-scroll";
import { CHAT_OLDER_EVENT, chatScrollerFor, noteChatLimit } from "../lib/chat-scroller";
import { FILL_AHEAD, FILL_STEP_PX, FIRST_PAINT_PX, TRANSCRIPT_PAGE_MESSAGES, nextTranscriptLimit, rowsForHeight, scrollerNeedsOlderPage, visibleTranscriptEnd } from "../lib/chat-window";
import { afterLayout } from "../lib/after-layout";
import { commitDeferredTranscript, hasDeferredTranscript } from "../lib/transcript-open";
import {
  splitLiveTranscript,
  type ChatImage,
  type ChatMessage,
  type LiveToolInput,
  type TranscriptItem,
  type TranscriptTurn,
} from "../lib/core";
import { imageTextParts, imageTokenLabel } from "../lib/image";
import { displayFileMentions, type MentionFile } from "../lib/mention";
import { displayProjectMentions, projectMentionParts, useMentionProjects, type MentionProject } from "../lib/project-mention";
import { formatElapsed, formatMessageTime } from "../lib/relative-time";
import { providerProfile } from "../lib/provider";
import { visibleReplyModel } from "../lib/turn-prompt";
import { formatModelName } from "../lib/usage";
import { isProviderRetryStatus } from "../lib/turn";
import { subagentOpenId, type SubagentRecord, type SubagentRun } from "../lib/subagent";
import { PinnedPromptCard, PinnedPromptSlot } from "./PinnedPrompt";
import { StepElapsed } from "./RunningElapsed";
import { ThinkingTrace } from "./ThinkingTrace";

const NO_AGENTS: SubagentRecord[] = [];
const NO_OPEN_IDS: ReadonlySet<string> = new Set();
/** Wait between steps that mount older rows, so input gets through. */
const FILL_GAP_MS = 60;
const noSubscription = () => () => {};

const FinishedLine = memo(function FinishedLine({ durationMs, finishedAt }: { durationMs?: number; finishedAt?: string }) {
  const time = finishedAt ? formatMessageTime(finishedAt) : "";
  if (typeof durationMs !== "number" && !time) return null;
  return (
    <div className="mt-2 text-[11px] text-muted/55">
      Finished
      {typeof durationMs === "number" ? (
        <span className="ml-1.5 tabular-nums text-muted/40">{formatElapsed(durationMs)}</span>
      ) : null}
      {time ? (
        <time dateTime={finishedAt} className="ml-1.5 tabular-nums text-muted/40" title={finishedAt}>
          {time}
        </time>
      ) : null}
    </div>
  );
});

type ModelNameList = readonly { id?: string; name?: string }[];

function catalogName(models: ModelNameList | undefined, id: string): string {
  const name = models?.find((row) => row.id === id)?.name;
  return typeof name === "string" ? name.trim() : "";
}

/** Model already stored on this turn. Empty when every reply predates that stamp. */
function turnStoredModel(rest: TranscriptTurn["rest"]): string {
  for (let i = rest.length - 1; i >= 0; i--) {
    const item = rest[i];
    if (item?.kind !== "assistant") continue;
    const model = item.model?.trim() ?? "";
    if (model) return model;
  }
  return "";
}

/** Catalog name for a stored model. The composer name is only for a reply still streaming. */
function markName(shown: string, stored: string, composerModel: string, composerName: string, models?: ModelNameList): string {
  const id = shown.trim();
  if (!id) return "";
  const own = stored.trim();
  if (!own || own === composerModel.trim()) return composerName;
  return catalogName(models, id);
}

/** Provider mark and name for the model that wrote this turn. Same colors as the composer chip. */
const ModelMark = memo(function ModelMark({ model, name }: { model: string; name?: string }) {
  const profile = providerProfile(model);
  const color =
    profile.id === "anthropic" ? "text-[#d97757]" : profile.id === "minimax" ? "text-[#e21680]" : "text-ink/80";
  const formatted = formatModelName(model);
  const pretty =
    formatted && formatted !== "Unknown model" && formatted.toLowerCase() !== model.trim().toLowerCase()
      ? formatted
      : "";
  const label = (name ?? "").trim() || pretty || profile.agentName || model.trim() || "Assistant";
  return (
    <span className="inline-flex items-center gap-1.5 text-muted" title={label} aria-label={label}>
      <Symbol name={profile.symbol} colored className={`size-3.5 ${color}`} />
      <span className="text-[12px]">{label}</span>
    </span>
  );
});

/** The reply the user would answer. Narration that is still followed by tool calls is not it. */
function concludingAssistantText(items: TranscriptItem[]): string {
  const rest = items[0]?.kind === "user" ? items.slice(1) : items;
  let last = -1;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i]?.kind === "assistant") last = i;
  }
  if (last < 0) return "";
  for (let i = last + 1; i < rest.length; i++) {
    if (rest[i]?.kind === "tools") return "";
  }
  const item = rest[last];
  return item?.kind === "assistant" ? item.content : "";
}

function finalAssistantIndex(rest: TranscriptTurn["rest"]): number {
  let last = -1;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i]?.kind === "assistant") last = i;
  }
  if (last < 0) return -1;
  for (let i = last + 1; i < rest.length; i++) {
    if (rest[i]?.kind === "tools") return -1;
  }
  return last;
}

const USER_MESSAGE_MAX = "max-h-32";

function ImageToken({ token, images }: { token: string; images?: ChatImage[] }) {
  const label = token.replace(/^\[/, "").replace(/]$/, "").toLowerCase();
  const image = images?.find((item) => imageTokenLabel(item.name).toLowerCase() === label);
  const linked = image?.sourcePath?.trim() ?? "";
  return (
    <span
      className="group relative inline rounded-[3px] bg-accent/15 text-accent transition-colors hover:bg-accent/25"
      title={linked || undefined}
    >
      {token}
      {linked ? <FilePathTip path={linked} /> : null}
    </span>
  );
}

function ProjectToken({ token, project }: { token: string; project: MentionProject }) {
  const path = project.path.trim();
  return (
    <span
      className="group relative inline rounded-[3px] bg-accent/15 text-accent transition-colors hover:bg-accent/25"
      title={path || project.name}
    >
      {token}
      {path ? <FilePathTip path={path} /> : null}
    </span>
  );
}

function MentionText({ text, projects }: { text: string; projects: MentionProject[] }) {
  const parts = projectMentionParts(text, projects);
  return parts.map((part, index) =>
    part.project ? (
      <ProjectToken key={index} token={part.text} project={part.project} />
    ) : (
      <span key={index}>
        <PlainLinks text={part.text} />
      </span>
    ),
  );
}

function UserBubble({
  text,
  images,
  mentionFiles,
}: {
  text: string;
  images?: ChatImage[];
  mentionFiles?: MentionFile[];
}) {
  const mentionProjects = useMentionProjects();
  const shown = displayProjectMentions(displayFileMentions(text, mentionFiles ?? []), mentionProjects);
  const parts = imageTextParts(shown, images ?? []);
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || open) return;
    // A short single line cannot overflow. Skip measuring it.
    if (shown.length < 60 && !shown.includes("\n")) {
      setOverflow(false);
      return;
    }
    return afterLayout(el, () => setOverflow(el.scrollHeight > el.clientHeight + 1));
  }, [shown, open]);
  if (!shown && !images?.length) return null;
  const clipped = Boolean(shown) && !open && overflow;
  return (
    <div className={`${bubbleClass} ml-auto w-max max-w-[min(100%,36rem)] min-w-0 px-3 py-2.5 text-left`}>
      {images?.length ? (
        <div className={text ? "mb-2" : undefined}>
          <PromptImages images={images} frame="attached" />
        </div>
      ) : null}
      {shown ? (
        <div className="relative">
          <div
            ref={body}
            className={`whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere] ${
              open ? "" : `${USER_MESSAGE_MAX} overflow-hidden`
            }`}
          >
            {parts.map((part, index) =>
              part.image ? (
                <ImageToken key={index} token={part.text} images={images} />
              ) : (
                <MentionText key={index} text={part.text} projects={mentionProjects} />
              ),
            )}
          </div>
          {clipped ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-panel to-transparent" />
          ) : null}
        </div>
      ) : null}
      {shown && (overflow || open) ? (
        <Button
          type="button"
          variant="link"
          onClick={() => setOpen((value) => !value)}
          className="mt-1 h-auto text-[11px]"
        >
          {open ? "Show less" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}

export const ActivityStatus = memo(function ActivityStatus({
  label,
  startedAt,
  stepAt,
}: {
  label: string;
  startedAt?: number;
  /** Epoch ms when the current step started. */
  stepAt?: number;
}) {
  const down = isProviderRetryStatus(label);
  return (
    <div className={`mb-3 flex items-center gap-1.5 text-[11px] ${down ? "text-warn" : "text-muted/55"}`} aria-live="polite">
      <span
        className={`size-2.5 shrink-0 animate-spin rounded-full border border-t-transparent ${
          down ? "border-warn/70" : "border-ink/35"
        }`}
        aria-hidden
      />
      <span>{label}</span>
      <StepElapsed startedAt={startedAt} stepAt={stepAt} />
    </div>
  );
});

export function DropImagesHint() {
  return (
    <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[inherit] bg-sidebar/80 text-[14px] text-ink">
      Drop files
    </div>
  );
}

type UserMessage = { text: string; images?: ChatImage[]; mentionFiles?: MentionFile[] };

/** The user message stays in flow. Once it scrolls away, a compact copy floats
 * over the rest of the turn, so its size never moves the transcript. */
const StickyTurnHeader = memo(function StickyTurnHeader(message: UserMessage) {
  return (
    <>
      <div className="pt-1">
        <UserBubble {...message} />
      </div>
      <PinnedPromptSlot>{(shown, leave) => <PinnedPrompt {...message} shown={shown} onJump={leave} />}</PinnedPromptSlot>
      <div className="h-5" aria-hidden />
    </>
  );
});

function PinnedPrompt({ text, images, mentionFiles, shown, onJump }: UserMessage & { shown: boolean; onJump: () => void }) {
  const mentionProjects = useMentionProjects();
  const full = displayProjectMentions(displayFileMentions(text, mentionFiles ?? []), mentionProjects).trim();
  const count = images?.length ?? 0;
  if (!full && !count) return null;
  const parts = imageTextParts(full, images ?? []);
  const preview = full ? full.slice(0, 240).replace(/\s+/g, " ") : count === 1 ? "Image" : "Images";
  return (
    <PinnedPromptCard shown={shown} preview={preview} images={count} onJump={onJump}>
      <div className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${full ? "" : "hidden"}`}>
        {parts.map((part, index) =>
          part.image ? (
            <ImageToken key={index} token={part.text} images={images} />
          ) : (
            <MentionText key={index} text={part.text} projects={mentionProjects} />
          ),
        )}
      </div>
      {count && images ? (
        <div className={full ? "pt-2.5 pb-1" : "pb-1"}>
          <PromptImages images={images} />
        </div>
      ) : null}
    </PinnedPromptCard>
  );
}

export function ChatTranscript({
  messages,
  streamText,
  streamReasoning: givenReasoning = "",
  thoughtSource,
  liveTools,
  busy,
  conversationId = "",
  mentionFiles = [],
  model = "",
  modelName = "",
  models,
  liveModel = "",
  scrollerRef,
  subagents = NO_AGENTS,
  subagentRuns,
  onOpenConversation,
  onChooseOption,
}: {
  messages: ChatMessage[];
  streamText: string;
  streamReasoning?: string;
  /** Live reasoning the thought row follows itself. Replaces `streamReasoning`. */
  thoughtSource?: ThoughtSource;
  liveTools: LiveToolInput[];
  busy: boolean;
  conversationId?: string;
  mentionFiles?: MentionFile[];
  /** Composer model. Used only for a reply that has not stored one, and for the open stream. */
  model?: string;
  /** Catalog name for `model`, such as "Grok 4.6". */
  modelName?: string;
  /** Catalog rows, so an older reply can show its own name after the composer changes. */
  models?: ModelNameList;
  /** Model id the open turn started with. Empty until a turn is running. */
  liveModel?: string;
  /** The chat scroller. Older rows mount only when this is near the top. */
  scrollerRef?: RefObject<HTMLDivElement | null>;
  /** Live subagents for this chat. A running row opens before its result is saved. */
  subagents?: SubagentRecord[];
  /** Latest tool and start time, keyed by subagent conversation id. */
  subagentRuns?: Readonly<Record<string, SubagentRun>>;
  onOpenConversation?: (id: string) => void;
  /** Sends the letter of a choice picked from a reply. Absent where choices can't be sent. */
  onChooseOption?: (letter: string) => void;
}) {
  // splitLiveTranscript parses messages once and returns the same settled turns
  // while only the stream changes, so SettledTurn does not rebuild per token.
  const [revealed, setRevealed] = useState(0);
  /** Rows mounted so far inside `limit`. The first frame mounts about a screenful. */
  const [fill, setFill] = useState(0);
  /** First mounted row. Rows added at the end grow the window instead of moving it. */
  const heldRef = useRef<{ top: HeldTop | null; rows: number }>({ top: null, rows: 0 });
  const revealingRef = useRef(false);
  /** The full list was committed from a scroll-up. Reveal one page after it paints. */
  const armRevealRef = useRef(false);
  const chatRef = useRef<string | null>(null);
  let fillRows = fill;
  let pages = revealed;
  if (chatRef.current !== conversationId) {
    // A running chat keeps the signature from the last time it was on screen.
    // Leaving that in place makes this open stagger every call that already finished.
    if (chatRef.current) forgetSeenToolSignature(chatRef.current);
    forgetSeenToolSignature(conversationId);
    chatRef.current = conversationId;
    revealingRef.current = false;
    armRevealRef.current = false;
    // Coming back to a place further up mounts the turns that were there.
    const anchor = scrollerRef ? chatAnchorFor(conversationId) : null;
    const saved = anchor?.limit ?? 0;
    const start = saved > TRANSCRIPT_PAGE_MESSAGES ? saved : 0;
    pages = start;
    if (revealed !== start) setRevealed(start);
    heldRef.current = { top: null, rows: 0 };
    fillRows = anchor || !scrollerRef ? Infinity : 0;
    if (fill !== fillRows) setFill(fillRows);
  }
  const limit = pages > 0 ? pages : TRANSCRIPT_PAGE_MESSAGES;
  const held = heldRef.current;
  const heldAt = held.top ? findHeldTop(messages, held.top) : -1;
  const budget = useMemo(() => rowBudgetKeeping(messages, limit, heldAt), [messages, limit, heldAt]);
  const layoutThought = () =>
    thoughtSource ? thoughtLayout(messages, budget, thoughtSource.get()) : givenReasoning;
  const streamReasoning = useSyncExternalStore(thoughtSource?.subscribe ?? noSubscription, layoutThought, layoutThought);
  // History above this page stays unparsed. A wider page parses only the new gap.
  const split = useMemo(
    () => splitLiveTranscript(messages, streamText, liveTools, streamReasoning, budget),
    [messages, streamText, liveTools, streamReasoning, budget],
  );
  const sharedRef = useRef<{ id: string; settled: TranscriptTurn[]; tail: TranscriptItem[] } | null>(null);
  const shared = useMemo(() => {
    const next = splitLiveTranscript(messages, "", [], "", budget);
    const prev = sharedRef.current;
    return shareTranscriptTurns(prev && prev.id === conversationId ? prev : next, next);
  }, [messages, budget, conversationId]);
  useLayoutEffect(() => {
    sharedRef.current = { id: conversationId, settled: shared.settled, tail: shared.tail };
  }, [shared, conversationId]);
  const sizes = useMemo(() => {
    const out = split.settled.map((turn) => (turn.user ? 1 : 0) + turn.rest.length);
    if (split.tail.length) out.push(split.tail.length);
    return out;
  }, [split]);
  const rowCount = sizes.reduce((sum, size) => sum + size, 0);
  const starts = transcriptTurnStarts(messages, budget);
  let mounted = held.top && heldAt >= 0 ? heldRows(held.top, heldAt, starts, sizes) : -1;
  let grown = held.top && mounted > 0 ? Math.max(0, mounted - held.top.base) : 0;
  // Nobody sees rows far above a view that follows the end.
  const trim = grown > HELD_GROWTH && Boolean(chatScrollerFor(scrollerRef?.current)?.following());
  if (mounted < 0 || trim) {
    if (fillRows === Infinity || trim) mounted = limit;
    else if (held.rows) mounted = Math.min(limit, held.rows);
    else mounted = rowCount > 0 ? rowsForHeight(shared.settled, split.tail, 0, FIRST_PAINT_PX, limit) : limit;
    held.top = holdTop(messages, starts, sizes, mounted);
    grown = 0;
  }
  if (held.top) held.rows = mounted;
  const visible = useMemo(() => {
    const view = visibleTranscriptEnd(shared.settled, split.tail, mounted);
    if (shared.swap.size) view.tail = view.tail.map((item) => shared.swap.get(item) ?? item);
    return view;
  }, [split, shared, mounted]);
  const runningOpenIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agent of subagents) {
      if (agent.status === "running" && agent.id) ids.add(agent.id);
    }
    return ids.size ? ids : NO_OPEN_IDS;
  }, [subagents]);
  const cap = limit + grown;
  const filling = fillRows !== Infinity && mounted < cap && visible.hidden;
  const fillMore = (px = FILL_STEP_PX) => {
    if (revealingRef.current) return;
    revealingRef.current = true;
    const next = rowsForHeight(shared.settled, split.tail, mounted, px, cap);
    const top = holdTop(messages, starts, sizes, next);
    if (top) top.base = next - grown;
    heldRef.current = { top, rows: Math.min(limit, next - grown) };
    chatScrollerFor(scrollerRef?.current)?.beforeOlder();
    setFill(next >= cap ? Infinity : next);
    if (next === fill) revealingRef.current = false;
  };
  const fillMoreRef = useRef(fillMore);
  fillMoreRef.current = fillMore;
  const revealOnePage = () => {
    if (filling) {
      fillMore(FILL_STEP_PX * 2);
      return;
    }
    // Parsed rows stop at this page. Older messages still count, or the window never grows.
    const current = Math.max(TRANSCRIPT_PAGE_MESSAGES, mounted);
    const length = split.moreAbove ? current + TRANSCRIPT_PAGE_MESSAGES : rowCount;
    const next = nextTranscriptLimit(length, current);
    if (next <= current || revealingRef.current) return;
    revealingRef.current = true;
    const reach = split.moreAbove ? Math.max(next, limit, budget + TRANSCRIPT_PAGE_MESSAGES) : Math.max(next, limit);
    const wider = splitLiveTranscript(messages, streamText, liveTools, streamReasoning, reach);
    const widerSizes = wider.settled.map((turn) => (turn.user ? 1 : 0) + turn.rest.length);
    if (wider.tail.length) widerSizes.push(wider.tail.length);
    heldRef.current = { top: holdTop(messages, transcriptTurnStarts(messages, reach), widerSizes, next), rows: next };
    if (fill !== Infinity) setFill(Infinity);
    chatScrollerFor(scrollerRef?.current)?.beforeOlder();
    setRevealed(Math.max(next, limit + 1));
  };
  const hasOlder = visible.hidden || split.moreAbove;
  const revealRef = useRef(revealOnePage);
  revealRef.current = revealOnePage;
  const requestOlderRef = useRef(revealOnePage);
  requestOlderRef.current = () => {
    if (revealingRef.current) return;
    const control = chatScrollerFor(scrollerRef?.current);
    if (filling) {
      if (control?.readerWantsOlder(olderReach(scrollerRef?.current))) fillMore(FILL_STEP_PX * 2);
      return;
    }
    if (!control?.readerWantsOlder()) return;
    const deferred = Boolean(conversationId) && hasDeferredTranscript(conversationId);
    if (!deferred && !hasOlder) return;
    control.beforeOlder();
    if (deferred && commitDeferredTranscript(conversationId)) {
      armRevealRef.current = true;
    } else if (hasOlder) revealOnePage();
    else control.afterOlder();
  };
  useEffect(() => {
    const el = scrollerRef?.current;
    if (!el) return;
    const request = () => {
      if (el.scrollTop <= olderReach(el)) requestOlderRef.current();
    };
    // A timer lets the scroller's own listener see this scroll first.
    let timer = 0;
    const onScroll = () => {
      if (timer || el.scrollTop > olderReach(el)) return;
      timer = window.setTimeout(() => {
        timer = 0;
        request();
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener(CHAT_OLDER_EVENT, request);
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener(CHAT_OLDER_EVENT, request);
    };
  }, [scrollerRef, conversationId]);
  useLayoutEffect(() => {
    revealingRef.current = false;
    const el = scrollerRef?.current;
    if (!el) return;
    // Enough to mount these rows again when the chat is reopened.
    noteChatLimit(el, Math.max(limit, mounted, budget), hasOlder);
    if (armRevealRef.current) {
      armRevealRef.current = false;
      if (hasOlder) revealOnePage();
    }
    if (!revealingRef.current) chatScrollerFor(el)?.afterOlder();
    if (!hasOlder) return;
    if (filling) {
      // The guess came up short. Fill the view before it paints.
      if (scrollerNeedsOlderPage(el, true)) {
        fillMoreRef.current();
        return;
      }
      // Mount older rows a step at a time until there is room to scroll up.
      let timer = 0;
      const step = () => {
        timer = 0;
        if (revealingRef.current || el.clientHeight <= 0) return;
        const control = chatScrollerFor(el);
        const reach = olderReach(el);
        if (control?.anchorMissing()) fillMoreRef.current(Infinity);
        else if (el.scrollTop >= reach) return;
        else if (control?.following() || control?.readerWantsOlder(reach)) fillMoreRef.current();
        else timer = window.setTimeout(step, FILL_GAP_MS * 4);
      };
      timer = window.setTimeout(step, FILL_GAP_MS);
      // A hidden pane gets its size later.
      const stop = el.clientHeight <= 0 && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
        if (!timer) timer = window.setTimeout(step, FILL_GAP_MS);
      }) : null;
      stop?.observe(el);
      return () => {
        window.clearTimeout(timer);
        stop?.disconnect();
      };
    }
    // Turns get their real size only once painted. Measuring before that
    // loaded page after page that was not needed.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (revealingRef.current) return;
        if (chatScrollerFor(el)?.anchorMissing() || scrollerNeedsOlderPage(el, true)) revealRef.current();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollerRef, messages, hasOlder, limit, mounted, filling, conversationId]);
  const streamingModel = visibleReplyModel(liveModel, model, true);
  const streamingName = markName(streamingModel, liveModel, model, modelName, models);
  const choice = useMemo(() => {
    if (busy || streamText.trim() || !onChooseOption) return null;
    return letteredChoice(concludingAssistantText(visible.tail));
  }, [busy, streamText, onChooseOption, visible.tail]);
  const showTail = visible.tail.length > 0;
  const tailKeyStart = split.tail.length - visible.tail.length;
  // The prompt stays above a partly mounted turn, so it can still be pinned.
  const first = split.tail[0];
  const cutPrompt = filling && tailKeyStart > 0 && first?.kind === "user" ? (shared.swap.get(first) ?? first) : undefined;
  return (
    <>
      {visible.settled.map((turn, i) => (
        <SettledTurn
          key={`${conversationId}:turn:${visible.settled.length - i}`}
          turn={turn}
          mentionFiles={mentionFiles}
          conversationId={conversationId}
          model={model}
          modelName={modelName}
          models={models}
          runningOpenIds={runningOpenIds}
          subagentRuns={subagentRuns}
          onOpenConversation={onOpenConversation}
        />
      ))}
      {showTail ? (
        <LiveTail
          items={visible.tail}
          cutPrompt={cutPrompt}
          thoughtSource={thoughtSource}
          keyStart={tailKeyStart}
          busy={busy}
          mentionFiles={mentionFiles}
          conversationId={conversationId}
          model={streamingModel}
          modelName={streamingName}
          models={models}
          subagents={subagents}
          runningOpenIds={runningOpenIds}
          subagentRuns={subagentRuns}
          onOpenConversation={onOpenConversation}
          choice={choice}
          onChooseOption={onChooseOption}
        />
      ) : null}
      <EarlySubagentCards
        items={filling ? split.tail : showTail ? visible.tail : []}
        subagents={subagents}
        runningOpenIds={runningOpenIds}
        subagentRuns={subagentRuns}
        model={streamingModel}
        modelName={streamingName}
        onOpenConversation={onOpenConversation}
      />
    </>
  );
}

/** Distance from the top at which more of the first page mounts. */
function olderReach(el: HTMLElement | null | undefined): number {
  return Math.max(CHAT_NEAR_BOTTOM_PX, (el?.clientHeight ?? 0) * FILL_AHEAD);
}

const SettledTurn = memo(function SettledTurn({
  turn,
  mentionFiles,
  conversationId,
  model,
  modelName,
  models,
  subagents = [],
  runningOpenIds,
  subagentRuns,
  onOpenConversation,
}: {
  turn: TranscriptTurn;
  mentionFiles?: MentionFile[];
  conversationId?: string;
  model?: string;
  modelName?: string;
  models?: ModelNameList;
  subagents?: SubagentRecord[];
  runningOpenIds?: ReadonlySet<string>;
  subagentRuns?: Readonly<Record<string, SubagentRun>>;
  onOpenConversation?: (id: string) => void;
}) {
  return (
    <div data-chat-settled="" className="[content-visibility:auto] [contain-intrinsic-size:auto_96px]">
      <TranscriptTurn
        turn={turn}
        mentionFiles={mentionFiles}
        conversationId={conversationId}
        model={model}
        modelName={modelName}
        models={models}
        subagents={subagents}
        runningOpenIds={runningOpenIds}
        subagentRuns={subagentRuns}
        onOpenConversation={onOpenConversation}
      />
    </div>
  );
});

/** Owns the `openIds` array, so a token elsewhere in the turn leaves this trail alone. */
const TrailRow = memo(function TrailRow({
  item,
  subagents,
  ...rest
}: Omit<ComponentProps<typeof ToolTrail>, "labels" | "files" | "details" | "commands" | "openIds"> & {
  item: Extract<TranscriptItem, { kind: "tools" }>;
  subagents: SubagentRecord[];
}) {
  const openIds = useMemo(
    () => item.labels.map((label, index) => subagentOpenId(label, item.opens?.[index] ?? "", item.callIds[index] ?? "", subagents)),
    [item, subagents],
  );
  return <ToolTrail labels={item.labels} files={item.files} details={item.details} commands={item.commands} openIds={openIds} {...rest} />;
});

/** Agents that have started but whose tool call is not in the transcript yet. */
function EarlySubagentCards({
  items,
  subagents,
  runningOpenIds,
  subagentRuns,
  model,
  modelName,
  onOpenConversation,
}: {
  items: TranscriptItem[];
  subagents: SubagentRecord[];
  runningOpenIds?: ReadonlySet<string>;
  subagentRuns?: Readonly<Record<string, SubagentRun>>;
  model: string;
  modelName: string;
  onOpenConversation?: (id: string) => void;
}) {
  const shown = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tools") continue;
    for (const id of item.callIds) {
      if (id) shown.add(id);
    }
  }
  const pending = subagents.filter((agent) => agent.callId && !shown.has(agent.callId) && agent.status !== "error");
  if (!pending.length) return null;
  return (
    <ToolTrail
      labels={pending.map((agent) => (agent.description.trim() ? `Subagent: ${agent.description.trim()}` : "Subagent"))}
      openIds={pending.map((agent) => agent.id)}
      live={false}
      model={model}
      modelName={modelName}
      runningOpenIds={runningOpenIds}
      runs={subagentRuns}
      onOpen={onOpenConversation}
    />
  );
}

function LiveTail({
  items,
  cutPrompt,
  thoughtSource,
  keyStart = 0,
  busy,
  mentionFiles,
  conversationId,
  model,
  modelName,
  models,
  subagents = [],
  runningOpenIds,
  subagentRuns,
  onOpenConversation,
  choice = null,
  onChooseOption,
}: {
  items: TranscriptItem[];
  /** Prompt of a turn whose first rows are not mounted yet. */
  cutPrompt?: TranscriptItem;
  thoughtSource?: ThoughtSource;
  /** Index of `items[0]` in the full open turn, so keys stay put as older rows mount. */
  keyStart?: number;
  busy: boolean;
  mentionFiles?: MentionFile[];
  conversationId?: string;
  model?: string;
  modelName?: string;
  models?: ModelNameList;
  subagents?: SubagentRecord[];
  runningOpenIds?: ReadonlySet<string>;
  subagentRuns?: Readonly<Record<string, SubagentRun>>;
  onOpenConversation?: (id: string) => void;
  choice?: LetteredChoice | null;
  onChooseOption?: (letter: string) => void;
}) {
  const head = items[0];
  const hasUser = head?.kind === "user";
  const prompt = cutPrompt?.kind === "user" ? cutPrompt : undefined;
  const turn: TranscriptTurn = {
    user: hasUser ? head : prompt,
    rest: (hasUser ? items.slice(1) : items) as TranscriptTurn["rest"],
  };
  const last = items[items.length - 1];
  const liveIndex = busy && last?.kind === "tools" ? items.length - 1 + (prompt ? 1 : 0) : -1;
  return (
    <TranscriptTurn
      turn={turn}
      restKeyStart={keyStart + (hasUser ? 1 : 0)}
      cut={Boolean(prompt)}
      liveIndex={liveIndex}
      mentionFiles={mentionFiles}
      conversationId={conversationId}
      model={model}
      modelName={modelName}
      models={models}
      liveFallback={busy}
      thoughtSource={thoughtSource}
      subagents={subagents}
      runningOpenIds={runningOpenIds}
      subagentRuns={subagentRuns}
      onOpenConversation={onOpenConversation}
      choice={choice}
      onChooseOption={onChooseOption}
    />
  );
}

export function PendingUserMessage({
  text,
  images,
  editing,
  onEdit,
  onSave,
  onCancel,
  onRemove,
  mentionFiles,
}: {
  text: string;
  images?: ChatImage[];
  editing: boolean;
  onEdit: () => void;
  onSave: (text: string) => void;
  onCancel: () => void;
  onRemove: () => void;
  mentionFiles?: MentionFile[];
}) {
  const [draft, setDraft] = useState(text);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) return;
    setDraft(text);
    area.current?.focus();
  }, [editing, text]);
  const canSave = Boolean(draft.trim() || images?.length);

  return (
    <div className={`mb-4 ${editing ? "" : "opacity-60"}`}>
      <div className="mb-1 flex items-center justify-end gap-2">
        <span className="text-[11px] font-medium text-muted/70">{editing ? "Editing" : "Pending"}</span>
        <div className="flex items-center gap-0.5">
          {editing ? null : (
            <IconButton label="Edit pending message" title="Edit" size="sm" onClick={onEdit}>
              <Symbol name="pencil" className="size-2.5" />
            </IconButton>
          )}
          <IconButton label="Remove pending message" title="Remove" size="sm" onClick={onRemove}>
            <Symbol name="xmark" className="size-2.5" />
          </IconButton>
        </div>
      </div>
      {editing ? (
        <div className={`${bubbleClass} ml-auto w-full max-w-[min(100%,36rem)] px-3 py-2.5 text-left`}>
          {images?.length ? (
            <div className="mb-2">
              <PromptImages images={images} />
            </div>
          ) : null}
          <textarea
            ref={area}
            value={draft}
            rows={1}
            aria-label="Edit pending message"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onCancel();
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (canSave) onSave(draft);
              }
            }}
            className="block w-full resize-none bg-transparent text-[13px] leading-relaxed outline-none"
          />
          <div className="mt-2 flex gap-2">
            <Button type="button" size="sm" variant="primary" disabled={!canSave} onClick={() => onSave(draft)}>
              Save
            </Button>
            <Button type="button" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <UserBubble text={text} images={images} mentionFiles={mentionFiles} />
      )}
    </div>
  );
}

function TranscriptTurn({
  turn,
  restKeyStart = 0,
  cut = false,
  liveIndex = -1,
  mentionFiles,
  conversationId,
  model = "",
  modelName = "",
  models,
  liveFallback = false,
  thoughtSource,
  subagents = NO_AGENTS,
  runningOpenIds,
  subagentRuns,
  onOpenConversation,
  choice = null,
  onChooseOption,
}: {
  turn: TranscriptTurn;
  /** Stable key for `rest[0]`. Older rows prepend above this without renumbering it. */
  restKeyStart?: number;
  cut?: boolean;
  /** Index of the streaming tool row, or -1 when nothing in this turn is live. */
  liveIndex?: number;
  mentionFiles?: MentionFile[];
  conversationId?: string;
  model?: string;
  modelName?: string;
  models?: ModelNameList;
  /** The composer may label only the reply that is still being written. */
  liveFallback?: boolean;
  thoughtSource?: ThoughtSource;
  subagents?: SubagentRecord[];
  runningOpenIds?: ReadonlySet<string>;
  subagentRuns?: Readonly<Record<string, SubagentRun>>;
  onOpenConversation?: (id: string) => void;
  /** Set only on the open turn, and only for its concluding reply. */
  choice?: LetteredChoice | null;
  onChooseOption?: (letter: string) => void;
}) {
  const userOffset = turn.user ? 1 : 0;
  const finalReply = finalAssistantIndex(turn.rest);
  const storedModel = turnStoredModel(turn.rest);
  const trailModel = visibleReplyModel(storedModel, model, false);
  const trailName = markName(trailModel, storedModel, model, modelName, models);
  return (
    <div className="mb-4" data-chat-turn={turn.user ? anchorPrompt(turn.user.content) || "(image)" : ""} data-chat-cut={cut ? "" : undefined}>
      {turn.user ? (
        <StickyTurnHeader text={turn.user.content} images={turn.user.images} mentionFiles={mentionFiles} />
      ) : null}
      {turn.rest.map((item, i) => {
        const index = userOffset + i;
        const rowKey = restKeyStart + i;
        const last = i === turn.rest.length - 1;
        if (item.kind === "thinking") {
          return <ThinkingTrace key={rowKey} text={item.content} live={item.live} source={item.live ? thoughtSource : undefined} />;
        }
        if (item.kind === "tools") {
          const live = liveIndex === index;
          const shots = item.shots?.length ? item.shots : null;
          return (
            // Shots in the open turn stay laid out. Toggling containment as
            // each step starts and ends would make them jump.
            <div
              key={rowKey}
              className={live || (shots && liveFallback) ? undefined : "[content-visibility:auto] [contain-intrinsic-size:auto_64px]"}
              style={shots && !liveFallback ? { containIntrinsicSize: `auto ${shotsHeight(shots, loadScreenshotSize()) + 48}px` } : undefined}
            >
              <TrailRow
                item={item}
                subagents={subagents}
                live={live}
                conversationId={conversationId}
                model={trailModel}
                modelName={trailName}
                runningOpenIds={runningOpenIds}
                runs={subagentRuns}
                onOpen={onOpenConversation}
              />
              {shots ? (
                <div className="mt-2 mb-4">
                  <PromptImages images={shots} info={item.shotInfo} frame="page" />
                </div>
              ) : null}
              {!live && (typeof item.durationMs === "number" || item.finishedAt) ? (
                <FinishedLine durationMs={item.durationMs} finishedAt={item.finishedAt} />
              ) : null}
            </div>
          );
        }
        if (item.kind === "compaction") {
          return (
            <div key={rowKey} className="mb-4 flex items-center gap-2 text-[11px] text-muted/70">
              <span className="h-px min-w-4 flex-1 bg-line/70" />
              <span>Conversation compacted</span>
              <span className="h-px min-w-4 flex-1 bg-line/70" />
            </div>
          );
        }
        if (item.kind === "error") {
          return (
            <p
              key={rowKey}
              className={`text-[13px] leading-relaxed text-err [overflow-wrap:anywhere] ${last ? "" : "mb-4"}`}
            >
              {item.content}
            </p>
          );
        }
        const unfinished =
          item.kind === "assistant" && typeof item.durationMs !== "number" && !item.finishedAt;
        const liveLabel = liveFallback && i === finalReply && unfinished;
        const replyId = visibleReplyModel(item.kind === "assistant" ? item.model : "", model, liveLabel);
        const showChoice = Boolean(choice) && i === finalReply;
        const body = showChoice && choice ? choice.lead : item.content;
        return (
          <div
            key={rowKey}
            className={`[content-visibility:auto] [contain-intrinsic-size:auto_48px] ${last ? "" : "mb-4"}`}
          >
            {i === finalReply ? (
              <div className="mb-1">
                <ModelMark
                  model={replyId}
                  name={markName(
                    replyId,
                    item.kind === "assistant" ? (item.model ?? "") : "",
                    model,
                    modelName,
                    models,
                  )}
                />
              </div>
            ) : null}
            {body.trim() ? <ChatMarkdown text={body} /> : null}
            {showChoice && choice && onChooseOption ? (
              <OptionSelector options={choice.options} onChoose={onChooseOption} />
            ) : null}
            {typeof item.durationMs === "number" || item.finishedAt ? (
              <FinishedLine durationMs={item.durationMs} finishedAt={item.finishedAt} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
