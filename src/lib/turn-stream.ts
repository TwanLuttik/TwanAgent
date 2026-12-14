import type { ChatMessage } from "./core.ts";

type OpenAssistant = {
  index: number;
  content: string;
  reasoning: string;
  /** Tool results follow this message, so the live buffer is the next reply. */
  trailingTools: boolean;
};

/** The assistant message the live buffer belongs to, if this turn has one. */
export function openAssistant(messages: readonly ChatMessage[]): OpenAssistant | null {
  let trailingTools = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role === "user") break;
    if (msg.role !== "assistant" || msg.error) {
      if (msg?.role === "tool") trailingTools = true;
      continue;
    }
    return {
      index: i,
      content: String(msg.content ?? "").trim(),
      reasoning: String(msg.reasoning ?? "").trim(),
      trailingTools,
    };
  }
  return null;
}

/** True when the stored text already includes the live buffer. */
export function bufferHeld(stored: string, live: string): boolean {
  if (!live) return true;
  return stored === live || stored.startsWith(live);
}

/**
 * The open reply already contains this buffer.
 * A save must not clear the buffer until that is true, or the finished turn
 * paints no text until the transcript is loaded again. An earlier tool round
 * does not count: its sentence is not the reply still streaming.
 */
export function replyCoversStream(messages: readonly ChatMessage[], text: string, reasoning = ""): boolean {
  const want = text.trim();
  const thought = reasoning.trim();
  if (!want && !thought) return true;
  const open = openAssistant(messages);
  if (!open || open.trailingTools) return false;
  return bufferHeld(open.content, want) && bufferHeld(open.reasoning, thought);
}

/**
 * True when clearing the live buffer would not take the reply off the screen.
 * The open reply counts, and so does the sentence already saved just before a
 * tool result. A reply that exists only in the buffer must stay there.
 */
export function messagesShowStream(messages: readonly ChatMessage[], text: string, reasoning = ""): boolean {
  if (replyCoversStream(messages, text, reasoning)) return true;
  const want = text.trim();
  const thought = reasoning.trim();
  if (!want && !thought) return true;
  const open = openAssistant(messages);
  if (!open?.trailingTools) return false;
  // The narration before the tools is already on screen. Only an exact match
  // is that narration. A prefix match cleared the real reply when it started
  // with the same words, and the bubble never came back.
  return open.content === want && bufferHeld(open.reasoning, thought);
}

/**
 * Keep a reply that was still streaming when the turn stopped.
 * The user message stays put. Text already saved by a finished model round
 * is not added again. An empty buffer leaves the transcript unchanged.
 */
export function commitPartialReply(
  messages: ChatMessage[],
  partial: { text?: string | null; reasoning?: string | null },
): ChatMessage[] {
  const text = partial.text ?? "";
  const reasoning = String(partial.reasoning ?? "").trim();
  const want = text.trim();
  if (!want && !reasoning) return messages;
  if (replyCoversStream(messages, text, reasoning)) return messages;
  const open = openAssistant(messages);
  // The snapshot has the start of this same reply and the buffer has the rest.
  if (
    open &&
    !open.trailingTools &&
    open.content &&
    want.startsWith(open.content) &&
    want !== open.content
  ) {
    const next = messages.slice();
    const msg = messages[open.index];
    if (!msg) return messages;
    next[open.index] = {
      ...msg,
      content: text,
      ...(reasoning ? { reasoning } : {}),
    };
    return next;
  }
  return [
    ...messages,
    {
      role: "assistant",
      content: text,
      ...(reasoning ? { reasoning } : {}),
    },
  ];
}
