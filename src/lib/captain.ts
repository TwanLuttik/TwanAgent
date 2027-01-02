import { CHILD_START, childBrief, splitChildReports } from "./captain-children.ts";
import type { ChatMessage } from "./chat-types.ts";
import { childCanUseTool } from "./subagent.ts";
import { parseToolArgs } from "./tool-text.ts";

export type CaptainRole = "scout" | "builder" | "tester" | "reviewer";
export type VerifyLevel = "none" | "light" | "full";

const ROLE_TITLE: Record<CaptainRole, string> = {
  scout: "Scout",
  builder: "Builder",
  tester: "Tester",
  reviewer: "Reviewer",
};

const isRole = (role: unknown): role is CaptainRole => role === "scout" || role === "builder" || role === "tester" || role === "reviewer";
const isVerify = (level: unknown): level is VerifyLevel => level === "none" || level === "light" || level === "full";

const CAPTAIN_TOOLS = new Set([
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "web_search",
  "run_command",
  "run_interactive",
  "request_credential",
  "assign",
  "create_child_captain",
  "finish_job",
  "ask_user",
  "stop_member",
  "load_skill",
  "git_status",
  "git_diff",
  "git_log",
  "list_chats",
  "read_chat",
  "browser_screenshot",
  "remember",
  "forget",
  "set_job",
  "create_routine",
  "run_macro",
  "propose_macro",
  "remove_routine",
  "handoff",
  "message_member",
  "follow_up",
  "suggest_replies",
  "recall_work",
  "set_plan",
  "show_card",
]);

const MEMBER_DENIED = new Set(["assign", "create_child_captain", "finish_job", "ask_user", "stop_member", "message_member", "remember", "forget", "set_job", "create_routine", "run_macro", "propose_macro", "follow_up", "remove_routine", "handoff", "suggest_replies"]);

/** What the captain is doing while one of its own tools runs. */
const OWN_ACTIVITY: Record<string, string> = {
  assign: "is bringing in the team",
  create_child_captain: "is starting a child captain",
  finish_job: "is wrapping up",
  message_member: "is briefing the team",
  stop_member: "is stopping a member",
  ask_user: "has a question",
  remember: "is making a note",
  forget: "is forgetting a note",
  set_job: "is saving its job",
  create_routine: "is setting up a routine",
  run_macro: "is starting a macro",
  propose_macro: "is proposing a macro",
  follow_up: "is scheduling a follow-up",
  remove_routine: "is removing a routine",
  handoff: "is handing work over",
  set_plan: "is updating the plan",
  show_card: "is putting results together",
  suggest_replies: "is typing",
  recall_work: "is looking up earlier work",
  "Waiting for a credential": "needs a credential",
  "Waiting for you in the terminal": "needs you in the terminal",
};

/** Tools a captain must never run, apart from tiny edits, even if a later catalog adds aliases. */
const CAPTAIN_DENIED = new Set(["write_file", "edit_file", "git_commit", "spawn_subagent"]);

export function parseAssignArgs(
  raw: string,
): { role: CaptainRole; task: string; name: string; verify?: VerifyLevel } | { error: string } {
  const args = parseToolArgs(raw);
  const role = args.role;
  if (!isRole(role)) {
    return { error: "role must be scout, builder, tester, or reviewer" };
  }
  const verify = typeof args.verify === "string" ? args.verify.trim().toLowerCase() : args.verify == null ? "" : "?";
  if (verify && !isVerify(verify)) return { error: "verify must be none, light, or full" };
  const task = String(args.task ?? "").trim();
  if (!task) return { error: "task is required" };
  const given = String(args.name ?? "").trim();
  const parsed = { role, task, name: given || ROLE_TITLE[role] };
  return isVerify(verify) && (role === "builder" || role === "tester") ? { ...parsed, verify } : parsed;
}

export function parseAskUserArgs(
  raw: string,
): { question: string; options: string[] } | { error: string } {
  const args = parseToolArgs(raw);
  const question = String(args.question ?? "").trim();
  if (!question) return { error: "question is required" };
  const options = Array.isArray(args.options) ? args.options.map(askOptionLabel).filter(Boolean) : [];
  return { question, options };
}

/** Models sometimes send options as objects. Mirrors `parse_ask_user`. */
export function askOptionLabel(item: unknown): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const row = item as Record<string, unknown>;
    const key = ["label", "text", "title", "value"].find((name) => typeof row[name] === "string");
    return key ? String(row[key]).trim() : "";
  }
  return String(item).trim();
}

export function captainCanUseTool(name: string): boolean {
  // The runtime bounds these to a few lines.
  if (name === "edit_file") return true;
  if (CAPTAIN_DENIED.has(name)) return false;
  return CAPTAIN_TOOLS.has(name) || name.startsWith("mcp__");
}

/** The captain chat never says it is waiting on a model. */
export function captainActivityLabel(name: string, label: string, writing = false): string {
  const who = name.trim() || "Captain";
  const text = label.trim();
  if (text === "Thinking" || text === "Thinking…") return writing ? `${who} is typing` : `${who} is thinking`;
  if (!text || text === "Waiting for the model" || text === "Writing a reply") return `${who} is typing`;
  if (text === "Preparing a tool call") return `${who} is thinking`;
  if (text === "Queued behind other Grok chats") return `${who} is waiting for a turn`;
  if (text === "Compacting the conversation") return `${who} is compacting the conversation`;
  const own = OWN_ACTIVITY[text.replace(/^Using /, "")];
  if (own) return `${who} ${own}`;
  return text;
}

export function isCaptainChat(row: { kind?: string | null }): boolean {
  return row.kind === "captain";
}

/** Captains leave the main list. Order inside each group stays as given. */
export function splitCaptainRows<T extends { kind?: string | null }>(
  rows: readonly T[],
): { captains: T[]; chats: T[] } {
  const captains: T[] = [];
  const chats: T[] = [];
  for (const row of rows) {
    if (isCaptainChat(row)) captains.push(row);
    else chats.push(row);
  }
  return { captains, chats };
}

export function teammateCanUseTool(role: CaptainRole, name: string): boolean {
  if (MEMBER_DENIED.has(name)) return false;
  if (name === "set_plan" || name === "show_card" || name === "recall_work") return true;
  if (role === "builder") return childCanUseTool("general-purpose", name);
  if (role === "tester") return !CAPTAIN_DENIED.has(name) && childCanUseTool("general-purpose", name);
  const type = role === "scout" ? "explore" : "plan";
  if (name === "git_commit") return false;
  return childCanUseTool(type, name);
}

/** Short channel text. Trimmed, extra blank lines collapsed, capped at 500 characters. */
export type ChannelStatus = "working" | "needs you" | "done" | "stopped";

export type ChannelItem =
  | { kind: "user"; text: string; at?: string }
  | { kind: "captain"; text: string; options: string[]; at?: string }
  | { kind: "teammate"; id: string; name: string; text: string; status: ChannelStatus; at?: string }
  /** Work another captain handed over. */
  | { kind: "handoff"; id: string; name: string; text: string; at?: string }
  /** The job a child captain was started with. `id` is its parent. */
  | { kind: "brief"; id: string; name: string; text: string; at?: string }
  /** A quiet line between posts, such as a routine starting. */
  | { kind: "note"; name: string; text: string; at?: string };

const QUIET = "NO_UPDATE";

function quietCore(text: string): string {
  return text.trim().replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, "").toUpperCase();
}

/** The reply a routine gives when nothing needs attention. */
export function isQuietReply(text: string): boolean {
  return quietCore(text) === QUIET;
}

export function isAutoAuthor(author: string): boolean {
  return author === "wake" || author === "routine" || author === "handoff" || author === CHILD_START;
}

/** Opens an automatic turn the user asked to run again. Mirrors `captain_runtime/retry.rs`. */
export const RETRY_HEAD = "[Retry requested by the user.";

/** Automatic prompts open with a bracketed instruction for the model. */
export function autoBody(text: string): string {
  if (!text.startsWith("[")) return text;
  const cut = text.indexOf("]\n\n");
  return cut < 0 ? text : text.slice(cut + 3).trim();
}

/** Whether this turn ends quietly without anyone posting in between. */
export function quietTurn(messages: readonly ChatMessage[], index: number): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i];
    if (next.role === "user") return false;
    if (next.role !== "assistant") continue;
    if (next.author_kind === "teammate") return false;
    if (next.tool_calls?.some((call) => call.name === "ask_user" || call.name === "run_macro")) return false;
    const text = String(next.content ?? "").trim();
    if (text && !next.tool_calls?.length) return isQuietReply(text);
  }
  return false;
}

function autoItems(message: ChatMessage, author: string, text: string): ChannelItem[] {
  const name = String(message.author_name ?? "").trim();
  const body = autoBody(text);
  if (text.startsWith(RETRY_HEAD)) {
    const what = author === "handoff" ? `handoff${name ? ` from ${name}` : ""}` : author === "routine" ? name || "routine" : author === CHILD_START ? `the job${name ? ` from ${name}` : ""}` : "follow-up";
    return [{ kind: "note", name, text: `Retrying ${what}` }];
  }
  if (author === CHILD_START) {
    const brief = childBrief(text);
    return [{ kind: "brief", id: String(message.author_id ?? "").trim(), name: name || brief.parent || "Another captain", text: brief.task }];
  }
  if (author === "routine") {
    const what = body.startsWith("Follow-up ") ? "Follow-up" : "Routine";
    return [{ kind: "note", name, text: name ? `${what}: ${name}` : what }];
  }
  if (author === "handoff") {
    return [{ kind: "handoff", id: String(message.author_id ?? "").trim(), name: name || "Another captain", text: body }];
  }
  // Members post their own reports. A report from another captain only lives here.
  // Child reports fold into their cards in the feed.
  const { rest } = splitChildReports(body);
  const report = /^(.+?) finished the work you handed over: /m.exec(rest);
  if (!report) return [];
  return [{ kind: "handoff", id: "", name: report[1], text: rest.slice(report.index + report[0].length).trim() || "Done." }];
}

/** The feed for a captain chat. Tool attempts stay out of it. */
export function channelItems(messages: ChatMessage[]): ChannelItem[] {
  return channelRows(messages).map((row) => row.item);
}

/** `channelItems` with the transcript row each item came from. */
export function channelRows(messages: readonly ChatMessage[]): { item: ChannelItem; row: number }[] {
  const pending = unansweredAsk(messages);
  const asked = questionRows(messages);
  const items: ChannelItem[] = [];
  const rows: number[] = [];
  let i = 0;
  const push = (item: ChannelItem) => {
    items.push(item);
    rows.push(i);
  };
  for (; i < messages.length; i++) {
    const message = messages[i];
    const text = String(message.content ?? "").trim();
    const author = String(message.author_kind ?? "").trim();
    if (message.role === "user") {
      if (!text) continue;
      if (isAutoAuthor(author)) {
        if (author === "routine" && quietTurn(messages, i)) continue;
        for (const item of autoItems(message, author, text)) push(withAt(item, messageAt(message)));
        continue;
      }
      const prev = items[items.length - 1];
      if (prev?.kind === "user" && prev.text === text) continue;
      push(withAt({ kind: "user", text }, messageAt(message)));
      continue;
    }
    if (message.role !== "assistant" || !text) continue;
    if (author === "teammate") {
      push(
        withAt(
          {
            kind: "teammate",
            id: String(message.author_id ?? "").trim(),
            name: String(message.author_name ?? "").trim() || "Teammate",
            text,
            status: statusFromPost(text),
          },
          messageAt(message),
        ),
      );
      continue;
    }
    if (author !== "captain" && author !== "") continue;
    if (isQuietReply(text)) continue;
    if (!asked.has(i) && isWorkingNote(messages, i)) continue;
    push(withAt({ kind: "captain", text, options: [] }, messageAt(message)));
  }
  if (pending) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "captain" && item.text === pending.question) {
        item.options = pending.options;
        break;
      }
    }
  }
  return items.map((item, at) => ({ item, row: rows[at] }));
}

/** A plan update the app recorded for the captain. Mirrors `APP_CALL` in `captain_context.rs`. */
export function isAppCall(message: ChatMessage): boolean {
  if (message.role === "tool") return String(message.tool_call_id ?? "").startsWith("app_");
  const calls = message.tool_calls ?? [];
  return calls.length === 1 && calls[0].name === "set_plan" && String(calls[0].id ?? "").startsWith("app_");
}

/** Text the captain said while calling a tool. The channel shows the answer, not the attempt. */
export function isWorkingNote(messages: readonly ChatMessage[], index: number): boolean {
  const message = messages[index];
  if (message?.tool_calls?.length) return true;
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i];
    if (next.role === "user") return false;
    // The app adds these after a turn has ended.
    if (isAppCall(next)) continue;
    // A later post of its own. A teammate line counts, so it does not erase the note above it.
    if (next.role === "assistant" && String(next.content ?? "").trim() && !next.tool_calls?.length) return false;
    if (next.role === "tool") return true;
    if (next.tool_calls?.some((call) => call.name !== "ask_user")) return true;
  }
  return false;
}

export function statusFromPost(text: string): ChannelStatus {
  const line = text.trim();
  if (/^working\b/i.test(line)) return "working";
  if (/^approved:/i.test(line)) return "working";
  // Long reports may use these words anywhere. Only their opening decides.
  if (/^denied:|^failed:|^couldn't continue:/i.test(line)) return "stopped";
  if (/^needs approval/i.test(line)) return "needs you";
  if (line.length <= 120 && /needs approval/i.test(line)) return "needs you";
  if (line.length <= 200 && /\bstopped\b/i.test(line)) return "stopped";
  return "done";
}

export function shellOnRow(
  item: ChannelItem,
  shell: { chatId: string; command: string } | null,
): boolean {
  if (!shell || item.kind !== "teammate" || item.status !== "needs you") return false;
  if (item.id && item.id === shell.chatId) return true;
  return Boolean(shell.command) && item.text.includes(shell.command);
}

/** The shell wait that belongs on this channel, if a teammate is blocked on it. */
export function channelShell(
  items: ChannelItem[],
  waits: { chatId: string; command: string }[],
  childIds: string[] = [],
): { chatId: string; command: string } | null {
  for (const item of items) {
    if (item.kind !== "teammate" || item.status !== "needs you") continue;
    const match = waits.find(
      (wait) => (item.id && wait.chatId === item.id) || (wait.command && item.text.includes(wait.command)),
    );
    if (match) return match;
  }
  const children = new Set(childIds.filter(Boolean));
  return waits.find((wait) => children.has(wait.chatId)) ?? null;
}

/** `channelShell` straight from a captain's transcript. Skips reading it while nothing waits. */
export function transcriptShell(
  messages: ChatMessage[],
  waits: { chatId: string; command: string }[],
  rows: readonly { id: string; parent_id?: string | null }[],
  captainId: string,
): { chatId: string; command: string } | null {
  if (!waits?.length) return null;
  return channelShell(channelItems(messages), waits, rows.filter((row) => row.parent_id === captainId).map((row) => row.id));
}

function messageAt(message: ChatMessage): string {
  return String(message.finishedAt ?? "").trim();
}

function withAt<T extends ChannelItem>(item: T, at: string): T {
  return at ? { ...item, at } : item;
}

/** Rows that hold a question the captain asked. They stay in the channel after the answer. */
function questionRows(messages: readonly ChatMessage[]): Set<number> {
  const rows = new Set<number>();
  let open = new Set<string>();
  messages.forEach((message, index) => {
    if (message?.role !== "assistant") return;
    if (message.tool_calls?.length) {
      open = new Set();
      for (const call of message.tool_calls) {
        if (call.name !== "ask_user") continue;
        const parsed = parseAskUserArgs(call.arguments);
        if (!("error" in parsed)) open.add(parsed.question);
      }
      return;
    }
    const author = String(message.author_kind ?? "").trim();
    if (author !== "captain" && author !== "") return;
    if (open.delete(String(message.content ?? "").trim())) {
      rows.add(index);
      open.clear();
    }
  });
  return rows;
}

/** The `ask_user` call still waiting. A turn pauses on the first valid question of a round. */
export function pendingAsk(
  messages: readonly ChatMessage[],
): { id: string; index: number; question: string; options: string[] } | null {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message?.role !== "tool") continue;
    const id = String(message.tool_call_id ?? "").trim();
    if (id) answered.add(id);
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      if (call.name !== "ask_user" || !call.id || answered.has(call.id)) continue;
      const parsed = parseAskUserArgs(call.arguments);
      if ("error" in parsed) continue;
      return { id: call.id, index, ...parsed };
    }
  }
  return null;
}

function unansweredAsk(messages: readonly ChatMessage[]): { question: string; options: string[] } | null {
  const pending = pendingAsk(messages);
  if (!pending) return null;
  // The answer is on screen before the turn records it as the result.
  for (let i = pending.index + 1; i < messages.length; i++) {
    if (messages[i]?.role === "user") return null;
  }
  return pending;
}

export type TeamSource = {
  id: string;
  parent_id?: string | null;
  kind?: string | null;
  title?: string | null;
  instructions?: string | null;
  preview?: string | null;
  model?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type TeamMemberStatus = ChannelStatus | "waiting";

export type TeamMember = {
  id: string;
  name: string;
  role: string;
  roleLabel: string;
  preview: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  status: TeamMemberStatus;
};

/** Role stored on a teammate as `role:scout`, possibly followed by a `verify:` line. Anything else stays a teammate. */
export function teammateRole(instructions: string | null | undefined): { id: string; label: string } {
  const raw = String(instructions ?? "").trim().toLowerCase().split("\n")[0].trim();
  const role = raw.startsWith("role:") ? raw.slice(5).trim() : raw;
  if (isRole(role)) {
    return { id: role, label: ROLE_TITLE[role] };
  }
  return { id: "", label: "Teammate" };
}

/** Latest post wins, unless the member is still running or blocked. */
export function memberStatus(id: string, posts: readonly ChannelItem[], running: boolean): TeamMemberStatus {
  let status: ChannelStatus | "" = "";
  for (let i = posts.length - 1; i >= 0; i--) {
    const post = posts[i];
    if (post?.kind === "teammate" && post.id === id) {
      status = post.status;
      break;
    }
  }
  return settledStatus(status, running);
}

function settledStatus(status: ChannelStatus | "", running: boolean): TeamMemberStatus {
  if (status === "needs you" || status === "stopped") return status;
  if (running) return "working";
  return status || "waiting";
}

/** Teammates of one captain, oldest first. */
export function teamMembers(
  rows: readonly TeamSource[],
  parentId: string,
  posts: readonly ChannelItem[],
  runningIds: ReadonlySet<string>,
): TeamMember[] {
  const parent = parentId.trim();
  if (!parent) return [];
  const members: TeamMember[] = [];
  const latest = new Map<string, ChannelStatus>();
  for (const post of posts) if (post?.kind === "teammate") latest.set(post.id, post.status);
  const statusOf = (id: string) => settledStatus(latest.get(id) ?? "", runningIds.has(id));
  for (const row of rows) {
    if (row.kind !== "teammate" || String(row.parent_id ?? "").trim() !== parent) continue;
    const id = String(row.id ?? "").trim();
    if (!id) continue;
    const role = teammateRole(row.instructions);
    members.push({
      id,
      name: String(row.title ?? "").trim() || role.label,
      role: role.id,
      roleLabel: role.label,
      preview: String(row.preview ?? "").trim().replace(/\s*\(Check level: (?:none|light|full)\)$/, ""),
      model: String(row.model ?? "").trim(),
      createdAt: String(row.created_at ?? "").trim(),
      updatedAt: String(row.updated_at ?? "").trim(),
      status: statusOf(id),
    });
  }
  const seen = new Set(members.map((member) => member.id));
  for (const post of posts) {
    if (post.kind !== "teammate" || !post.id || seen.has(post.id)) continue;
    seen.add(post.id);
    const role = teammateRole(post.name);
    members.push({
      id: post.id,
      name: post.name,
      role: role.id,
      roleLabel: role.id ? role.label : "Teammate",
      preview: post.text,
      model: "",
      createdAt: post.at ?? "",
      updatedAt: post.at ?? "",
      status: statusOf(post.id),
    });
  }
  members.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  return members;
}

/** Apply what the runtime knows: live members, their progress, and open approvals. */
export function withLiveTeam(
  members: readonly TeamMember[],
  live: readonly { id: string; name: string; role: string; status: string; started_at: number }[],
  waiting: ReadonlySet<string>,
): TeamMember[] {
  const byId = new Map(live.map((row) => [row.id, row]));
  const out = members.map((member) => {
    const now = byId.get(member.id);
    const waitingNow = waiting.has(member.id);
    if (!now) {
      return waitingNow ? { ...member, status: "needs you" as const } : member;
    }
    byId.delete(member.id);
    const role = teammateRole(now.role);
    return {
      ...member,
      role: role.id || member.role,
      roleLabel: role.id ? role.label : member.roleLabel,
      preview: now.status || member.preview,
      status: (waitingNow ? "needs you" : "working") as TeamMemberStatus,
    };
  });
  for (const now of byId.values()) {
    const role = teammateRole(now.role);
    const at = now.started_at ? new Date(now.started_at).toISOString() : "";
    out.push({
      id: now.id,
      name: now.name || role.label,
      role: role.id,
      roleLabel: role.label,
      preview: now.status,
      model: "",
      createdAt: at,
      updatedAt: at,
      status: waiting.has(now.id) ? "needs you" : "working",
    });
  }
  return out;
}

/** `view` opens a tab of the panel instead of a member. */
type MemberPick = { captainId: string; memberId: string; nonce: number; view?: "routines" | "memory" };
let memberPick: MemberPick = { captainId: "", memberId: "", nonce: 0 };
const memberPickListeners = new Set<() => void>();

/** Open this member in the captain's team panel. */
export function focusCaptainMember(captainId: string, memberId: string): void {
  const captain = captainId.trim();
  const member = memberId.trim();
  if (!captain || !member) return;
  memberPick = { captainId: captain, memberId: member, nonce: memberPick.nonce + 1 };
  for (const listener of memberPickListeners) listener();
}

/** Open the routines or memory tab of the captain's panel. */
export function focusCaptainPanel(captainId: string, view: "routines" | "memory"): void {
  if (!captainId.trim()) return;
  memberPick = { captainId: captainId.trim(), memberId: "", nonce: memberPick.nonce + 1, view };
  for (const listener of memberPickListeners) listener();
}

export function captainMemberPick(): MemberPick {
  return memberPick;
}

export function subscribeCaptainMember(listener: () => void): () => void {
  memberPickListeners.add(listener);
  return () => memberPickListeners.delete(listener);
}

/** Teammates first, then the captain. Duplicate rows count once. */
export function captainRemovalIds(
  rows: readonly { id?: string | null; parent_id?: string | null }[],
  captainId: string,
): string[] {
  const id = captainId.trim();
  if (!id) return [];
  const seen = new Set<string>();
  const children: string[] = [];
  for (const row of rows) {
    const child = String(row.id ?? "").trim();
    if (!child || child === id || seen.has(child)) continue;
    if (String(row.parent_id ?? "").trim() !== id) continue;
    seen.add(child);
    children.push(child);
  }
  return [...children, id];
}

export function channelPost(text: string): string {
  const collapsed = text
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return collapsed.length > 500 ? collapsed.slice(0, 500) : collapsed;
}
