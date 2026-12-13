import type { ChatMessage } from "./chat-types.ts";

/** A hidden note the bot model reads. The thread does not show it as a message. */
export const BOT_STATUS_PREFIX = "[[bot-status]]";

export type BotTaskStatus = "running" | "done" | "failed" | "needs-you";

export type BotPaneTask = {
  id: string;
  title: string;
  updatedAt: string;
  preview: string;
  status: BotTaskStatus;
};

/** Tasks this bot has run, newest finished work last. A live wait or turn wins over a saved note. */
export function botPaneTasks(
  rows: readonly { id: string; title?: string; updated_at?: string; preview?: string }[],
  items: readonly BotThreadItem[],
  runningIds: Readonly<Record<string, unknown>> = {},
  waitingIds: ReadonlySet<string> = new Set(),
): BotPaneTask[] {
  const noted = new Map<string, BotTaskStatus>();
  for (const item of items) {
    if (item.kind !== "task" || !item.conversationId) continue;
    noted.set(item.conversationId, item.status);
  }
  const tasks = rows.map((row) => {
    const saved = noted.get(row.id);
    const status: BotTaskStatus = waitingIds.has(row.id)
      ? "needs-you"
      : row.id in runningIds
        ? "running"
        : saved === "failed"
          ? "failed"
          : "done";
    const title = row.title?.trim() || "Task";
    const preview = row.preview?.trim() || "";
    return {
      id: row.id,
      title,
      updatedAt: row.updated_at ?? "",
      preview: preview && preview !== title ? preview : "",
      status,
    };
  });
  const rank = (status: BotTaskStatus) => (status === "needs-you" ? 0 : status === "running" ? 1 : 2);
  tasks.sort((a, b) => {
    const order = rank(a.status) - rank(b.status);
    if (order !== 0) return order;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.title.localeCompare(b.title);
  });
  return tasks;
}

export type BotThreadItem =
  | { kind: "text"; role: "user" | "assistant"; text: string }
  | {
      kind: "task";
      id: string;
      title: string;
      status: BotTaskStatus;
      prompt: string;
      /** The background chat. Empty until start_task returns. */
      conversationId?: string;
    };

/** Bubbles and task rows. Tool calls stay off the thread, except a task the bot started. */
export function botThreadItems(messages: readonly ChatMessage[]): BotThreadItem[] {
  const items: BotThreadItem[] = [];
  const taskAt = new Map<string, number>();
  for (const message of messages) {
    if (message.role === "tool") {
      const id = message.tool_call_id?.trim() ?? "";
      const index = taskAt.get(id);
      if (index == null) continue;
      const item = items[index];
      if (item?.kind !== "task") continue;
      const payload = toolPayload(message.content);
      if (payload.failure) {
        items[index] = { kind: "text", role: "assistant", text: payload.failure };
        taskAt.delete(id);
        continue;
      }
      if (payload.conversationId) item.conversationId = payload.conversationId;
      if (payload.status) item.status = payload.status;
      continue;
    }
    if (message.role === "user") {
      const text = String(message.content ?? "").trim();
      if (!text || text.startsWith(BOT_STATUS_PREFIX)) {
        if (text.startsWith(BOT_STATUS_PREFIX)) applyStatusNote(items, text);
        continue;
      }
      items.push({ kind: "text", role: "user", text });
      continue;
    }
    if (message.role !== "assistant") continue;
    const text = String(message.content ?? "").trim();
    if (text) items.push({ kind: "text", role: "assistant", text });
    for (const call of message.tool_calls ?? []) {
      if (call.name !== "start_task") continue;
      const parsed = parseTaskArgs(call.arguments);
      taskAt.set(call.id, items.length);
      items.push({
        kind: "task",
        id: call.id,
        title: parsed.title || "Task",
        status: "running",
        prompt: parsed.prompt,
      });
    }
  }
  return items;
}

export function isBotChat(
  id: string,
  conversations: readonly { id: string; kind?: string | null }[],
  groups: readonly { conversations: readonly { id: string; kind?: string | null }[] }[],
  homes: readonly { id: string }[] = [],
): boolean {
  if (!id) return false;
  if (homes.some((row) => row.id === id)) return true;
  const here = conversations.find((row) => row.id === id);
  if (here) return here.kind === "bot";
  for (const group of groups) {
    const row = group.conversations.find((item) => item.id === id);
    if (row) return row.kind === "bot";
  }
  return false;
}

function parseTaskArgs(raw: string): { title: string; prompt: string } {
  try {
    const value = JSON.parse(raw) as { title?: unknown; prompt?: unknown };
    return {
      title: typeof value.title === "string" ? value.title.trim() : "",
      prompt: typeof value.prompt === "string" ? value.prompt.trim() : "",
    };
  } catch {
    return { title: "", prompt: "" };
  }
}

function toolPayload(content: string | null | undefined): {
  status: BotTaskStatus | "";
  conversationId: string;
  failure: string;
} {
  const text = String(content ?? "").trim();
  if (!text) return { status: "", conversationId: "", failure: "" };
  try {
    const value = JSON.parse(text) as { status?: unknown; error?: unknown; conversationId?: unknown };
    if (value && typeof value === "object") {
      const conversationId = typeof value.conversationId === "string" ? value.conversationId.trim() : "";
      if (value.error) return { status: "failed", conversationId, failure: "" };
      const status = value.status;
      if (status === "done" || status === "failed" || status === "needs-you" || status === "running") {
        return { status, conversationId, failure: "" };
      }
      return { status: "", conversationId, failure: "" };
    }
  } catch {
    // A plain error string means the task did not start.
  }
  if (/^error\b/i.test(text) || text.startsWith("Couldn't")) {
    return { status: "failed", conversationId: "", failure: text.replace(/^Error:\s*/i, "") };
  }
  return { status: "", conversationId: "", failure: "" };
}

function applyStatusNote(items: BotThreadItem[], text: string) {
  const raw = text.slice(BOT_STATUS_PREFIX.length).trim();
  try {
    const value = JSON.parse(raw) as { id?: unknown; status?: unknown };
    const id = typeof value.id === "string" ? value.id : "";
    const status = value.status;
    if (!id || (status !== "running" && status !== "done" && status !== "failed" && status !== "needs-you")) return;
    const item = items.find(
      (row) => row.kind === "task" && (row.id === id || row.conversationId === id),
    );
    if (item?.kind === "task") item.status = status;
  } catch {
    // A broken note stays hidden.
  }
}
