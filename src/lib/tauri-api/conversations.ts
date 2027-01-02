import { invoke } from "@tauri-apps/api/core";
import { hostedTranscriptsToWarm, runPool } from "../hosted.ts";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { noteSynced, sharedReads, type HostedStreamFrame, type HostedTurnInfo } from "../hosted-stream.ts";
import { projectKey } from "../project-rows.ts";

export type ConversationSummary = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  kind?: string;
  journey_id?: string | null;
  sort_order?: number;
  effort?: string | null;
  model?: string | null;
  /** Providers that have replied, oldest first, one model id per provider. */
  models_used?: string[] | null;
  context_window?: number | null;
  permission?: string | null;
  archived?: boolean;
  /** Persona text for a bot. Empty on a normal chat. */
  instructions?: string;
  /** Bot that owns this background task. Empty on a normal chat. */
  parent_id?: string | null;
  /** Claude login this chat sends with. Empty is the default key. */
  provider_account?: string | null;
  /** Latest user or assistant line, flattened. Empty when the chat has none. */
  preview?: string;
};
export type Compaction = {
  summary: string;
  through: number;
};
export type Conversation = ConversationSummary & {
  messages: unknown[];
  context_usage?: ApiChatUsage | null;
  compaction?: Compaction | null;
  /** Read through the incremental sync, so it is the server's exact copy. */
  synced?: boolean;
};
export type Journey = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  sort_order: number;
  collapsed: boolean;
  color?: string;
};
export type SidebarItem = { kind: "journey" | "conversation" | string; id: string };
export type ToolCall = { id: string; name: string; arguments: string };
export type ApiThinkingBlock = {
  type: "thinking" | "redacted_thinking" | string;
  thinking?: string;
  signature?: string;
  data?: string;
};
export type ApiChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

async function hostedFrame(workspace: string, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  const raw = await hostedCall(workspace, frame);
  return JSON.parse(raw) as Record<string, unknown>;
}

function usedModelsFromHosted(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const models = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  return models.length ? models : undefined;
}

function summaryFromHosted(row: Record<string, unknown>): ConversationSummary {
  return {
    id: String(row.id ?? ""),
    title: String(row.title ?? "Chat"),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    kind: String(row.kind ?? "chat"),
    journey_id: (row.journey_id as string | null | undefined) ?? null,
    sort_order: Number(row.sort_order ?? 0),
    effort: (row.effort as string | null | undefined) ?? null,
    model: (row.model as string | null | undefined) ?? null,
    models_used: usedModelsFromHosted(row.models_used),
    context_window: (row.context_window as number | null | undefined) ?? null,
    permission: (row.permission as string | null | undefined) ?? null,
    archived: Boolean(row.archived),
    instructions: typeof row.instructions === "string" ? row.instructions : "",
    parent_id: (row.parent_id as string | null | undefined) ?? null,
  };
}

/** The last server chat list. Transcript bodies stay in the per-chat cache. */
export async function hostedSidebarCached(
  workspace: string,
): Promise<{ conversations: ConversationSummary[]; journeys: Journey[] }> {
  const [conversations, journeys] = await invoke<
    [ConversationSummary[], Journey[]]
  >("hosted_sidebar_cached", { workspace });
  return {
    conversations: conversations ?? [],
    journeys: journeys ?? [],
  };
}

/** The last transcript saved for one cloud chat. Null until that chat has been opened here. */
export function hostedConversationCached(workspace: string, id: string): Promise<Conversation | null> {
  return invoke("hosted_conversation_cached", { workspace, id });
}

/** Cloud chats live on the paired server. The local mount database is not used. Messages are cached with the list. */
export async function listHostedConversations(workspace: string): Promise<ConversationSummary[]> {
  // `list_conversations` is the frame every paired server already accepts.
  // A newer frame name fails on a server that has not been updated.
  const frame = await hostedFrame(workspace, { type: "list_conversations" });
  const rows = Array.isArray(frame.rows) ? frame.rows : [];
  return rows.map((row) => summaryFromHosted(row as Record<string, unknown>));
}

const hostedWarmSeen = new Set<string>();

/**
 * Download transcripts the window does not have yet.
 * `skip` is the chat already being opened, so this queue cannot start ahead of it.
 * Two at a time leaves the connection free for the conversation on screen.
 */
export function warmHostedTranscripts(
  workspace: string,
  ids: readonly string[],
  skip: ReadonlySet<string> = new Set(),
): void {
  const prefix = `${projectKey(workspace)}\t`;
  const seen = new Set<string>();
  for (const key of hostedWarmSeen) {
    if (key.startsWith(prefix)) seen.add(key.slice(prefix.length));
  }
  const todo = hostedTranscriptsToWarm(ids, skip, seen);
  for (const id of todo) hostedWarmSeen.add(`${prefix}${id}`);
  void runPool(todo, 2, async (id) => {
    try {
      await getHostedConversation(workspace, id);
    } catch {
      hostedWarmSeen.delete(`${prefix}${id}`);
    }
  });
}

const hostedReads = sharedReads<Conversation>();

/** Reads of one chat that overlap share a single request. */
export function getHostedConversation(workspace: string, id: string, fresh = false): Promise<Conversation> {
  return hostedReads(`${projectKey(workspace)}\t${id}`, id, () => readHostedConversation(workspace, id), fresh);
}

async function readHostedConversation(workspace: string, id: string): Promise<Conversation> {
  const frame = await hostedFrame(workspace, { type: "get_conversation", id });
  const row = frame;
  const synced = row.synced === true;
  noteSynced(id, synced);
  return {
    ...summaryFromHosted(row),
    messages: Array.isArray(row.messages) ? row.messages : [],
    ...(synced ? { synced, context_usage: (row.context_usage as ApiChatUsage | undefined) ?? null } : {}),
  };
}

/** Discover and follow running server turns. `supported` is false on an older server. */
export function hostedStream(
  op: "watch" | "attach" | "detach" | "cancel",
  streamId: string,
  workspace = "",
  conversationId = "",
): Promise<{ supported: boolean; turns?: HostedTurnInfo[] }> {
  return invoke("hosted_stream", { op, stream_id: streamId, workspace, conversation_id: conversationId });
}

const streamListeners = new Map<string, (frame: HostedStreamFrame) => void>();
let streamListening: Promise<UnlistenFn> | null = null;

export async function onHostedStream(streamId: string, fn: (frame: HostedStreamFrame) => void): Promise<() => void> {
  streamListening ??= listen<HostedStreamFrame>("dev-hosted-turn", (ev) => {
    streamListeners.get(ev.payload.stream_id)?.(ev.payload);
  }).catch((error: unknown) => {
    streamListening = null;
    throw error;
  });
  await streamListening;
  streamListeners.set(streamId, fn);
  return () => {
    streamListeners.delete(streamId);
  };
}

export type SidebarProject = {
  path: string;
  name: string;
  remote?: boolean;
  conversations: ConversationSummary[];
  journeys: Journey[];
};

/** Every indexed project, in sidebar order, with the chats already copied into the app database. */
export function sidebarSnapshot(): Promise<SidebarProject[]> {
  return invoke("sidebar_snapshot");
}

export function listConversations(workspace: string): Promise<ConversationSummary[]> {
  return invoke("list_conversations", { workspace });
}

/** A cloud chat is found by id. The mount path is not the store. */
export function getConversationById(id: string): Promise<Conversation> {
  return invoke("get_conversation", { id });
}

export function getConversation(
  workspace: string,
  id: string,
  tailMessages?: number,
  headOnly = false,
): Promise<Conversation> {
  const limit = !headOnly && tailMessages && tailMessages > 0 ? Math.floor(tailMessages) : null;
  return invoke("get_conversation", {
    id,
    workspace: workspace || null,
    tailMessages: limit,
    tail_messages: limit,
    headOnly,
    head_only: headOnly,
  });
}

/**
 * The `todo_write` calls of each chat's latest turn, by chat id. Chats without any are left out.
 * An empty workspace finds cloud chats by id.
 */
export function conversationTodos(workspace: string, ids: string[]): Promise<Record<string, ToolCall[]>> {
  return invoke("conversation_todos", { workspace: workspace || null, ids });
}

export function saveConversation(workspace: string, conversation: Conversation): Promise<Conversation> {
  return invoke("save_conversation", { workspace, conversation });
}

export function reorderConversations(
  workspace: string,
  ids: string[],
): Promise<ConversationSummary[]> {
  return invoke("reorder_conversations", { workspace, ids });
}

export function deleteConversation(workspace: string, id: string): Promise<void> {
  return invoke("delete_conversation", { workspace, id });
}

export function archiveConversation(workspace: string, id: string, archived: boolean): Promise<void> {
  return invoke("archive_conversation", { workspace, id, archived });
}

export function listJourneys(workspace: string): Promise<Journey[]> {
  return invoke("list_journeys", { workspace });
}

export function createJourney(workspace: string, conversationId: string): Promise<Journey> {
  return invoke("create_journey", {
    workspace,
    conversationId,
    conversation_id: conversationId,
  });
}

export function renameJourney(workspace: string, id: string, title: string): Promise<Journey> {
  return invoke("rename_journey", { workspace, id, title });
}

export function deleteJourney(workspace: string, id: string, deleteChats: boolean): Promise<void> {
  return invoke("delete_journey", {
    workspace,
    id,
    deleteChats,
    delete_chats: deleteChats,
  });
}

export function setJourneyCollapsed(workspace: string, id: string, collapsed: boolean): Promise<void> {
  return invoke("set_journey_collapsed", { workspace, id, collapsed });
}

export function setJourneyColor(workspace: string, id: string, color: string): Promise<Journey> {
  return invoke("set_journey_color", { workspace, id, color });
}

export function moveConversation(
  workspace: string,
  id: string,
  journeyId: string | null,
): Promise<Conversation> {
  return invoke("move_conversation", {
    workspace,
    id,
    journeyId,
    journey_id: journeyId,
  });
}

export function reorderSidebar(workspace: string, items: SidebarItem[]): Promise<ConversationSummary[]> {
  return invoke("reorder_sidebar", { workspace, items });
}

export function getJourneyKnowledge(workspace: string, journeyId: string): Promise<string> {
  return invoke("get_journey_knowledge", {
    workspace,
    journeyId,
    journey_id: journeyId,
  });
}

export function saveJourneyKnowledge(workspace: string, journeyId: string, contents: string): Promise<void> {
  return invoke("save_journey_knowledge", {
    workspace,
    journeyId,
    journey_id: journeyId,
    contents,
  });
}

export function updateJourneyKnowledge(
  workspace: string,
  journeyId: string,
  args: { mode: string; contents?: string; oldString?: string; newString?: string },
): Promise<string> {
  return invoke("update_journey_knowledge", {
    workspace,
    journeyId,
    journey_id: journeyId,
    mode: args.mode,
    contents: args.contents ?? null,
    oldString: args.oldString ?? null,
    newString: args.newString ?? null,
    old_string: args.oldString ?? null,
    new_string: args.newString ?? null,
  });
}

export function hostedTurn(input: {
  workspace: string;
  streamId: string;
  conversationId: string;
  prompt: string;
  model?: string;
  effort?: string;
  permission?: string;
  contextWindow?: number;
  serviceTier?: string;
  modelsUsed?: string[] | null;
  /** Ask for the full turn stream when the server has it. */
  stream?: boolean;
}): Promise<boolean> {
  return invoke("hosted_turn", {
    stream: input.stream ?? null,
    workspace: input.workspace,
    streamId: input.streamId,
    stream_id: input.streamId,
    conversationId: input.conversationId,
    conversation_id: input.conversationId,
    prompt: input.prompt,
    model: input.model ?? null,
    effort: input.effort ?? null,
    permission: input.permission ?? null,
    contextWindow: input.contextWindow ?? null,
    context_window: input.contextWindow ?? null,
    serviceTier: input.serviceTier ?? null,
    service_tier: input.serviceTier ?? null,
    modelsUsed: input.modelsUsed ?? null,
    models_used: input.modelsUsed ?? null,
  });
}

export function hostedCancel(streamId: string): Promise<void> {
  return invoke("hosted_cancel", { streamId, stream_id: streamId });
}

/** Ask mode on a paired server. The command has not run until this returns. */
export function hostedShellAnswer(conversationId: string, allow: boolean): Promise<void> {
  return invoke("hosted_shell_answer", {
    conversationId,
    conversation_id: conversationId,
    allow,
  });
}

/** Follow a turn that is already running on the paired server. Events arrive on `dev-chat`. */
export function hostedFollow(workspace: string, streamId: string, conversationId: string): Promise<void> {
  return invoke("hosted_follow", {
    workspace,
    streamId,
    stream_id: streamId,
    conversationId,
    conversation_id: conversationId,
  });
}

export function hostedUnfollow(streamId: string): Promise<void> {
  return invoke("hosted_unfollow", { streamId, stream_id: streamId });
}

/** One conversation frame on the paired server. The reply is the server frame as JSON. */
export function hostedCall(workspace: string, frame: Record<string, unknown>): Promise<string> {
  return invoke("hosted_call", {
    workspace,
    frameJson: JSON.stringify(frame),
    frame_json: JSON.stringify(frame),
  });
}
