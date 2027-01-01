import { isAutoAuthor, parseAssignArgs } from "./captain.ts";
import { callResults, findingsRequest, type Finding } from "./captain-cards.ts";
import { callFailed, startedMemberId } from "./captain-member.ts";
import type { ChatMessage } from "./chat-types.ts";
import { parseToolArgs } from "./tool-text.ts";

/** What followed a report or card in the captain chat. */
export type Aftermath = {
  /** `open` until someone writes, `taken` once the captain started builder work without being asked. */
  state: "open" | "answered" | "taken";
  /** Requests the user sent from findings cards since. */
  picks: string[];
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const PICK = /^[^\n]+ (?:this|these) from "[^\n]*:\n- /;

/** Reads what followed any row of `messages`. */
export function aftermaths(messages: readonly ChatMessage[]): (row: number) => Aftermath {
  const results = callResults(messages);
  const roles = new Map<string, string>();
  const named = new Map<string, string>();
  const turns: { row: number; state: "answered" | "taken" }[] = [];
  const picks: { row: number; body: string }[] = [];
  let lastUser = -1;
  messages.forEach((message, i) => {
    if (message.role === "user") lastUser = i;
  });

  messages.forEach((message, row) => {
    if (message.role === "user") {
      const who = text(message.author_kind);
      if (who === "wake") return;
      turns.push({ row, state: "answered" });
      const body = text(message.content).replace(/\r\n?/g, "\n");
      if (!isAutoAuthor(who) && PICK.test(body)) picks.push({ row, body });
      return;
    }
    for (const call of message.tool_calls ?? []) {
      if (call?.name === "run_macro" && text(results.get(call)?.content).startsWith("Started macro")) turns.push({ row, state: "taken" });
      if (call?.name !== "assign" && call?.name !== "message_member") continue;
      const done = results.get(call);
      const result = done ? text(done.content) : "";
      if (done ? result === "busy" || callFailed(result) : row < lastUser) continue;
      const id = startedMemberId(result);
      let role = "";
      if (call.name === "assign") {
        const args = parseAssignArgs(call.arguments);
        if ("error" in args) continue;
        role = args.role;
        if (id) roles.set(id, role);
        named.set(args.name.toLowerCase(), role);
      } else {
        const wanted = text(parseToolArgs(call.arguments).name);
        role = roles.get(id) ?? roles.get(wanted) ?? named.get(wanted.toLowerCase()) ?? "";
      }
      // Only builders count. A tester changes nothing.
      if (role === "builder") turns.push({ row, state: "taken" });
    }
  });

  return (row) => ({
    state: turns.find((turn) => turn.row > row)?.state ?? "open",
    picks: picks.filter((pick) => pick.row > row).map((pick) => pick.body),
  });
}

/** Titles the user already picked from this card, or null. */
export function pickedFindings(card: { title: string; action: string; findings: readonly Finding[] }, from: string, picks: readonly string[]): string[] | null {
  const head = (count: number) => findingsRequest(card, card.findings.slice(0, count), from).split("\n")[0];
  const heads = [head(1), ...(card.findings.length > 1 ? [head(2)] : [])];
  const chosen = new Set<string>();
  for (const pick of picks) {
    const [first, ...lines] = pick.split("\n");
    if (!heads.includes(first)) continue;
    for (const finding of card.findings) {
      const line = findingsRequest(card, [finding], from).split("\n").slice(1).join("\n");
      if (lines.includes(line) || (line.includes("\n") && pick.includes(line))) chosen.add(finding.title);
    }
  }
  return chosen.size ? card.findings.map((row) => row.title).filter((title) => chosen.has(title)) : null;
}
