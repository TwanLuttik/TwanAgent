import type { ChatMessage } from "./chat-types.ts";
import { parseToolArgs } from "./tool-text.ts";
import { agentNameFor } from "./provider.ts";
import { permissionSystemLine, type PermissionMode } from "./permission.ts";

export const SUBAGENT_TYPES = ["general-purpose", "explore", "plan"] as const;
export type SubagentType = (typeof SUBAGENT_TYPES)[number];
export type SubagentStatus = "running" | "done" | "error" | "stopped";

export type SubagentRecord = {
  id: string;
  /** Tool call that spawned this agent, so the transcript row can open it while it runs. */
  callId: string;
  description: string;
  type: SubagentType;
  status: SubagentStatus;
  prompt: string;
  streamText: string;
  streamReasoning: string;
  tools: string[];
  messages: ChatMessage[];
  summary: string;
  error?: string;
};

export type SubagentEvent =
  | { type: "start"; record: SubagentRecord }
  | { type: "delta"; id: string; text: string }
  | { type: "reasoning"; id: string; text: string; append?: boolean }
  | { type: "tool"; id: string; label: string }
  | { type: "update"; id: string; messages: ChatMessage[] }
  | { type: "done"; id: string; status: Exclude<SubagentStatus, "running">; summary: string; messages: ChatMessage[] }
  | { type: "error"; id: string; error: string };

export type SpawnArgs = {
  prompt: string;
  description: string;
  subagentType: SubagentType;
};

export function parseSubagentType(raw: unknown): SubagentType {
  if (raw === "explore" || raw === "plan" || raw === "general-purpose") return raw;
  return "general-purpose";
}

export function parseSpawnArgs(raw: string): SpawnArgs {
  const args = parseToolArgs(raw);
  const prompt = String(args.prompt ?? "").trim();
  const description = String(args.description ?? "").trim() || "Subagent";
  return {
    prompt,
    description: description.slice(0, 80),
    subagentType: parseSubagentType(args.subagent_type ?? args.subagentType),
  };
}

export function childCanUseTool(type: SubagentType, name: string): boolean {
  if (name === "spawn_subagent" || name === "todo_write") return false;
  if (name === "enter_plan_mode" || name === "exit_plan_mode") return false;
  if (type === "explore" || type === "plan") {
    return name !== "write_file" && name !== "edit_file" && name !== "run_command" && name !== "run_interactive" && name !== "request_credential";
  }
  return true;
}

export function summarizeSubagent(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant" && (msg.content ?? "").trim()) return String(msg.content).trim();
  }
  return "Subagent finished with no summary.";
}

export function subagentTranscript(agent: SubagentRecord): string[] {
  const parts: string[] = [];
  for (const msg of agent.messages) {
    if (msg.role !== "assistant") continue;
    const thought = String(msg.reasoning ?? "").trim();
    if (thought) parts.push(thought);
    const text = String(msg.content ?? "").trim();
    if (text) parts.push(text);
  }
  const liveThought = agent.streamReasoning.trim();
  if (liveThought && parts[parts.length - 1] !== liveThought) parts.push(agent.streamReasoning);
  const live = agent.streamText.trim();
  if (live) parts.push(agent.streamText);
  else if (parts.length === 0 && agent.summary.trim()) parts.push(agent.summary);
  return parts;
}

export function subagentSystemPrompt(
  workspace: string,
  type: SubagentType,
  description: string,
  permission: PermissionMode = "ask",
  _knowledge?: string,
  modelId?: string,
): ChatMessage {
  const limits =
    type === "explore"
      ? "You are an explore agent. Search with grep and glob, read files, and use the web, but do not edit files or run shell commands."
      : type === "plan"
        ? "You are a plan agent. Search with grep and glob, explore the codebase and the web, then produce a structured plan. Do not edit files or run shell commands."
        : "You are a general-purpose subagent. Inspect and edit this folder as needed.";
  const name = agentNameFor(modelId ?? "");
  const id = (modelId ?? "").trim();
  const who = name && id
    ? `You are ${name} (${id}), a ${type} subagent in TwanAgent.`
    : name
      ? `You are ${name}, a ${type} subagent in TwanAgent.`
      : `You are a ${type} subagent in TwanAgent.`;
  return {
    role: "system",
    content: `${who}
Workspace: ${workspace}
Task: ${description}
${limits}
${permissionSystemLine(permission)}
Be concise. End with a clear summary of findings or work done.`,
  };
}

export function emptySubagent(partial: {
  id: string;
  description: string;
  type: SubagentType;
  prompt: string;
  callId?: string;
}): SubagentRecord {
  return {
    id: partial.id,
    callId: partial.callId?.trim() ?? "",
    description: partial.description,
    type: partial.type,
    status: "running",
    prompt: partial.prompt,
    streamText: "",
    streamReasoning: "",
    tools: [],
    messages: [],
    summary: "",
  };
}

export { subagentToolResult, subagentConversationIdFromResult } from "./tool-text.ts";

export function isSubagentLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed === "Subagent" || trimmed.startsWith("Subagent:") || trimmed.startsWith("Subagent ");
}

/** Task name on the conversation row. "Subagent: Find parser" becomes "Find parser". */
export function subagentCardTitle(label: string): string {
  const rest = label.trim().replace(/^Subagent\s*:?\s*/i, "").trim();
  return rest || "Subagent";
}

/**
 * Which conversation a subagent row opens.
 * A finished result wins. While it is still running, the live agent matched by tool call does.
 */
export type SubagentRun = { activity: string; startedAt: number };

/** Latest tool label and the clock for a subagent row in the parent transcript. */
export function subagentRunInfo(
  agents: readonly { id: string; tools: readonly string[] }[],
  running: Readonly<Record<string, { startedAt?: number } | undefined>>,
): Record<string, SubagentRun> {
  const runs: Record<string, SubagentRun> = {};
  for (const agent of agents) {
    if (!agent.id) continue;
    runs[agent.id] = {
      activity: agent.tools[agent.tools.length - 1]?.trim() ?? "",
      startedAt: running[agent.id]?.startedAt ?? 0,
    };
  }
  return runs;
}

export function subagentOpenId(
  label: string,
  stored: string,
  callId: string,
  agents: readonly { id: string; callId?: string }[],
): string {
  if (!isSubagentLabel(label)) return "";
  const saved = stored.trim();
  if (saved) return saved;
  const id = callId.trim();
  if (!id) return "";
  return agents.find((agent) => agent.callId === id)?.id ?? "";
}

/** One `subagent` event from a local turn. The page turns this into a dock update. */
export function subagentFromLocalEvent(raw: string): SubagentEvent | null {
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    body = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const id = String(body.id ?? "").trim();
  const kind = String(body.event ?? "").trim();
  if (!id || !kind) return null;
  if (kind === "start") {
    const type = parseSubagentType(body.type);
    const description = String(body.description ?? "").trim() || "Subagent";
    return {
      type: "start",
      record: emptySubagent({
        id,
        callId: String(body.callId ?? body.call_id ?? "").trim(),
        description: description.slice(0, 80),
        type,
        prompt: String(body.prompt ?? ""),
      }),
    };
  }
  if (kind === "delta") return { type: "delta", id, text: String(body.text ?? "") };
  if (kind === "reasoning") {
    return {
      type: "reasoning",
      id,
      text: String(body.text ?? ""),
      append: body.append === true,
    };
  }
  if (kind === "tool") {
    const label = String(body.label ?? "").trim();
    return label ? { type: "tool", id, label } : null;
  }
  if (kind === "update") {
    return { type: "update", id, messages: localSubagentMessages(body.messages) };
  }
  if (kind === "error") return { type: "error", id, error: String(body.error ?? "Subagent failed.") };
  if (kind === "done") {
    const status = body.status === "stopped" || body.status === "error" ? body.status : "done";
    return {
      type: "done",
      id,
      status,
      summary: String(body.summary ?? ""),
      messages: localSubagentMessages(body.messages),
    };
  }
  return null;
}

function localSubagentMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is ChatMessage => {
    if (!row || typeof row !== "object") return false;
    const role = (row as { role?: unknown }).role;
    return role === "assistant" || role === "user" || role === "tool" || role === "system";
  });
}

export function applySubagentEvent(rows: SubagentRecord[], event: SubagentEvent): SubagentRecord[] {
  if (event.type === "start") {
    if (rows.some((row) => row.id === event.record.id)) return rows;
    return [...rows, event.record];
  }
  return rows.map((row) => {
    if (row.id !== event.id) return row;
    if (event.type === "delta") return { ...row, streamText: row.streamText + event.text };
    if (event.type === "reasoning") {
      return {
        ...row,
        streamReasoning: event.append ? row.streamReasoning + event.text : event.text,
      };
    }
    if (event.type === "tool") return { ...row, tools: [...row.tools, event.label] };
    if (event.type === "update") {
      // The transcript now has these calls. Keeping the live labels painted them
      // again under the next thought, with names that did not match the saved ones.
      return { ...row, messages: event.messages, streamText: "", streamReasoning: "", tools: [] };
    }
    if (event.type === "done") {
      return {
        ...row,
        status: event.status,
        summary: event.summary,
        messages: event.messages,
        streamText: "",
        streamReasoning: "",
        tools: [],
      };
    }
    return { ...row, status: row.status === "running" ? "error" : row.status, error: event.error };
  });
}

export function subagentTypeLabel(type: SubagentType): string {
  if (type === "explore") return "Explore";
  if (type === "plan") return "Plan";
  return "General";
}

export type SubagentDockState = {
  agents: SubagentRecord[];
  expanded: Record<string, boolean>;
};

export function emptySubagentDock(): SubagentDockState {
  return { agents: [], expanded: {} };
}

/** Open flags follow the conversation that owns the agents. Switching chats must not share one list. */
export function subagentsForChat(
  byChat: ReadonlyMap<string, SubagentDockState> | null | undefined,
  chatId: string,
): SubagentDockState {
  if (!chatId) return emptySubagentDock();
  return byChat?.get(chatId) ?? emptySubagentDock();
}

export function rememberSubagentDock(
  byChat: Map<string, SubagentDockState>,
  chatId: string,
  dock: SubagentDockState,
): void {
  if (!chatId) return;
  if (dock.agents.length === 0) {
    byChat.delete(chatId);
    return;
  }
  byChat.set(chatId, dock);
}

export function applySubagentToChat(
  byChat: Map<string, SubagentDockState>,
  chatId: string,
  event: SubagentEvent,
): SubagentDockState {
  const prev = subagentsForChat(byChat, chatId);
  const agents = applySubagentEvent(prev.agents, event);
  const expanded = expandedAfterEvent(prev.expanded, event);
  const next = { agents, expanded };
  rememberSubagentDock(byChat, chatId, next);
  return next;
}

/** A new agent opens. A finished or failed agent closes its window. */
function expandedAfterEvent(expanded: Record<string, boolean>, event: SubagentEvent): Record<string, boolean> {
  if (event.type === "start") return { ...expanded, [event.record.id]: true };
  if (event.type === "done" || event.type === "error") return { ...expanded, [event.id]: false };
  return expanded;
}

export function toggleSubagentExpanded(
  byChat: Map<string, SubagentDockState>,
  chatId: string,
  agentId: string,
): SubagentDockState {
  const prev = subagentsForChat(byChat, chatId);
  const next = {
    agents: prev.agents,
    expanded: { ...prev.expanded, [agentId]: !prev.expanded[agentId] },
  };
  rememberSubagentDock(byChat, chatId, next);
  return next;
}
