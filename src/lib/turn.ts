import { isSameProject } from "./all-projects.ts";
import { pendingAsk } from "./captain.ts";
import { contextWindowChoices, resolveContextWindow } from "./context.ts";
import { TURN_FAILURE_PREFIX, type ChatImage, type ChatMessage, type ConversationActivity } from "./core.ts";
import { parsePermissionMode } from "./permission.ts";
import { defaultEffortFor, nearestEffortFor } from "./provider.ts";
import { openAssistant } from "./turn-stream.ts";

export { commitPartialReply, messagesShowStream, replyCoversStream } from "./turn-stream.ts";

export const SKIPPED_STOPPED = "Skipped: stopped.";
export { TURN_FAILURE_PREFIX };

const PROVIDER_RETRY_PREFIX = "The model is unavailable.";

/** Shown while the turn waits out a provider outage. `retry` is 1 on the first try. */
export function providerRetryStatus(retry: number): string {
  const count = Math.max(1, Math.floor(retry));
  return `${PROVIDER_RETRY_PREFIX} Retry ${count}…`;
}

export function isProviderRetryStatus(label: string): boolean {
  return label.trim().startsWith(PROVIDER_RETRY_PREFIX);
}

/** Blank clears the wait label and the chat goes back to Thinking. */
export function activityFromTurnStatus(text: string | null | undefined): ConversationActivity | null {
  const label = (text ?? "").trim();
  if (!label) return null;
  return { kind: "tool", label };
}

export function turnFailureMessage(error: string): ChatMessage {
  const text = error.trim() || "xAI request failed.";
  return {
    role: "assistant",
    content: `${TURN_FAILURE_PREFIX}${text}`,
    error: true,
  };
}

export function isTurnFailureMessage(msg: ChatMessage): boolean {
  return Boolean(msg.error) || String(msg.content ?? "").startsWith(TURN_FAILURE_PREFIX);
}

/** A finished reply the user has not opened yet. Failures and stops do not count. */
export function markUnseenFinished(
  ids: ReadonlySet<string>,
  id: string,
  opts: { aborted: boolean; failed: boolean; looking: boolean; queued: boolean },
): ReadonlySet<string> {
  if (!id || opts.aborted || opts.failed || opts.looking || opts.queued || ids.has(id)) return ids;
  const next = new Set(ids);
  next.add(id);
  return next;
}

export function clearUnseenFinished(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!id || !ids.has(id)) return ids;
  const next = new Set(ids);
  next.delete(id);
  return next;
}

export const EMPTY_COMPLETION_MESSAGE = "Grok returned an empty reply.";

export function isEmptyCompletion(text: string, toolCalls: { length: number }): boolean {
  return !(text || "").trim() && toolCalls.length === 0;
}

export const UNFINISHED_TOOL = "Error: the command did not finish.";

/**
 * Every assistant tool call needs a tool result or the next request is invalid and the turn looks finished.
 * A captain's open question is the exception: the turn records the next message as its result.
 */
export function closeDanglingToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set<string>();
  const ask = pendingAsk(messages);
  if (ask) answered.add(ask.id);
  for (const msg of messages) {
    if (msg.role === "tool" && msg.tool_call_id) answered.add(msg.tool_call_id);
  }
  const missing: ChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const call of msg.tool_calls ?? []) {
      if (!call.id || answered.has(call.id)) continue;
      missing.push({ role: "tool", tool_call_id: call.id, content: UNFINISHED_TOOL });
      answered.add(call.id);
    }
  }
  return missing.length ? [...messages, ...missing] : messages;
}

export function turnAppliesToChat(turnId: string, visibleId: string): boolean {
  return Boolean(turnId) && turnId === visibleId;
}

export function liveTurnMessages(input: {
  workspace: string;
  conversationId: string;
  runningWorkspace: string;
  runningId: string;
  live: ChatMessage[] | null;
  liveByChat?: ReadonlyMap<string, { messages: ChatMessage[] }> | null;
}): ChatMessage[] | null {
  const fromChat = input.conversationId ? input.liveByChat?.get(input.conversationId)?.messages : undefined;
  // The map is already per conversation. Another project's foreground turn must not drop it.
  // An empty list is the follow socket opening before the saved transcript arrives.
  // It is not a transcript, and painting it hides the chat.
  if (fromChat && fromChat.length > 0) return fromChat;
  if (!input.live || !input.conversationId || input.conversationId !== input.runningId) return null;
  if (!isSameProject(input.runningWorkspace, input.workspace)) return null;
  return input.live;
}

/**
 * A hosted turn shows the prompt immediately, then the server sends the saved
 * transcript only when the turn finishes. A list that comes back while the
 * first prompt is still running does not contain that chat yet. Opening the
 * newest saved chat then paints the previous conversation over the one the
 * user just sent. The chat on screen wins until that list includes it.
 */
export function hostedChatToOpen(input: {
  currentId: string;
  currentInRows: boolean;
  preferredId: string;
}): string {
  if (input.currentId && !input.currentInRows) return input.currentId;
  return input.preferredId;
}

/**
 * Which chat a list reload should leave on screen.
 * An archived or deleted row is not it, even when that transcript is already painted.
 * A chat the list has not caught up with stays, so a reload cannot open an older one over it.
 */
export function chatKeptAfterReload(input: {
  currentId: string;
  rows: readonly { id: string; archived?: boolean }[];
  preferredId: string;
  painted: boolean;
  hosted: boolean;
  deleted?: boolean;
}): { want: string; keep: boolean } {
  const preferredLive = input.rows.some((row) => row.id === input.preferredId && row.archived !== true)
    ? input.preferredId
    : "";
  if (input.deleted || !input.currentId) return { want: preferredLive, keep: false };
  const current = input.rows.find((row) => row.id === input.currentId);
  if (current?.archived === true) {
    return { want: preferredLive === input.currentId ? "" : preferredLive, keep: false };
  }
  const currentLive = Boolean(current);
  if (input.hosted) {
    const want = hostedChatToOpen({
      currentId: input.currentId,
      currentInRows: currentLive,
      preferredId: preferredLive,
    });
    if (currentLive) return { want: input.currentId, keep: input.painted };
    return { want, keep: true };
  }
  if (currentLive) return { want: input.currentId, keep: input.painted };
  return { want: input.currentId, keep: true };
}

/**
 * The server copy of a hosted chat can be older than the prompt already on
 * screen. Status frames do not carry messages, and a stopped turn may save
 * only the first prompt. Keep the transcript that has the newer prompt.
 * A longer tool save must not drop the concluding reply the other list already has.
 * That save is what gets written back, so a restart would miss the answer too.
 */
export function mergeHostedTranscript(shown: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (shown === incoming) return shown;
  if (incoming.length === 0) return shown;
  if (shown.length === 0) return incoming;
  if (isEmptyLivePlaceholder(shown)) return incoming;
  if (isEmptyLivePlaceholder(incoming)) return shown;
  const shownPrompts = promptCount(shown);
  const incomingPrompts = promptCount(incoming);
  if (shownPrompts > incomingPrompts) return shown;
  if (incomingPrompts > shownPrompts) return incoming;
  const base = incoming.length >= shown.length ? incoming : shown;
  const extra = base === incoming ? shown : incoming;
  return attachPlainReply(base, extra);
}

/**
 * `mergeHostedTranscript` for a reread of a chat that is already painted.
 * Rows that did not change keep their object, and a reread that changes nothing
 * returns `shown`, so the transcript is not built and laid out again.
 */
export function refreshTranscript(shown: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const merged = mergeHostedTranscript(shown, incoming);
  if (merged === shown || !shown.length) return merged;
  let changed = merged.length !== shown.length;
  const rows = merged.map((row, index) => {
    const kept = shown[index];
    if (kept && row && (kept === row || sameTranscriptRow(kept, row))) {
      if (kept === row) return kept;
      const next = copyOneSidedRowFields(kept, row);
      if (next !== kept) changed = true;
      return next;
    }
    changed = true;
    return row;
  });
  return changed ? rows : shown;
}

/** The last stored rows are the ones this transcript ends on. */
export function transcriptEndsWith(shown: ChatMessage[], tail: ChatMessage[]): boolean {
  if (!tail.length || tail.length > shown.length) return false;
  return rangeEquals(tail, shown, shown.length - tail.length);
}

/**
 * A suffix save carries only the new rows. Splice them onto the painted prefix
 * so a short snapshot cannot replace the reply already on screen.
 * `fromIndex` 0 is a full transcript (a compaction fold).
 */
export function mergeSavedTranscript(
  shown: ChatMessage[],
  incoming: ChatMessage[],
  fromIndex?: number | null,
): ChatMessage[] {
  if (incoming.length === 0) return shown;
  const from = Math.floor(fromIndex ?? 0);
  if (!Number.isFinite(from) || from <= 0) return mergeHostedTranscript(shown, incoming);
  // Counted on the full stored transcript. A painted tail is shorter, so this
  // index is not a cut in the list on screen. Slicing at it repeats the prompt.
  // The same repeat happens when the index lands inside a tail whose prefix
  // already ends on the new prompt. Align at that painted head instead of
  // appending the whole suffix: a tool row before the reply is an insert.
  const paintedPrefix = from >= shown.length ? shown : shown.slice(0, from);
  const headOverlap = suffixPrefixOverlap(paintedPrefix, incoming);
  if (from >= shown.length || headOverlap > 0) {
    if (headOverlap > 0) return mergeAtPaintedHead(shown, incoming, paintedPrefix.length - headOverlap);
    const extra = incoming.slice(suffixPrefixOverlap(shown, incoming));
    if (extra.length === 0) return shown;
    return mergeHostedTranscript(shown, shown.concat(extra));
  }
  const prefix = shown.slice(0, from);
  // Saved rows line up with the painted tail. A match keeps that paint,
  // including image urls the save never stored.
  return mergeHostedTranscript(shown, prefix.concat(keepPaintedSlice(shown.slice(from), incoming)));
}

/**
 * The painted prefix already ends on the incoming head. Walk from that
 * overlap (`paintedPrefix.length - headOverlap`). Do not search backward for
 * another copy of `incoming[0]`: a repeated prompt would be replayed.
 * A matching row stays the one on screen. A saved row the paint does not have
 * yet (a tool result before the reply) is inserted. The rest of the paint stays.
 */
function mergeAtPaintedHead(shown: ChatMessage[], incoming: ChatMessage[], start: number): ChatMessage[] {
  const out = shown.slice(0, start);
  let shownIndex = start;
  let incomingIndex = 0;
  while (incomingIndex < incoming.length) {
    const saved = incoming[incomingIndex];
    const painted = shown[shownIndex];
    if (saved && painted && sameTranscriptRow(painted, saved)) {
      out.push(painted);
      shownIndex += 1;
      incomingIndex += 1;
      continue;
    }
    if (saved) out.push(saved);
    incomingIndex += 1;
  }
  while (shownIndex < shown.length) {
    const painted = shown[shownIndex];
    if (painted) out.push(painted);
    shownIndex += 1;
  }
  return out;
}

/** A blank row painted before the disk read is not a newer transcript. */
function isEmptyLivePlaceholder(messages: ChatMessage[]): boolean {
  if (messages.length === 0) return true;
  return messages.every((message) => {
    if (!message) return true;
    if (String(message.content ?? "").trim()) return false;
    if (String(message.reasoning ?? "").trim()) return false;
    if ((message.tool_calls?.length ?? 0) > 0) return false;
    if ((message.images?.length ?? 0) > 0) return false;
    if (message.tool_call_id) return false;
    return true;
  });
}

/**
 * A disk read must not replace a prompt the open turn already painted.
 * No live rows: the disk list stands. An empty placeholder is not a newer
 * transcript. When the live list has rows, keep the one with the newer prompt.
 */
export function transcriptKeepingLiveTurn(
  disk: ChatMessage[],
  live: ChatMessage[] | null | undefined,
  turnLive: boolean,
): ChatMessage[] | null {
  if (!turnLive || !live?.length || isEmptyLivePlaceholder(live)) return disk;
  return mergeHostedTranscript(live, disk);
}

/**
 * The transcript to paint when a turn finishes.
 * A saved copy can hold the reply in the same number of messages the live list
 * already has. A longer live list can be the tool rows only. Length then kept
 * that list, the reply was never painted, and the next save stored the gap.
 */
export function mergeFinishedTranscript(live: ChatMessage[], stored: ChatMessage[]): ChatMessage[] {
  if (!stored.length) return live;
  if (!live.length) return stored;
  const chosen = preferFinishedTranscript(live, stored);
  const other = chosen === stored ? live : stored;
  return attachPlainReply(chosen, other);
}

function promptCount(messages: ChatMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (message?.role === "user") count += 1;
  }
  return count;
}

const QUIET_TOOLS = new Set(["todo_write", "enter_plan_mode", "exit_plan_mode"]);

function hasVisibleToolCall(message: ChatMessage): boolean {
  return (message.tool_calls ?? []).some((call) => !QUIET_TOOLS.has(call.name));
}

type PlainReply = {
  index: number;
  content: string;
  message: ChatMessage;
};

function hasOnlyQuietTools(message: ChatMessage): boolean {
  const calls = message.tool_calls ?? [];
  return calls.length > 0 && calls.every((call) => QUIET_TOOLS.has(call.name));
}

/**
 * The answer that ends the turn.
 * Tool rows after it still count: a late result can be appended behind the text.
 * Narration that called a tool is not the answer. Neither is a reasoning-only
 * row or a quiet todo/plan update: those used to occupy this slot and the real
 * reply was then dropped when the turn sealed.
 */
function plainReply(messages: ChatMessage[]): PlainReply | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === "user") return null;
    if (message.role === "tool") continue;
    if (message.role !== "assistant" || message.error) continue;
    if (hasVisibleToolCall(message)) return null;
    if (hasOnlyQuietTools(message)) continue;
    const content = String(message.content ?? "").trim();
    if (!content) {
      // Reasoning with no text is not the answer. An empty row still ends the walk.
      if (String(message.reasoning ?? "").trim()) continue;
      return null;
    }
    return { index: i, content, message };
  }
  return null;
}

/**
 * A painted tail matches inside the stored transcript after a deferred prefix.
 * Returning that window keeps the scroll. An adjacent copy of the prompt is
 * the save applied twice; the database has one.
 */
function deferredTail(live: ChatMessage[], stored: ChatMessage[]): ChatMessage[] | null {
  const painted = alignedTail(live, stored, false);
  if (painted) return painted;
  const deduped = withoutAdjacentDuplicatePrompt(live);
  if (deduped.length === live.length) return null;
  return alignedTail(deduped, stored, true);
}

function alignedTail(rows: ChatMessage[], stored: ChatMessage[], collapsed: boolean): ChatMessage[] | null {
  if (!rows.length || rows.length > stored.length) return null;
  const start = findTailStart(rows, stored);
  if (start === null || (start === 0 && !collapsed)) return null;
  const rest = stored.slice(start + rows.length);
  return rest.length ? rows.concat(rest) : rows;
}

function findTailStart(rows: ChatMessage[], stored: ChatMessage[]): number | null {
  for (let start = stored.length - rows.length; start >= 0; start--) {
    if (rangeEquals(rows, stored, start)) return start;
  }
  return null;
}

function rangeEquals(rows: ChatMessage[], stored: ChatMessage[], start: number, count = rows.length): boolean {
  for (let i = 0; i < count; i++) {
    const left = rows[i];
    const right = stored[start + i];
    if (!left || !right || !sameTranscriptRow(left, right)) return false;
  }
  return true;
}

function suffixPrefixOverlap(shown: ChatMessage[], incoming: ChatMessage[]): number {
  const max = Math.min(shown.length, incoming.length);
  for (let size = max; size > 0; size--) {
    if (rangeEquals(incoming, shown, shown.length - size, size)) return size;
  }
  return 0;
}

function withoutAdjacentDuplicatePrompt(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && message?.role === "user" && sameTranscriptRow(prev, message)) continue;
    if (message) out.push(message);
  }
  return out.length === messages.length ? messages : out;
}

const ONE_SIDED_ROW_FIELDS = ["model", "reasoning", "thinking", "reasoning_items"] as const;

function sameTranscriptRow(left: ChatMessage, right: ChatMessage): boolean {
  if (left === right) return true;
  // Most pairs differ here, and serializing both rows to learn that is costly.
  if (left.role !== right.role || (left.content ?? "") !== (right.content ?? "")) return false;
  if ((left.tool_call_id ?? "") !== (right.tool_call_id ?? "")) return false;
  const a = stableRow(left) as Record<string, unknown>;
  const b = stableRow(right) as Record<string, unknown>;
  // A painted reply has no model yet. The saved copy of that same reply does.
  // Reasoning, thinking, and reasoning items arrive the same way.
  // A value present on both sides still has to match. tool_calls, content, and role do not drop out.
  const restA = { ...a };
  const restB = { ...b };
  for (const key of ONE_SIDED_ROW_FIELDS) {
    if (rowFieldPresent(restA, key) === rowFieldPresent(restB, key)) continue;
    delete restA[key];
    delete restB[key];
  }
  return JSON.stringify(restA) === JSON.stringify(restB);
}

function rowFieldPresent(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return value != null;
}

/** A full-list cut. Matching rows keep the paint; anything else is the save. */
function keepPaintedSlice(paintedTail: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  return incoming.map((saved, index) => {
    const painted = paintedTail[index];
    if (!painted || !saved || !sameTranscriptRow(painted, saved)) return saved;
    return copyOneSidedRowFields(painted, saved);
  });
}

function copyOneSidedRowFields(painted: ChatMessage, saved: ChatMessage): ChatMessage {
  const paintedRecord = painted as Record<string, unknown>;
  const savedRecord = saved as Record<string, unknown>;
  let next: ChatMessage | null = null;
  for (const key of ONE_SIDED_ROW_FIELDS) {
    if (rowFieldPresent(paintedRecord, key) || !rowFieldPresent(savedRecord, key)) continue;
    if (!next) next = { ...painted };
    (next as Record<string, unknown>)[key] = savedRecord[key];
  }
  return next ?? painted;
}

function stableRow(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableRow);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (key === "dataUrl" || key === "previewUrl") continue;
    const child = record[key];
    if (child === undefined) continue;
    out[key] = stableRow(child);
  }
  return out;
}

function preferFinishedTranscript(live: ChatMessage[], stored: ChatMessage[]): ChatMessage[] {
  // The open path left the prefix deferred. Mounting the database copy jumps
  // the scroll, and a save index past the tail can have painted the prompt twice.
  const tail = deferredTail(live, stored);
  if (tail) return tail;
  if (promptCount(stored) !== promptCount(live)) {
    return promptCount(stored) > promptCount(live) ? stored : live;
  }
  if (stored.length > live.length) return stored;
  if (live.length > stored.length) return live;
  const liveReply = plainReply(live);
  const storedReply = plainReply(stored);
  if (storedReply && !liveReply) return stored;
  if (liveReply && !storedReply) return live;
  if (
    storedReply &&
    liveReply &&
    storedReply.content.length > liveReply.content.length &&
    storedReply.content.startsWith(liveReply.content)
  ) {
    return stored;
  }
  return live;
}

function toolCallIds(message: ChatMessage): string[] {
  const ids: string[] = [];
  for (const call of message.tool_calls ?? []) {
    if (call.id) ids.push(call.id);
  }
  return ids;
}

function containsAssistantText(messages: ChatMessage[], text: string): boolean {
  const want = text.trim();
  if (!want) return false;
  return messages.some(
    (message) => message?.role === "assistant" && String(message.content ?? "").trim() === want,
  );
}

/**
 * The live buffer can be folded onto the assistant that also called the tools.
 * A later tool save still has the short narration, so length keeps that copy
 * and the ending disappears with the stream.
 */
function applyLongerAssistantContent(base: ChatMessage[], extra: ChatMessage[]): ChatMessage[] {
  let next: ChatMessage[] | null = null;
  // The first assistant row per tool call, built once instead of searched per row.
  let byCall: Map<string, number> | null = null;
  for (const message of extra) {
    if (!message || message.role !== "assistant" || message.error) continue;
    const ids = toolCallIds(message);
    if (!ids.length) continue;
    const full = String(message.content ?? "");
    if (!full.trim()) continue;
    if (!byCall) {
      byCall = new Map();
      for (let i = 0; i < base.length; i++) {
        const row = base[i];
        if (row?.role !== "assistant") continue;
        for (const id of toolCallIds(row)) if (!byCall.has(id)) byCall.set(id, i);
      }
    }
    let index = -1;
    for (const id of ids) {
      const at = byCall.get(id);
      if (at !== undefined && (index < 0 || at < index)) index = at;
    }
    if (index < 0) continue;
    const rows = next ?? base;
    const kept = rows[index];
    if (!kept) continue;
    const short = String(kept.content ?? "");
    if (!short.trim() || full.length <= short.length || !full.startsWith(short)) continue;
    if (!next) next = base.slice();
    next[index] = {
      ...kept,
      content: full,
      ...(String(message.reasoning ?? "").trim() ? { reasoning: message.reasoning } : {}),
    };
  }
  return next ?? base;
}

/** Put `extra`'s concluding reply onto `base` when this turn's tool list lost it. */
function attachPlainReply(base: ChatMessage[], extra: ChatMessage[]): ChatMessage[] {
  if (base === extra) return base;
  if (promptCount(base) !== promptCount(extra)) return base;
  const next = applyLongerAssistantContent(base, extra);
  const reply = plainReply(extra);
  if (!reply?.content) return next;
  const current = plainReply(next);
  if (current?.content) {
    if (current.content === reply.content || current.content.startsWith(reply.content)) return next;
    if (reply.content.startsWith(current.content)) {
      const copy = next.slice();
      const kept = next[current.index];
      if (!kept) return next;
      copy[current.index] = {
        ...kept,
        content: String(reply.message.content ?? ""),
        ...(String(reply.message.reasoning ?? "").trim() ? { reasoning: reply.message.reasoning } : {}),
        ...(String(reply.message.model ?? "").trim() ? { model: String(reply.message.model).trim() } : {}),
      };
      return copy;
    }
    // The longer list already ends on this sentence.
    if (containsAssistantText(next, reply.content)) return next;
    // Its ending is only the narration the other list already continued past.
    if (containsAssistantText(extra, current.content)) {
      return [...next, plainReplyMessage(reply.message)];
    }
    return next;
  }
  const open = openAssistant(next);
  if (open && open.content === reply.content) return next;
  if (containsAssistantText(next, reply.content)) return next;
  return [...next, plainReplyMessage(reply.message)];
}

function plainReplyMessage(message: ChatMessage): ChatMessage {
  const reasoning = String(message.reasoning ?? "").trim();
  return {
    role: "assistant",
    content: String(message.content ?? ""),
    ...(reasoning ? { reasoning: message.reasoning } : {}),
    ...(message.thinking?.length ? { thinking: message.thinking } : {}),
    ...(message.reasoning_items?.length ? { reasoning_items: message.reasoning_items } : {}),
    ...(message.finishedAt ? { finishedAt: message.finishedAt } : {}),
    ...(typeof message.durationMs === "number" ? { durationMs: message.durationMs } : {}),
    ...(String(message.model ?? "").trim() ? { model: String(message.model).trim() } : {}),
  };
}

export function canPersistTurn(conversationId: string, deletedIds: Iterable<string>): boolean {
  if (!conversationId) return false;
  for (const id of deletedIds) {
    if (id === conversationId) return false;
  }
  return true;
}

export function draftForChat(drafts: Record<string, string>, chatId: string): string {
  return drafts[chatId] ?? "";
}

export function setDraftForChat(
  drafts: Record<string, string>,
  chatId: string,
  text: string,
): Record<string, string> {
  if (!text) {
    if (!(chatId in drafts)) return drafts;
    const next = { ...drafts };
    delete next[chatId];
    return next;
  }
  if (drafts[chatId] === text) return drafts;
  return { ...drafts, [chatId]: text };
}

/** The new-thread dialog keeps its draft and images here, not on the chat behind it. */
export const NEW_THREAD_DRAFT = "new-thread";

/**
 * Which draft holds the images for this send.
 * The dialog passes an empty chat id and its own text, including an image with no text.
 * A choice button passes a letter for a real chat, so that chat keeps its images.
 */
export function promptImageKey(targetId: string, textOverride: string | undefined, activeId: string): string {
  if (!targetId && typeof textOverride === "string") return NEW_THREAD_DRAFT;
  if (targetId && targetId !== activeId) return targetId;
  return activeId;
}

/**
 * Text that replaces the open draft. `null` means send whatever that chat already has.
 * An image-only dialog send is an empty string, not the chat sitting behind the dialog.
 */
export function sentPromptText(targetId: string, textOverride: string | undefined): string | null {
  if (!targetId && typeof textOverride === "string") return textOverride.trim();
  const forced = typeof textOverride === "string" ? textOverride.trim() : "";
  return forced ? forced : null;
}

/**
 * A new chat has no id yet, so its composer lives under `""`.
 * Sending creates a real id. The empty key has to move with it, or the next
 * new chat still shows the prompt that was just sent.
 */
export function claimDraftForChat<T>(
  drafts: Record<string, T>,
  chatId: string,
  empty: (value: T) => boolean,
): Record<string, T> {
  if (!chatId || !("" in drafts)) return drafts;
  const held = drafts[""];
  const next = { ...drafts };
  delete next[""];
  if (empty(held) || chatId in next) return next;
  next[chatId] = held;
  return next;
}

/** Drop the composer state every unsaved new chat shares. */
export function forgetUnsavedDraft<T>(drafts: Record<string, T>): Record<string, T> {
  if (!("" in drafts)) return drafts;
  const next = { ...drafts };
  delete next[""];
  return next;
}

export type PendingMessage = {
  text: string;
  images?: ChatImage[];
};

export function pendingForChat(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
): PendingMessage[] {
  return pending[chatId] ?? [];
}

export function enqueuePending(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
  text: string,
  images: ChatImage[] = [],
): Record<string, PendingMessage[]> {
  const trimmed = text.trim();
  if (!chatId || (!trimmed && images.length === 0)) return pending;
  const item: PendingMessage = images.length ? { text: trimmed, images } : { text: trimmed };
  return { ...pending, [chatId]: [...(pending[chatId] ?? []), item] };
}

export type PendingEdit = { chatId: string; index: number };

export function updatePending(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
  index: number,
  text: string,
): { pending: Record<string, PendingMessage[]>; saved: boolean } {
  const current = pending[chatId];
  if (!current || index < 0 || index >= current.length) return { pending, saved: false };
  const trimmed = text.trim();
  const images = current[index].images ?? [];
  if (!trimmed && images.length === 0) return { pending, saved: false };
  const item: PendingMessage = images.length ? { text: trimmed, images } : { text: trimmed };
  const next = current.slice();
  next[index] = item;
  return { pending: { ...pending, [chatId]: next }, saved: true };
}

/** The queue waits while the next message, or one sitting between two others, is open for edit. */
export function pendingEditBlocksSend(count: number, editingIndex: number | null): boolean {
  if (editingIndex == null || editingIndex < 0 || editingIndex >= count) return false;
  if (editingIndex === 0) return true;
  return editingIndex < count - 1;
}

export function pendingIndexAfterRemove(editingIndex: number | null, removedIndex: number): number | null {
  if (editingIndex == null) return null;
  if (editingIndex === removedIndex) return null;
  if (removedIndex < editingIndex) return editingIndex - 1;
  return editingIndex;
}

export function removePending(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
  index: number,
): Record<string, PendingMessage[]> {
  const current = pending[chatId];
  if (!current || index < 0 || index >= current.length) return pending;
  const next = current.filter((_, i) => i !== index);
  if (next.length === 0) {
    const out = { ...pending };
    delete out[chatId];
    return out;
  }
  return { ...pending, [chatId]: next };
}

export function dequeuePending(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
): { pending: Record<string, PendingMessage[]>; item: PendingMessage | null } {
  const current = pending[chatId];
  if (!current?.length) return { pending, item: null };
  const [item, ...rest] = current;
  if (rest.length === 0) {
    const out = { ...pending };
    delete out[chatId];
    return { pending: out, item };
  }
  return { pending: { ...pending, [chatId]: rest }, item };
}

export type RunningTurn = {
  activity: ConversationActivity | null;
  startedAt: number;
  /** `done/total` for the todo list in this turn. Absent when the turn has no todos. */
  todo?: { done: number; total: number } | null;
  /** Model id this turn was started with. The composer can change while it runs. */
  model?: string;
};

function sameActivity(a: ConversationActivity | null | undefined, b: ConversationActivity | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "editing" && b.kind === "editing") return a.path === b.path;
  if (a.kind === "tool" && b.kind === "tool") return a.label === b.label;
  return true;
}

function sameTodo(a: RunningTurn["todo"], b: RunningTurn["todo"]): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return a.done === b.done && a.total === b.total;
}

/**
 * The turn clock starts once.
 * A tool step, an assistant message between tool calls, or a rejoin that stamps
 * `Date.now()` again must not move it forward. An earlier stamp still wins, so a
 * reload can put the original start back.
 */
export function keepTurnStartedAt(current: number | undefined, next: number | undefined): number {
  const have = current ?? 0;
  const want = next ?? 0;
  if (have > 0 && want > 0) return Math.min(have, want);
  if (have > 0) return have;
  return want > 0 ? want : 0;
}

/**
 * Sidebar label for one live turn.
 * A tool tick that repeats the same label must keep the previous object so the conversation list does not reconcile.
 */
export function patchRunningTurn(
  running: Record<string, RunningTurn>,
  id: string,
  patch: Partial<RunningTurn>,
): Record<string, RunningTurn> {
  if (!id) return running;
  const current = running[id] ?? { activity: null, startedAt: 0 };
  const held = running[id]?.startedAt ?? 0;
  const requested = patch.startedAt !== undefined ? patch.startedAt : held;
  const next: RunningTurn = {
    activity: patch.activity !== undefined ? patch.activity : current.activity,
    startedAt: keepTurnStartedAt(held, requested),
    todo: patch.todo !== undefined ? patch.todo : current.todo,
    model: patch.model !== undefined ? patch.model : current.model,
  };
  if (
    running[id] &&
    sameActivity(current.activity, next.activity) &&
    current.startedAt === next.startedAt &&
    sameTodo(current.todo, next.todo) &&
    (current.model ?? "") === (next.model ?? "")
  ) {
    return running;
  }
  return { ...running, [id]: next };
}

export function chatTurnIsRunning(runningId: string, chatId: string): boolean {
  return Boolean(chatId) && runningId === chatId;
}

/** A chat stays running while its own turn is in the map, even if another chat is foreground. */
/** Chats the process is still running that this page has not joined yet. */
export function localTurnsToRejoin(
  chatIds: readonly string[],
  live: readonly { conversation_id: string }[],
  known: ReadonlySet<string>,
  joined: ReadonlyMap<string, unknown>,
): string[] {
  const ids = new Set(live.map((row) => row.conversation_id));
  return chatIds.filter((id) => ids.has(id) && !known.has(id) && !joined.has(id));
}

export function chatHasRunningTurn(
  running: Readonly<Record<string, RunningTurn>> | null | undefined,
  chatId: string,
): boolean {
  return Boolean(chatId) && Boolean(running && chatId in running);
}

export type ComposerModel = {
  id: string;
  efforts?: readonly { id: string }[] | null;
  context_windows?: number[] | null;
  context_window?: number | null;
};

export type ComposerSettings = {
  model: string;
  effort: string;
  contextWindow: number;
  permission: string;
};

export type StoredComposerSettings = {
  model?: string | null;
  effort?: string | null;
  contextWindow?: number | null;
  permission?: string | null;
};

/**
 * Model id sent with the next turn.
 * A chat that already has an assistant reply keeps its saved model.
 * A new chat has none yet, so the composer chip wins over a model copied
 * from the previous conversation when the empty chat was created.
 */
export function modelForTurn(
  messages: readonly { role?: string | null }[],
  storedModel: string | null | undefined,
  chipModel: string,
): string {
  const stored = (storedModel ?? "").trim();
  const chip = chipModel.trim();
  if (messages.some((message) => message.role === "assistant") && stored) return stored;
  return chip || stored;
}

/**
 * Model id written when a transcript is saved.
 * An unanswered chat follows the composer chip only while that chip is aimed
 * at this chat. Selecting another conversation must not store that model here.
 * A chat that already has a reply keeps the model saved on it.
 */
export function modelIdForPersist(
  messages: readonly { role?: string | null }[],
  storedModel: string | null | undefined,
  chipModel: string,
  chipOwnsChat: boolean,
): string | null {
  const stored = (storedModel ?? "").trim();
  const chip = chipModel.trim();
  const unanswered = !messages.some((message) => message.role === "assistant");
  if (unanswered && chipOwnsChat && chip) return chip;
  if (stored) return stored;
  if (chipOwnsChat && chip) return chip;
  return null;
}

/**
 * Turn model preferred when this chat is opened.
 * The shared chip is that model only when it was already aimed at this chat.
 * After a selection it still names the conversation the user just left.
 */
export function turnModelForOpenedChat(chipModel: string, chipOwnsChat: boolean): string {
  if (!chipOwnsChat) return "";
  return chipModel.trim();
}

let composerChipChatId = "";

/** The conversation the composer chip was last aimed at. Selecting another chat does not aim it until that chat's model is applied. */
export function rememberComposerChipChat(chatId: string): void {
  composerChipChatId = chatId;
}

export function composerChipOwnsChat(chatId: string): boolean {
  return Boolean(chatId) && composerChipChatId === chatId;
}

/**
 * The sidebar row the composer should follow when this chat is opened.
 * A running turn rewrites the row on every step and used to keep the model
 * from before the turn. Opening it then left the input on the previous chat.
 * Prefer the model the turn is actually sending, then the row, then disk.
 */
export function composerRowForOpen<T extends StoredComposerSettings>(
  known: T | null | undefined,
  saved: StoredComposerSettings | null | undefined,
  turnModel?: string | null,
): StoredComposerSettings {
  const running = (turnModel ?? "").trim();
  return {
    model: running || saved?.model || known?.model,
    effort: saved?.effort ?? known?.effort,
    contextWindow: saved?.contextWindow ?? known?.contextWindow,
    permission: saved?.permission ?? known?.permission,
  };
}

/**
 * Settings for the chat being opened.
 * A value saved on that chat wins. Anything missing stays on the app default.
 * The context size is kept only when the chosen model offers it.
 *
 * A brand-new chat has no saved model yet. The composer chip is the choice
 * until the first message stores one, so switching models before that send
 * is not overwritten by the model copied from the previous chat.
 */
export function composerSettingsForChat(
  stored: StoredComposerSettings | null | undefined,
  models: readonly ComposerModel[],
  fallback: ComposerSettings,
): ComposerSettings {
  const modelId = (stored?.model ?? "").trim();
  const model = models.find((row) => row.id === modelId) ?? models.find((row) => row.id === fallback.model) ?? models[0];
  const modelChoice = model?.id || fallback.model;
  const effort = effortForModel(stored?.effort, model?.efforts, fallback.effort, modelChoice);
  const choices = contextWindowChoices(model?.context_windows, model?.context_window);
  const contextWindow = resolveContextWindow(
    choices,
    stored?.contextWindow ?? fallback.contextWindow,
    model?.context_window,
    modelChoice,
  );
  return {
    model: modelChoice,
    effort,
    contextWindow,
    permission: parsePermissionMode(stored?.permission || fallback.permission),
  };
}

/**
 * Keep a thinking level only when this model offers it. Otherwise use the model default.
 * With `modelId`, a model that names its own default uses that, and maps a level it calls differently.
 */
export function effortForModel(
  effort: string | null | undefined,
  efforts: readonly { id: string }[] | null | undefined,
  fallback = "",
  modelId = "",
): string {
  const offers = (id: string) => Boolean(id) && Boolean(efforts?.some((row) => row.id === id));
  for (const wanted of [(effort ?? "").trim(), fallback.trim()]) {
    if (offers(wanted)) return wanted;
    const nearest = nearestEffortFor(modelId, wanted);
    if (offers(nearest)) return nearest;
  }
  const own = defaultEffortFor(modelId);
  if (offers(own)) return own;
  return efforts?.[0]?.id ?? "";
}

/** The composer follows the open chat. Another chat's turn must not keep this input in the thinking state. */
export function foregroundRunningId(
  running: Readonly<Record<string, RunningTurn>> | null | undefined,
  chatId: string,
): string {
  return chatHasRunningTurn(running, chatId) ? chatId : "";
}

export function runningTurnStartedAt(
  running: Readonly<Record<string, RunningTurn>> | null | undefined,
  chatId: string,
): number {
  if (!chatId || !running) return 0;
  return running[chatId]?.startedAt ?? 0;
}

/**
 * Queue only while the foreground id is this conversation.
 * A turn running in another chat is invisible here. `chatShouldQueue` is the check that sees it.
 */
export function shouldQueueForChat(runningId: string, chatId: string): boolean {
  return chatTurnIsRunning(runningId, chatId);
}

/** Queue when this chat has its own turn, even if the user is looking at a different chat. */
export function chatShouldQueue(active: { has(id: string): boolean }, chatId: string): boolean {
  return Boolean(chatId) && active.has(chatId);
}

/**
 * History a send is allowed to continue.
 * The screen can be the empty prompt while the database still has the chat.
 * Sending the blank copy would replace those messages with only the new line.
 */
export function messagesForSend<T>(memory: readonly T[], fetched: readonly T[] | null | undefined): readonly T[] {
  if (memory.length > 0) return memory;
  if (fetched && fetched.length > 0) return fetched;
  return memory;
}

/**
 * The record that moves with a chat. A short on-screen tail must not replace
 * the stored prefix. Rows the screen has past that tail are kept.
 */
export function movedConversation<T extends { messages?: unknown[] | null }>(
  stored: T,
  onScreen: readonly ChatMessage[],
): T {
  const disk = Array.isArray(stored.messages) ? (stored.messages as ChatMessage[]) : [];
  return { ...stored, messages: messagesForCheckoutMove(disk, onScreen) };
}

function messagesForCheckoutMove(stored: readonly ChatMessage[], onScreen: readonly ChatMessage[]): ChatMessage[] {
  const disk = stored.filter((row): row is ChatMessage => Boolean(row));
  const screen = onScreen.filter((row): row is ChatMessage => Boolean(row));
  if (!screen.length) return disk;
  if (!disk.length) return [...screen];
  if (screen.length >= disk.length) return mergeHostedTranscript(disk, [...screen]);
  const overlap = suffixPrefixOverlap(disk, [...screen]);
  if (overlap > 0) {
    const extra = screen.slice(overlap);
    return extra.length ? disk.concat(extra) : disk;
  }
  return disk;
}

export function takeNextPending(
  pending: Record<string, PendingMessage[]>,
  finishedId: string,
  editing: PendingEdit | null = null,
):
  | { pending: Record<string, PendingMessage[]>; chatId: string; item: PendingMessage }
  | { pending: Record<string, PendingMessage[]>; chatId: null; item: null } {
  if (!finishedId) return { pending, chatId: null, item: null };
  if (
    editing?.chatId === finishedId &&
    pendingEditBlocksSend(pending[finishedId]?.length ?? 0, editing.index)
  ) {
    return { pending, chatId: null, item: null };
  }
  const taken = dequeuePending(pending, finishedId);
  if (taken.item) return { pending: taken.pending, chatId: finishedId, item: taken.item };
  return { pending, chatId: null, item: null };
}

export function clearPendingForChat(
  pending: Record<string, PendingMessage[]>,
  chatId: string,
): Record<string, PendingMessage[]> {
  if (!(chatId in pending)) return pending;
  const next = { ...pending };
  delete next[chatId];
  return next;
}

export function skipToolIfAborted(signal: AbortSignal): string | null {
  return signal.aborted ? SKIPPED_STOPPED : null;
}


