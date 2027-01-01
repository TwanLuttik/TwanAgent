import type { ChatMessage } from "./chat-types.ts";

const AUTO = new Set(["wake", "routine", "handoff", "child_start"]);

function author(row: ChatMessage): string {
  return String(row.author_kind ?? "").trim();
}

/** True when these rows can only come from a captain channel. */
export function isCaptainChannel(rows: readonly ChatMessage[]): boolean {
  return rows.some((row) => {
    if (!row) return false;
    const who = author(row);
    if (row.role === "user" && (who === "user" || AUTO.has(who))) return true;
    if (row.role === "assistant" && (who === "teammate" || who === "captain")) return true;
    return (row.tool_calls ?? []).some((call) => call?.name === "ask_user");
  });
}

/** A captain on a server, known by its kind, its profile, or the rows it sent. */
export function isHostedCaptain(
  kind: string | null | undefined,
  known: boolean,
  ...lists: readonly (readonly ChatMessage[])[]
): boolean {
  return kind === "captain" || known || lists.some(isCaptainChannel);
}

function userPrompts(rows: readonly ChatMessage[]): number {
  let count = 0;
  for (const row of rows) if (row?.role === "user" && !AUTO.has(author(row))) count += 1;
  return count;
}

/** Rows the server stored. A notice painted between them does not count. */
function storedRows(rows: readonly ChatMessage[]): number {
  let count = 0;
  for (const row of rows) if (row && row.role !== "system") count += 1;
  return count;
}

/**
 * The server owns a captain channel and sends it whole, authors and tool calls
 * included. Take that copy as it is. Only a copy from before what is on screen,
 * such as a replayed `done` or a read that raced a new message, is ignored.
 */
export function hostedCaptainTranscript(shown: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (incoming === shown) return shown;
  if (!incoming.length) return shown;
  if (!shown.length) return incoming;
  if (userPrompts(incoming) < userPrompts(shown)) return shown;
  // An older copy without authors or tool calls is not comparable by length.
  if (isCaptainChannel(shown) && storedRows(incoming) < storedRows(shown)) return shown;
  return incoming;
}

function lastUserPrompt(rows: readonly ChatMessage[]): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.role === "user" && !AUTO.has(author(row))) return String(row.content ?? "").trim();
  }
  return "";
}

/** The end of a turn this window sent. A message the server never got must not hide every later reply. */
export function finishedCaptainTranscript(shown: ChatMessage[], incoming: ChatMessage[], sent: string): ChatMessage[] {
  const chosen = hostedCaptainTranscript(shown, incoming);
  if (chosen === incoming || !incoming.length) return chosen;
  const want = sent.trim();
  if (!want || lastUserPrompt(incoming) !== want) return chosen;
  const same = (rows: readonly ChatMessage[]) =>
    rows.filter((row) => row?.role === "user" && !AUTO.has(author(row)) && String(row.content ?? "").trim() === want).length;
  return same(incoming) >= same(shown) ? incoming : chosen;
}
