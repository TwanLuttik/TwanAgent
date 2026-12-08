import type { ChatMessage } from "./core.ts";

export const COMPACTION_SUMMARY_TAG = "compaction_summary";

/** Shown in the transcript when earlier messages were folded. Not sent to the model. */
export const COMPACTION_EVENT_TEXT = "Conversation compacted";

function compactionEventMessage(): ChatMessage {
  return { role: "system", content: COMPACTION_EVENT_TEXT };
}

export function isCompactionEvent(msg: ChatMessage | undefined): boolean {
  return msg?.role === "system" && String(msg.content ?? "").trim() === COMPACTION_EVENT_TEXT;
}

export type CompactionState = {
  summary: string;
  /** Index into the full transcript of the first message that stays verbatim. */
  through: number;
};

/**
 * A summary written while the turn is running replaces the one captured at the start.
 * An empty payload leaves the held summary alone, so a later save does not wipe it.
 */
export function keepCompaction(
  held: CompactionState | null,
  saved: { summary?: string; through?: number } | null | undefined,
): CompactionState | null {
  const summary = saved?.summary?.trim() ?? "";
  const through = Math.floor(saved?.through ?? 0);
  if (!summary || through <= 0) return held;
  return { summary, through };
}

/**
 * Drop a visible compaction notice at `through` without moving later messages.
 * The notice is a system message, so it is not sent to the model, and it does
 * not change the stored boundary. Another compaction keeps the earlier notice.
 */
export function insertCompactionEvent(messages: ChatMessage[], through: number): ChatMessage[] {
  const at = Math.floor(through);
  if (!Number.isFinite(at) || at <= 0 || at > messages.length) return messages;
  if (isCompactionEvent(messages[at]) || isCompactionEvent(messages[at - 1])) return messages;
  return [...messages.slice(0, at), compactionEventMessage(), ...messages.slice(at)];
}

export function isCompactionSummary(msg: ChatMessage | undefined): boolean {
  return msg?.role === "system" && String(msg.content ?? "").includes(`<${COMPACTION_SUMMARY_TAG}>`);
}
