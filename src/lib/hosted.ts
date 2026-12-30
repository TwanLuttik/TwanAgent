import type { ChatMessage } from "./core.ts";
import { messagesShowStream } from "./turn.ts";
import { isModelPhase } from "./turn-step.ts";

/** What the GUI is allowed to send for a hosted turn. Tools are not included. */
export type HostedPrompt = {
  conversationId: string;
  prompt: string;
  model: string;
  effort: string;
  permission: string;
};

export type HostedEvent =
  | { type: "status"; text: string }
  | { type: "delta"; text: string }
  | { type: "done"; messages: ChatMessage[] }
  | { type: "error"; message: string };

export type ProjectLinkPhase =
  | "no-workspace"
  | "looking"
  | "local"
  | "offline"
  | "unpaired"
  | "warming"
  | "hosted"
  | "assumed";

/** Where this folder's chats and turns live. One phase, so the sidebar and send cannot disagree. */
export type ProjectLink = { phase: ProjectLinkPhase };

export type LinkRemote = { paired?: boolean; online?: boolean; machineName?: string } | null | undefined;

/**
 * `looking` is the lookup, before any remote row exists.
 * `warming` is a paired server whose socket is not ready.
 * `assumed` is a row that never said it was unpaired or offline. Older callers treated that as hosted.
 */
export function projectLink(input: {
  hasWorkspace: boolean;
  known: boolean;
  remote: LinkRemote;
  linkReady: boolean;
}): ProjectLink {
  if (!input.hasWorkspace) return { phase: "no-workspace" };
  if (!input.known) return { phase: "looking" };
  const remote = input.remote;
  if (!remote) return { phase: "local" };
  if (remote.online === false) return { phase: "offline" };
  if (remote.paired === false) return { phase: "unpaired" };
  if (remote.paired !== true) return { phase: "assumed" };
  if (!input.linkReady) return { phase: "warming" };
  return { phase: "hosted" };
}

export function linkSendWaiting(link: ProjectLink): boolean {
  return link.phase === "looking" || link.phase === "warming";
}

/** The sidebar reads the server list only after the link is up. Offline does not count. */
export function linkChatsOnServer(link: ProjectLink): boolean {
  return link.phase === "hosted";
}

export function linkTurnOnServer(link: ProjectLink): boolean {
  return link.phase === "hosted" || link.phase === "warming" || link.phase === "assumed";
}

/** A paired cloud project never runs the model or tools in the GUI. */
export function hostedTurnStaysOnServer(remote: LinkRemote): boolean {
  return linkTurnOnServer(projectLink({ hasWorkspace: true, known: true, remote, linkReady: true }));
}

/**
 * What a cloud follow frame means for the running mark.
 * A relaunch has no local turn, but the server still sends the live tail.
 * `idle` is also the socket closing, including when another follow replaces this one,
 * so it must not look like the turn finished.
 */
export function hostedFollowSignal(kind: string): "running" | "settled" | "ignore" {
  if (
    kind === "delta" ||
    kind === "status" ||
    kind === "resume" ||
    kind === "shell_approval" ||
    kind === "start_task" ||
    kind === "task_started"
  ) {
    return "running";
  }
  if (kind === "done" || kind === "error") return "settled";
  return "ignore";
}

const lastHostedEpoch = new Map<string, number>();
const hostedTailFloor = new Map<string, number>();
let resetHostedTail: ((id: string) => void) | null = null;

/** The open chat drops its catch-up box when a new prompt starts. */
export function registerHostedTailReset(fn: ((id: string) => void) | null) {
  resetHostedTail = fn;
}

export function noteHostedEpoch(id: string, epoch: number | null | undefined) {
  const value = Number(epoch ?? 0);
  if (!id || !Number.isFinite(value) || value <= 0) return;
  const prev = lastHostedEpoch.get(id) ?? 0;
  if (value > prev) lastHostedEpoch.set(id, value);
}

/**
 * A frame from the turn that was already painting.
 * Untagged display frames are that tail too. An error with no epoch still ends the wait.
 */
export function hostedFrameKept(id: string, epoch: number | null | undefined, kind = ""): boolean {
  const floor = hostedTailFloor.get(id) ?? 0;
  if (!floor) return true;
  const value = Number(epoch ?? 0);
  if (!Number.isFinite(value) || value <= 0) return kind === "error";
  return value > floor;
}

/** The next prompt must not paint the turn that is already on screen. */
export function cutHostedTail(id: string) {
  const seen = lastHostedEpoch.get(id) ?? 0;
  if (id && seen > 0) hostedTailFloor.set(id, seen);
  resetHostedTail?.(id);
}

export function acceptHostedFrame(id: string, epoch: number | null | undefined, kind: string): boolean {
  if (!hostedFrameKept(id, epoch, kind)) return false;
  noteHostedEpoch(id, epoch);
  return true;
}

const hostedReplace = new Set<string>();

/** This prompt replaces the turn. The follow's abort must not cancel the new one. */
export function replaceHostedTurn(id: string) {
  if (id) hostedReplace.add(id);
}

export function hostedTurnWasReplaced(id: string): boolean {
  return hostedReplace.delete(id);
}

/** One frame from a cloud follow. `resume` is the server's snapshot of a turn already in progress. */
export type HostedTailFrame = {
  kind: string;
  text?: string | null;
  startedAt?: number;
  /** Uncommitted reply. Only a `resume` frame sets this. */
  stream?: string | null;
};

export type HostedRejoinView = {
  running: boolean;
  /** Epoch ms from the server. Zero when this snapshot did not say. */
  startedAt: number;
  status: string;
  /** Tokens that are not already in the saved transcript. */
  streamText: string;
  /** Narration before a tool. The reply stays in `streamText`. */
  streamReasoning: string;
};

/**
 * What a reloaded client should paint for a cloud turn that is still going.
 * The socket used to replay every token since the turn began. Those tokens are
 * already in the saved transcript. A tool status closes that round, so only
 * the text after the latest status is still live. A `resume` frame is the
 * same answer in one piece, including when the turn started.
 */
/** Stop ends the turn. It is not a new tool and not a failure. */
export function hostedTurnStopped(text: string | null | undefined): boolean {
  return (text ?? "").trim() === "Stopped";
}

/** "Waiting for the model" and "Thinking" are not a tool. The words before a tool are the thought. */
export function hostedStatusIsTool(text: string): boolean {
  const label = text.trim();
  if (!label) return false;
  if (isModelPhase(label)) return false;
  if (label.startsWith("The model is unavailable")) return false;
  return true;
}

/** The thought so far, plus the narration a tool just closed. */
export function appendHostedThought(reasoning: string, text: string): string {
  const next = text.trim();
  if (!next) return reasoning;
  const prev = reasoning.trim();
  if (!prev) return next;
  if (prev.endsWith(next)) return reasoning;
  return `${reasoning}${/\s$/.test(reasoning) ? "" : " "}${next}`;
}

export function hostedRejoinView(
  messages: readonly ChatMessage[],
  frames: readonly HostedTailFrame[],
): HostedRejoinView {
  let running = false;
  let startedAt = 0;
  let status = "";
  let open = "";
  let reasoning = "";
  for (const frame of frames) {
    if (frame.kind === "done" || frame.kind === "error") {
      running = false;
      startedAt = 0;
      status = "";
      open = "";
      reasoning = "";
      continue;
    }
    if (frame.kind === "idle") continue;
    if (frame.kind === "resume") {
      running = true;
      const stamp = Number(frame.startedAt ?? 0);
      if (stamp > 0) startedAt = stamp;
      status = (frame.text ?? "").trim();
      open = frame.stream ?? "";
      continue;
    }
    if (frame.kind === "delta") {
      running = true;
      open += frame.text ?? "";
      continue;
    }
    if (frame.kind === "status") {
      running = true;
      const label = (frame.text ?? "").trim();
      // A tool closes the round. Those words are the thought, not the reply.
      if (hostedStatusIsTool(label)) reasoning = appendHostedThought(reasoning, open);
      status = label;
      open = "";
      continue;
    }
    if (frame.kind === "shell_approval" || frame.kind === "start_task" || frame.kind === "task_started") {
      running = true;
    }
  }
  if (open && messagesShowStream(messages, open)) open = "";
  if (reasoning && messagesShowStream(messages, "", reasoning)) reasoning = "";
  return { running, startedAt, status, streamText: open, streamReasoning: reasoning };
}

/**
 * Epoch ms the running clock should use after a reload.
 * The server's stamp wins. A chat that is still on its first prompt started
 * when that chat was created, which survives an app restart that forgot the
 * page's own clock. Zero means the transcript is not loaded yet: do not stamp now.
 */
export function hostedRunningStartedAt(input: {
  reported: number;
  remembered: number;
  createdAt: string;
  userCount: number;
  now: number;
}): number {
  if (input.reported > 0) return input.reported;
  if (input.userCount === 1) {
    const parsed = Date.parse(input.createdAt);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= input.now) return parsed;
  }
  if (input.remembered > 0) return input.remembered;
  if (input.userCount === 0) return 0;
  return input.now;
}

/**
 * The composer waits while a cloud project is still opening its server.
 * `known` is false until the lookup for this folder has returned.
 * A local project, or a server that is already up, does not wait.
 */
export function cloudSendWaiting(
  hasWorkspace: boolean,
  known: boolean,
  remote: LinkRemote,
  linkReady: boolean,
): boolean {
  return linkSendWaiting(projectLink({ hasWorkspace, known, remote, linkReady }));
}

/** Why send must stop, or null when the turn may start. Same words the composer already shows. */
export function linkSendBlock(input: {
  hasWorkspace: boolean;
  known: boolean;
  remote: LinkRemote;
  linkReady: boolean;
}): { kind: "err"; text: string } | null {
  const link = projectLink(input);
  if (linkSendWaiting(link)) {
    return { kind: "err", text: "Still connecting to the server. Try again in a moment." };
  }
  const name = input.remote?.machineName || "The server";
  if (link.phase === "offline") {
    return { kind: "err", text: `${name} is offline. Messages stay here until it answers.` };
  }
  if (link.phase === "unpaired") {
    return { kind: "err", text: `Pair ${name} before sending. Cloud chats run on that server.` };
  }
  return null;
}

/** The file a hosted turn and the capability listing already read on the paired machine. */
export const HOSTED_GROK_CONFIG = ".grok/config.toml";

/** Text of that file from a capabilities listing. A missing file is empty, not an error. */
export function hostedGrokConfigText(entries: readonly string[]): string {
  for (const entry of entries) {
    const split = entry.indexOf("\n");
    if (split > 0 && entry.slice(0, split) === HOSTED_GROK_CONFIG) return entry.slice(split + 1);
  }
  return "";
}

/**
 * Edit the paired machine's grok config, then let the dock reload.
 * The reload must wait: it reads the same remote file, and an early reload snaps the pill back.
 */
export async function commitHostedConfigToggle(input: {
  entries: readonly string[];
  edit: (raw: string) => string;
  write: (contents: string) => Promise<void>;
  reload: () => void;
}): Promise<void> {
  const contents = input.edit(hostedGrokConfigText(input.entries));
  await input.write(contents);
  input.reload();
}

export type HostedServer = {
  submit(prompt: HostedPrompt): Promise<HostedEvent[]>;
  getConversation(id: string): Promise<ChatMessage[]>;
};

export function hostedPromptFrame(input: HostedPrompt): { type: "submit_prompt" } & HostedPrompt {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("prompt is empty");
  if (!input.conversationId.trim()) throw new Error("conversation id is empty");
  return {
    type: "submit_prompt",
    conversationId: input.conversationId.trim(),
    prompt,
    model: input.model.trim(),
    effort: input.effort.trim(),
    permission: input.permission.trim() || "ask",
  };
}

/** A hosted frame is a prompt. The GUI does not execute tools from it. */
export function frameRunsToolsOnClient(frame: { type: string }): boolean {
  return frame.type !== "submit_prompt";
}

/**
 * Transcripts still worth downloading.
 * The open chat and anything already cached are left out, so a project switch
 * does not spend its connection on chats the window is not showing.
 */
export function hostedTranscriptsToWarm(
  ids: readonly string[],
  skip: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const taken = new Set<string>();
  for (const id of ids) {
    if (!id || skip.has(id) || seen.has(id) || taken.has(id)) continue;
    taken.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Run `worker` for each item, at most `limit` at a time.
 * A worker that throws is skipped. The rest still run.
 */
export async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<unknown>,
): Promise<void> {
  if (items.length === 0) return;
  const size = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  let next = 0;
  async function lane(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        await worker(items[index] as T);
      } catch {
        // one chat failing to cache must not stop the others
      }
    }
  }
  await Promise.all(Array.from({ length: size }, () => lane()));
}

export async function runHostedTurn(
  server: HostedServer,
  input: HostedPrompt,
): Promise<{ events: HostedEvent[]; messages: ChatMessage[] }> {
  const frame = hostedPromptFrame(input);
  const events = await server.submit({
    conversationId: frame.conversationId,
    prompt: frame.prompt,
    model: frame.model,
    effort: frame.effort,
    permission: frame.permission,
  });
  const failed = events.find((event) => event.type === "error");
  if (failed && failed.type === "error") {
    throw new Error(failed.message);
  }
  const messages = await server.getConversation(frame.conversationId);
  return { events, messages };
}
