import type { ChatMessage } from "./chat-types.ts";
import { childCanUseTool } from "./subagent.ts";
import { parseToolArgs } from "./tool-text.ts";

export type CaptainRole = "scout" | "builder" | "reviewer";

const ROLE_TITLE: Record<CaptainRole, string> = {
  scout: "Scout",
  builder: "Builder",
  reviewer: "Reviewer",
};

const CAPTAIN_TOOLS = new Set([
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "web_search",
  "run_command",
  "assign",
  "ask_user",
  "stop_member",
]);

/** Tools a captain must never run, even if a later catalog adds aliases. */
const CAPTAIN_DENIED = new Set(["write_file", "edit_file", "git_commit", "spawn_subagent"]);

export function parseAssignArgs(
  raw: string,
): { role: CaptainRole; task: string; name: string } | { error: string } {
  const args = parseToolArgs(raw);
  const role = args.role;
  if (role !== "scout" && role !== "builder" && role !== "reviewer") {
    return { error: "role must be scout, builder, or reviewer" };
  }
  const task = String(args.task ?? "").trim();
  if (!task) return { error: "task is required" };
  const given = String(args.name ?? "").trim();
  return { role, task, name: given || ROLE_TITLE[role] };
}

export function parseAskUserArgs(
  raw: string,
): { question: string; options: string[] } | { error: string } {
  const args = parseToolArgs(raw);
  const question = String(args.question ?? "").trim();
  if (!question) return { error: "question is required" };
  const options = Array.isArray(args.options)
    ? args.options.map((item) => String(item).trim()).filter(Boolean)
    : [];
  return { question, options };
}

export function captainCanUseTool(name: string): boolean {
  if (CAPTAIN_DENIED.has(name)) return false;
  return CAPTAIN_TOOLS.has(name);
}

/** The captain chat never says it is waiting on a model. */
export function captainActivityLabel(name: string, label: string): string {
  const who = name.trim() || "Captain";
  const text = label.trim();
  if (text === "Thinking" || text === "Thinking…") return `${who} is thinking`;
  if (!text || text === "Waiting for the model") return `${who} is typing`;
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
  if (name === "assign" || name === "ask_user" || name === "stop_member") return false;
  if (role === "builder") return childCanUseTool("general-purpose", name);
  const type = role === "scout" ? "explore" : "plan";
  if (name === "git_commit") return false;
  return childCanUseTool(type, name);
}

/** Short channel text. Trimmed, extra blank lines collapsed, capped at 500 characters. */
export type ChannelStatus = "working" | "needs you" | "done" | "stopped";

export type ChannelItem =
  | { kind: "user"; text: string; at?: string }
  | { kind: "captain"; text: string; options: string[]; at?: string }
  | { kind: "teammate"; id: string; name: string; text: string; status: ChannelStatus; at?: string };

/** The feed for a captain chat. Tool attempts stay out of it. */
export function channelItems(messages: ChatMessage[]): ChannelItem[] {
  const pending = unansweredAsk(messages);
  const items: ChannelItem[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const text = String(message.content ?? "").trim();
    const author = String(message.author_kind ?? "").trim();
    if (message.role === "user") {
      if (!text) continue;
      const prev = items[items.length - 1];
      if (prev?.kind === "user" && prev.text === text) continue;
      items.push(withAt({ kind: "user", text }, messageAt(message)));
      continue;
    }
    if (message.role !== "assistant" || !text) continue;
    if (author === "teammate") {
      items.push(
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
    if (isWorkingNote(messages, i)) continue;
    items.push(withAt({ kind: "captain", text, options: [] }, messageAt(message)));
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
  return items;
}

/** Text the captain said while calling a tool. The channel shows the answer, not the attempt. */
function isWorkingNote(messages: ChatMessage[], index: number): boolean {
  const message = messages[index];
  if (message?.tool_calls?.length) return true;
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i];
    if (next.role === "user") return false;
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
  if (/needs approval/i.test(line)) return "needs you";
  if (/^denied:/i.test(line) || /\bstopped\b/i.test(line)) return "stopped";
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

function messageAt(message: ChatMessage): string {
  return String(message.finishedAt ?? "").trim();
}

function withAt<T extends ChannelItem>(item: T, at: string): T {
  return at ? { ...item, at } : item;
}

function unansweredAsk(messages: ChatMessage[]): { question: string; options: string[] } | null {
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const id = String(message.tool_call_id ?? "").trim();
    if (id) answered.add(id);
  }
  let pending: { question: string; options: string[] } | null = null;
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call.name !== "ask_user" || answered.has(call.id)) continue;
      const parsed = parseAskUserArgs(call.arguments);
      if ("error" in parsed) continue;
      pending = parsed;
    }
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

export type MemberNote = { kind: "task" | "reply" | "tool"; text: string };

/** Role stored on a teammate as `role:scout`. Anything else stays a teammate. */
export function teammateRole(instructions: string | null | undefined): { id: string; label: string } {
  const raw = String(instructions ?? "").trim().toLowerCase();
  const role = raw.startsWith("role:") ? raw.slice(5).trim() : raw;
  if (role === "scout" || role === "builder" || role === "reviewer") {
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
      preview: String(row.preview ?? "").trim(),
      model: String(row.model ?? "").trim(),
      createdAt: String(row.created_at ?? "").trim(),
      updatedAt: String(row.updated_at ?? "").trim(),
      status: memberStatus(id, posts, runningIds.has(id)),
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
      status: memberStatus(post.id, posts, runningIds.has(post.id)),
    });
  }
  members.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  return members;
}

/** The task the captain handed over, then what the member wrote and which tools they used. */
export function memberNotes(messages: readonly ChatMessage[]): { task: string; notes: MemberNote[] } {
  let task = "";
  const notes: MemberNote[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = String(message.content ?? "").trim();
      if (text && !task) task = text;
      continue;
    }
    if (message.role !== "assistant") continue;
    const text = String(message.content ?? "").trim();
    if (text) notes.push({ kind: "reply", text });
    for (const call of message.tool_calls ?? []) {
      const name = String(call.name ?? "").trim();
      if (name) notes.push({ kind: "tool", text: name });
    }
  }
  return { task, notes };
}

type MemberPick = { captainId: string; memberId: string; nonce: number };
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
