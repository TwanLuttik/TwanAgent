import type { ChatUsage } from "./context.ts";
import { parseChatUsage } from "./context.ts";
import type { ChatMessage, ChatToolCall } from "./core.ts";
import { captainTurnTranscript } from "./captain-turn.ts";
import { keepCompaction, type CompactionState } from "./compact.ts";
import { persistableMessages } from "./image.ts";
import * as api from "./tauri";
import { commitPartialReply, mergeFinishedTranscript, mergeSavedTranscript } from "./turn.ts";

export type LocalTurnEvent = {
  kind: string;
  text?: string | null;
  tool?: ChatToolCall | null;
  messages?: ChatMessage[] | null;
  fromIndex?: number | null;
  usage?: ChatUsage | null;
  compaction?: CompactionState | null;
  /** `messages` is a captain channel to show as it is. */
  channel?: boolean;
};

/**
 * Hand a local turn to the app process and wait until it goes idle.
 * The page can reload while this runs. A later page calls the same function
 * with `resume: true` and only listens.
 */
export async function resumeLocalTurn(input: {
  workspace: string;
  conversationId: string;
  messages: ChatMessage[];
  model?: string;
  effort?: string;
  contextWindow?: number;
  permission?: string;
  serviceTier?: string;
  providerAccount?: string;
  system?: string;
  journeyId?: string;
  allowSpawn?: boolean;
  signal: AbortSignal;
  resume?: boolean;
  /** This window's turn in a captain channel, which the app process owns. */
  captain?: boolean;
  onEvent: (event: LocalTurnEvent) => void;
}): Promise<ChatMessage[]> {
  let latest = input.messages;
  const channel = input.captain && !input.resume ? captainTurnTranscript(input.messages) : null;
  let unlisten: (() => void) | undefined;
  const onAbort = () => {
    void api.localTurnStop(input.conversationId);
  };
  input.signal.addEventListener("abort", onAbort);
  let resolveIdle: (messages: ChatMessage[]) => void = () => {};
  const finished = new Promise<ChatMessage[]>((resolve) => {
    resolveIdle = resolve;
  });
  try {
    // Listen before the turn starts. A fast reply used to finish before this
    // callback existed, so the saved text never reached the window.
    unlisten = await api.onLocalTurn((event) => {
      if (event.stream_id !== input.conversationId) return;
      if (event.kind === "saved" && event.conversation?.messages) {
        const row = event.conversation as { messages?: ChatMessage[]; from_index?: number };
        // A tool save is large and can arrive after the reply that followed it.
        // Replacing the transcript with that older copy drops the final text.
        const saved = (row.messages as ChatMessage[]) ?? [];
        latest = channel ? channel.saved(saved, row.from_index) : mergeSavedTranscript(latest, saved, row.from_index);
        input.onEvent({
          kind: "saved",
          messages: latest,
          ...(channel ? { channel: true } : {}),
          fromIndex: row.from_index,
          usage: parseChatUsage(event.conversation.context_usage),
          compaction: keepCompaction(null, event.conversation.compaction),
        });
        return;
      }
      if (event.kind === "reply" && event.text) {
        if (channel) {
          latest = channel.reply(event.text);
          input.onEvent({ kind: "reply", text: event.text, messages: latest, channel: true });
          return;
        }
        latest = commitPartialReply(latest, { text: event.text });
        input.onEvent({ kind: "reply", text: event.text, messages: latest });
        return;
      }
      if (event.kind === "idle") {
        resolveIdle(latest);
        return;
      }
      input.onEvent({
        kind: event.kind,
        text: event.text,
        tool: event.tool_calls?.[0] ?? null,
      });
      if (event.kind === "error" && event.text && event.text !== "Stopped.") {
        // The saved transcript already carries the failure. Idle ends the wait.
        return;
      }
      if (event.kind === "stopped") return;
    });
    if (!input.resume) {
      // Picture bytes stay on disk. The model request reads them once, in the
      // app process. Sending the data URLs through the window made every prompt
      // wait on that copy, then copied them again.
      await api.localTurnStart({
        workspace: input.workspace,
        conversationId: input.conversationId,
        messages: persistableMessages(input.messages),
        model: input.model,
        effort: input.effort,
        contextWindow: input.contextWindow,
        permission: input.permission,
        serviceTier: input.serviceTier,
        providerAccount: input.providerAccount,
        system: input.system,
        journeyId: input.journeyId,
        allowSpawn: input.allowSpawn,
      });
    }
    if (input.signal.aborted) onAbort();
    const ended = await finished;
    // Idle is emitted after the turn has been written. The saved event that
    // carries the reply can be dropped or still be in flight, which is why a
    // reload showed text the finished view never painted.
    if (!input.workspace.trim() || !input.conversationId.trim()) return ended;
    try {
      const stored = await api.getConversation(input.workspace, input.conversationId);
      // Same length used to keep the live copy, even when only the saved row
      // had the reply. That is the text a reload showed and the window did not.
      if (channel) return channel.finish((stored.messages as ChatMessage[]) ?? []);
      return mergeFinishedTranscript(ended, (stored.messages as ChatMessage[]) ?? []);
    } catch {
      return ended;
    }
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    unlisten?.();
  }
}
