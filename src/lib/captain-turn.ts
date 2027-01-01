import type { ChatMessage } from "./chat-types.ts";

const text = (row: ChatMessage | undefined) => String(row?.content ?? "").trim();

/** A member's post. It lands in the channel whenever that member has news. */
export function isMemberPost(row: ChatMessage | undefined): boolean {
  return row?.role === "assistant" && row.author_kind === "teammate";
}

/** The row that ends the captain's turn, looking past member posts after it. */
function closingRow(rows: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || isMemberPost(row)) continue;
    return row.role === "assistant" && !row.tool_calls?.length ? row : undefined;
  }
  return undefined;
}

/** True when the captain's saved reply already shows this streamed text. */
export function captainShowsStream(rows: readonly ChatMessage[], stream: string, reasoning = ""): boolean {
  const want = stream.trim();
  const thought = reasoning.trim();
  if (!want && !thought) return true;
  const row = closingRow(rows);
  if (!row) return false;
  return text(row).startsWith(want) && String(row.reasoning ?? "").trim().startsWith(thought);
}

/** Keep what a stopped captain turn had streamed. */
export function withStoppedReply(rows: ChatMessage[], partial: { text: string; reasoning: string }): ChatMessage[] {
  if (!partial.text.trim() || captainShowsStream(rows, partial.text)) return rows;
  const reasoning = partial.reasoning.trim();
  return [...rows, { role: "assistant", content: partial.text, ...(reasoning ? { reasoning } : {}) }];
}

function samePrompt(row: ChatMessage | undefined, prompt: ChatMessage): boolean {
  if (row?.role !== "user" || text(row) !== text(prompt)) return false;
  return !prompt.finishedAt || row.finishedAt === prompt.finishedAt;
}

/**
 * The channel a window shows while its own captain turn runs.
 *
 * The app process owns the channel. It can hold rows this window has not seen,
 * such as a member post or an automatic turn, so its save indexes need not
 * match the list on screen. The first save tells how far apart they are, and
 * the stored channel replaces this copy when the turn ends.
 */
export function captainTurnTranscript(sent: ChatMessage[]) {
  const prompt = [...sent].reverse().find((row) => row?.role === "user");
  let rows = sent;
  /** Stored index minus painted index. */
  let shift: number | null = null;
  /** A reply that arrived before the save that holds it. */
  let early = "";
  let painted: ChatMessage[] = sent;

  const paint = () => {
    painted = early ? [...rows, { role: "assistant", content: early }] : rows;
    return painted;
  };

  return {
    saved(incoming: ChatMessage[], fromIndex?: number | null): ChatMessage[] {
      if (!incoming.length) return painted;
      const from = Math.max(0, Math.floor(fromIndex ?? 0) || 0);
      if (from === 0) {
        rows = incoming;
        shift = 0;
      } else {
        if (shift === null) {
          const resent = prompt && samePrompt(rows[rows.length - 1], prompt) && samePrompt(incoming[0], prompt);
          shift = from - (rows.length - (resent ? 1 : 0));
        }
        const at = Math.min(rows.length, Math.max(0, from - shift));
        rows = rows.slice(0, at).concat(incoming);
      }
      if (early && closingRow(rows)) early = "";
      return paint();
    },
    reply(reply: string): ChatMessage[] {
      if (!reply.trim() || text(closingRow(rows)) === reply.trim()) return painted;
      early = reply;
      return paint();
    },
    finish(stored: ChatMessage[]): ChatMessage[] {
      if (!stored.length) return painted;
      // A turn that failed before it began never stored this prompt.
      if (prompt && !stored.some((row) => samePrompt(row, prompt))) return painted;
      return stored;
    },
  };
}
