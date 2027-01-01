import { autoBody, isAppCall, isAutoAuthor } from "./captain.ts";
import { callResults } from "./captain-cards.ts";
import { callFailed } from "./captain-member.ts";
import { TURN_FAILURE_PREFIX, type ChatMessage } from "./chat-types.ts";

/** How to run the failed turn at the end of a captain chat again. */
export type CaptainRetry = {
  /** The automatic prompt that failed, for the runtime to replay. Empty for the user's own message. */
  auto: string;
  /** What to send as the user, also when an older server can't replay. */
  text: string;
  /** Tooltip naming what runs again. */
  title: string;
};

export const CONTINUE_TEXT = "That failed. Please try again from where you left off.";

/** Work a second copy of the same request would start twice. */
const ONCE_ONLY = new Set(["assign", "create_child_captain", "finish_job", "message_member", "handoff", "create_routine", "run_macro", "propose_macro", "follow_up", "run_command", "edit_file"]);

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const author = (message: ChatMessage) => text(message.author_kind);
const failed = (message: ChatMessage) => Boolean(message.error) || text(message.content).startsWith(TURN_FAILURE_PREFIX);

/** Whether the user row at `at` answered a question the captain asked. */
function answersQuestion(messages: readonly ChatMessage[], at: number): boolean {
  const said = text(messages[at].content);
  const asked = new Set<string>();
  for (let i = at - 1; i >= 0 && messages[i].role !== "user"; i--) {
    for (const call of messages[i].tool_calls ?? []) if (call.name === "ask_user") asked.add(call.id);
  }
  if (!asked.size) return false;
  for (let i = at + 1; i < messages.length; i++) {
    const row = messages[i];
    if (row.role === "tool" && asked.has(text(row.tool_call_id)) && text(row.content) === said) return true;
  }
  return false;
}

function fallbackFor(kind: string, name: string): string {
  if (kind === "routine") return `Please run ${name ? `"${name}"` : "that routine"} again.`;
  if (kind === "child_start") return `Please try the job ${name || "your parent captain"} gave you again.`;
  if (kind === "handoff") return `Please try the work ${name || "the other captain"} handed you again.`;
  return `Please pick up where that failed${name ? ` and continue after ${name} finished` : ""}.`;
}

/** Retry for the newest turn, when that turn failed. Never reaches back to an earlier request. */
export function captainRetry(messages: readonly ChatMessage[]): CaptainRetry | null {
  let end = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.role === "user") return null;
    if (row.role !== "assistant" || (author(row) !== "" && author(row) !== "captain")) continue;
    if (isAppCall(row)) continue;
    if (row.tool_calls?.length) return null;
    if (!text(row.content)) continue;
    if (!failed(row)) return null;
    end = i;
    break;
  }
  if (end < 0) return null;

  const carryOn: CaptainRetry = { auto: "", text: CONTINUE_TEXT, title: "Continue where it failed" };
  let at = end - 1;
  while (at >= 0 && messages[at].role !== "user") at--;
  if (at < 0) return carryOn;
  const prompt = messages[at];
  const body = text(prompt.content);
  const kind = author(prompt);

  if (isAutoAuthor(kind)) {
    if (!body) return carryOn;
    const name = text(prompt.author_name);
    const what = kind === "routine" ? (autoBody(body).startsWith("Follow-up ") ? "follow-up" : "routine") : kind === "handoff" ? "handoff" : kind === "child_start" ? "job" : "follow-up";
    return {
      auto: body,
      text: fallbackFor(kind, name),
      title: kind === "routine" && name ? `Run ${what} "${name}" again` : `Run this ${what} again`,
    };
  }

  if (!body || prompt.images?.length || answersQuestion(messages, at)) return carryOn;
  const turn = messages.slice(at + 1, end);
  const results = callResults(turn);
  const started = turn.some((row) =>
    (row.tool_calls ?? []).some((call) => {
      if (!ONCE_ONLY.has(call.name)) return false;
      const result = text(results.get(call)?.content);
      return result !== "busy" && !callFailed(result);
    }),
  );
  return started ? carryOn : { auto: "", text: body, title: "Send this message again" };
}
