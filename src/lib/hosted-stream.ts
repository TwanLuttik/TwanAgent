import type { ChatMessage, ChatToolCall } from "./chat-types.ts";
import { isCompactionEvent } from "./compact.ts";
import { activityFromToolCall, toolActivityLabel, toolDetail, toolFileChange, type ConversationActivity, type LiveToolRow } from "./tool-text.ts";
import { isTodoTool } from "./todo.ts";

/** A turn a server reports as running. */
export type HostedTurnInfo = {
  conversation_id: string;
  turn: string;
  started_at: number;
  title?: string;
  kind?: string;
  created_at?: string;
  model?: string | null;
  permission?: string | null;
  stopping?: boolean;
};

type Open = { text?: string; reasoning?: string; tools?: ChatToolCall[] };

export type HostedStreamEvent = {
  kind: string;
  text?: string | null;
  tool?: ChatToolCall | null;
  phase?: string | null;
  reset?: boolean;
  saved?: { messages?: ChatMessage[]; context_usage?: unknown } | null;
  open?: Open;
};

export type HostedStreamFrame = Open & {
  stream_id: string;
  conversation_id: string;
  kind: "snapshot" | "event" | "end" | "offline" | "online" | "started" | "ended";
  turn?: string;
  started_at?: number;
  chat_kind?: string;
  title?: string;
  model?: string | null;
  messages?: ChatMessage[];
  context_usage?: unknown;
  status?: string;
  approval?: { command?: string } | null;
  stopping?: boolean;
  event?: HostedStreamEvent;
  error?: string | null;
  stopped?: boolean;
  missing?: boolean;
  /** What became of the prompt this window sent. */
  delivery?: "taken" | "lost" | "unsure" | "";
  conversation?: { kind?: string; messages?: ChatMessage[]; context_usage?: unknown } | null;
  info?: HostedTurnInfo;
};

export type HostedLive = {
  messages: ChatMessage[];
  streamText: string;
  streamReasoning: string;
  liveTools: LiveToolRow[];
  activity: ConversationActivity | null;
};

export const RECONNECTING = "Reconnecting to the server";

function statusActivity(text: string | null | undefined): ConversationActivity | null {
  const label = (text ?? "").trim();
  return label ? { kind: "tool", label } : null;
}

function showsTool(call: ChatToolCall | null | undefined): call is ChatToolCall {
  return Boolean(call) && call!.name !== "spawn_subagent" && !isTodoTool(call!.name);
}

function toolRow(call: ChatToolCall): LiveToolRow {
  return { label: toolActivityLabel(call), change: toolFileChange(call), detail: toolDetail(call), callId: call.id };
}

function toolRows(calls: readonly ChatToolCall[] | undefined): LiveToolRow[] {
  return (calls ?? []).filter(showsTool).map(toolRow);
}

const callIds = (row: ChatMessage) => (row.tool_calls ?? []).map((call) => call.id).join(",");

function sameRow(a: ChatMessage, b: ChatMessage): boolean {
  return (
    a.role === b.role &&
    (a.content ?? "") === (b.content ?? "") &&
    (a.tool_call_id ?? "") === (b.tool_call_id ?? "") &&
    (a.reasoning ?? "") === (b.reasoning ?? "") &&
    (a.author_kind ?? "") === (b.author_kind ?? "") &&
    callIds(a) === callIds(b)
  );
}

/**
 * The server's transcript, exactly. Rows that did not change keep their object
 * and the clock this window stamped on them. Nothing the server dropped survives.
 */
export function serverTranscript(shown: readonly ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (!shown.length) return incoming;
  const held = shown.filter((row) => !isCompactionEvent(row));
  let changed = held.length !== incoming.length || held.length !== shown.length;
  const rows = incoming.map((row, index) => {
    const kept = held[index];
    if (!kept || !row || !sameRow(kept, row)) {
      changed = true;
      return row;
    }
    if (kept === row) return kept;
    const stamped = { ...kept, ...row } as Record<string, unknown>;
    const before = kept as Record<string, unknown>;
    const same = Object.keys(row).every((key) => {
      const a = before[key];
      const b = stamped[key];
      return a === b || JSON.stringify(a) === JSON.stringify(b);
    });
    if (same) return kept;
    changed = true;
    return stamped as ChatMessage;
  });
  return changed ? rows : (shown as ChatMessage[]);
}

/** A snapshot replaces everything. Nothing from before it is kept beside it. */
export function liveFromSnapshot(shown: readonly ChatMessage[], frame: HostedStreamFrame): HostedLive {
  const calls = (frame.tools ?? []).filter(showsTool);
  const last = calls[calls.length - 1];
  return {
    messages: serverTranscript(shown, frame.messages ?? []),
    streamText: frame.text ?? "",
    streamReasoning: frame.reasoning ?? "",
    liveTools: calls.map(toolRow),
    activity: frame.stopping ? null : (statusActivity(frame.status) ?? (last ? activityFromToolCall(last) : null)),
  };
}

export function liveAfterEvent(live: HostedLive, event: HostedStreamEvent): HostedLive {
  const activity = event.phase ? statusActivity(event.phase) : live.activity;
  switch (event.kind) {
    case "delta":
      return { ...live, activity, streamText: live.streamText + (event.text ?? "") };
    case "reasoning":
      return { ...live, activity, streamReasoning: live.streamReasoning + (event.text ?? "") };
    case "status": {
      const next = { ...live, activity: statusActivity(event.text) };
      return event.reset ? { ...next, streamText: "", streamReasoning: "", liveTools: [] } : next;
    }
    case "tool": {
      const call = event.tool;
      if (!showsTool(call) || live.liveTools.some((row) => row.callId && row.callId === call.id)) return live;
      return { ...live, activity: activityFromToolCall(call), liveTools: [...live.liveTools, toolRow(call)] };
    }
    case "saved":
      return {
        ...live,
        messages: serverTranscript(live.messages, event.saved?.messages ?? live.messages),
        streamText: event.open?.text ?? "",
        streamReasoning: event.open?.reasoning ?? "",
        liveTools: toolRows(event.open?.tools),
      };
    case "stopping":
      return { ...live, activity: null, liveTools: [] };
    default:
      return live;
  }
}

/**
 * The transcript once a turn is over. A prompt the server never took stays on
 * screen, as does text a stopped turn had streamed but not stored.
 */
export function settledTranscript(input: {
  live: HostedLive;
  stored: ChatMessage[] | null;
  sent: ChatMessage | null;
  began: boolean;
  stopped: boolean;
  failed?: boolean;
  /** The server is known to have taken the prompt. */
  taken?: boolean;
}): ChatMessage[] {
  const { live, stored, sent, began, stopped } = input;
  if (!stored?.length) return live.messages;
  if (!began && sent && !input.taken) {
    // The connection may have dropped for the whole turn. Then the prompt is stored.
    const prompts = (rows: readonly ChatMessage[]) => rows.filter((row) => row.role === "user").length;
    if (input.failed || prompts(stored) < prompts(live.messages)) return live.messages;
  }
  const rows = serverTranscript(live.messages, stored);
  const partial = live.streamText.trim();
  if (!stopped || !partial) return rows;
  const last = rows[rows.length - 1];
  if (last?.role === "assistant" && String(last.content ?? "").trim().startsWith(partial)) return rows;
  return [...rows, { role: "assistant", content: live.streamText }];
}

const said = (row: ChatMessage | undefined) => String(row?.content ?? "").trim();

function ownPrompts(rows: readonly ChatMessage[]): string[] {
  return rows.filter((row) => row.role === "user" && (!row.author_kind || row.author_kind === "user")).map(said);
}

/**
 * Whether the server holds a prompt whose submit got no answer, judged by the
 * transcript alone. Used when the server keeps no receipt for it.
 */
export function promptArrived(before: readonly ChatMessage[], stored: readonly ChatMessage[], prompt: string): boolean {
  const text = prompt.trim();
  const had = ownPrompts(before);
  const has = ownPrompts(stored);
  const count = (list: string[]) => list.filter((row) => row === text).length;
  if (count(has) > count(had)) return true;
  // The server reuses an identical prompt that was still waiting for an answer.
  const tail = [...before].reverse().find((row) => row.author_kind !== "teammate" && !isCompactionEvent(row));
  if (tail?.role === "user" && said(tail) === text) return true;
  // History rewritten under this prompt: trust a new last prompt.
  const kept = had.every((row, index) => has[index] === row);
  return !kept && has[has.length - 1] === text;
}

/** The transcript without a prompt the server never took. */
export function withoutLostPrompt(before: readonly ChatMessage[], stored: readonly ChatMessage[] | null): ChatMessage[] {
  return stored?.length ? serverTranscript(before, stored as ChatMessage[]) : [...before];
}

/** A lost prompt goes back ahead of whatever was typed since. */
export function recoveredDraft(lost: readonly string[], current: string): string {
  return [...lost, current].map((part) => part.trim()).filter(Boolean).join("\n\n");
}

const CHANNEL_KEYS = ["role", "content", "tool_call_id", "author_kind", "author_name", "author_id"] as const;
const channelKey = (row: ChatMessage) => JSON.stringify(CHANNEL_KEYS.map((key) => row[key] ?? ""));
const isReport = (row: ChatMessage | undefined) => row?.role === "assistant" && row.author_kind === "teammate";

/**
 * The stream's transcript plus member reports the server stored while the
 * captain was busy. The turn takes them in at its next round, by the same rule.
 */
export function withLateReports(stream: ChatMessage[], stored: readonly ChatMessage[]): ChatMessage[] {
  if (!stored.length || !stream.length) return stream;
  const rows = stream.filter((row) => !isCompactionEvent(row));
  let common = 0;
  while (common < rows.length && common < stored.length && channelKey(rows[common]) === channelKey(stored[common])) common++;
  if (common === 0) return stream;
  const have = new Set(rows.slice(common).filter(isReport).map(channelKey));
  const late = stored.slice(common).filter((row) => {
    if (!isReport(row)) return false;
    const key = channelKey(row);
    if (have.has(key)) return false;
    have.add(key);
    return true;
  });
  return late.length ? [...stream, ...late] : stream;
}

/** Chats whose transcript this window takes from the stream. */
const streamed = new Set<string>();
/** Chats last read through the incremental sync. */
const synced = new Set<string>();
const settledAt = new Map<string, number>();

export function markStreamed(id: string, on: boolean) {
  if (on) streamed.add(id);
  else streamed.delete(id);
}

export function isStreamed(id: string): boolean {
  return streamed.has(id);
}

export function noteSynced(id: string, on: boolean) {
  if (on) synced.add(id);
  else synced.delete(id);
}

export function isSynced(id: string): boolean {
  return synced.has(id);
}

export function noteSettled(id: string, at = Date.now()) {
  settledAt.set(id, at);
}

const readStarts = new WeakMap<object, number>();

/** Overlapping reads share one result, which is as old as the first of them. */
export function noteReadStart<T extends object>(result: T, startedAt: number): T {
  readStarts.set(result, startedAt);
  return result;
}

/** A read that started before this turn ended may hold an older copy. */
export function readPredatesSettle(id: string, startedAt: number, result?: object | null): boolean {
  const began = Math.min(startedAt, (result && readStarts.get(result)) ?? startedAt);
  return (settledAt.get(id) ?? 0) >= began && settledAt.has(id);
}

/** One request per key at a time. A request that predates the chat's last turn is not joined. */
export function sharedReads<T extends object>() {
  const open = new Map<string, { read: Promise<T>; startedAt: number }>();
  return (key: string, id: string, load: () => Promise<T>, fresh = false): Promise<T> => {
    const held = open.get(key);
    if (held && !fresh && !readPredatesSettle(id, held.startedAt)) return held.read;
    const startedAt = Date.now();
    const read: Promise<T> = load()
      .then((result) => noteReadStart(result, startedAt))
      .finally(() => {
        if (open.get(key)?.read === read) open.delete(key);
      });
    open.set(key, { read, startedAt });
    return read;
  };
}

const streamHomes = new Set<string>();

export function noteStreamHome(ws: string, on: boolean) {
  if (on) streamHomes.add(ws);
  else streamHomes.delete(ws);
}

export function isStreamHome(ws: string): boolean {
  return streamHomes.has(ws);
}

export type StreamDriver = {
  /** Paint a turn this window did not start. */
  join: (ws: string, info: HostedTurnInfo) => void;
  /** A turn ended that this window was not following. */
  refresh: (ws: string, id: string) => void;
  /** A stored captain channel read while its stream runs. */
  posts: (id: string, stored: ChatMessage[]) => void;
};

let driver: StreamDriver | null = null;

export function bindStreamDriver(next: StreamDriver) {
  driver = next;
}

export function streamDriver(): StreamDriver | null {
  return driver;
}
