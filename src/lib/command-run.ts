import { useSyncExternalStore } from "react";

/** How a shell command ended. */
export type CommandEnd = "done" | "failed" | "timeout" | "stopped";

/** One shell command the agent is running in a chat. Output grows while it runs. */
export type CommandRun = {
  id: string;
  chatId: string;
  command: string;
  label: string;
  /** What the agent said the command is for. Empty when it gave no description. */
  description?: string;
  output: string;
  /** Characters dropped from the front of `output` by the cap. Keeps offsets stable. */
  dropped?: number;
  running: boolean;
  /** The output is open. A finished command stays only while this is set. */
  watching: boolean;
  /** The shell returned, but the command was left running (a trailing `&`). */
  background: boolean;
  exitCode: number | null;
  end?: CommandEnd;
  startedAt: number;
  endedAt?: number;
};

const BACKGROUND_NOTE = "still running in the background";
/** The runner prints this with the detached pid. It is not command output. */
const DETACH_PID = /\u001ebg:\d+\n?/g;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;

function visibleOutput(text: string): string {
  return text.replace(DETACH_PID, "");
}

/** Output as plain text, for copying and for the one-line preview. */
export function plainCommandOutput(text: string): string {
  return text.replace(ANSI, "").replace(/\r+\n/g, "\n");
}

/** The last line a command printed, so a closed card still shows progress. */
export function commandPreview(output: string): string {
  if (!output) return "";
  const lines = plainCommandOutput(output.slice(-2000)).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    // A progress bar rewrites its line after each carriage return.
    const parts = (lines[i] ?? "").split("\r");
    for (let j = parts.length - 1; j >= 0; j--) {
      const line = (parts[j] ?? "").replace(/\s+/g, " ").trim();
      if (line) return line.length > 200 ? `${line.slice(0, 200)}…` : line;
    }
  }
  return "";
}

/**
 * A background `&` outside quotes means the shell was asked to leave the command
 * running. `&&`, `|&`, and redirects such as `2>&1` or `&>` are not that.
 */
export function commandDetaches(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const chars = [...command];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote !== "'") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|]/.test(chars[i - 1] ?? ""))) {
      while (i < chars.length && chars[i] !== "\n") i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "&" && isBackgroundAmp(chars, i)) return true;
  }
  return false;
}

/** True when this `&` backgrounds a command rather than joining or redirecting one. */
function isBackgroundAmp(chars: string[], index: number): boolean {
  const prev = neighborChar(chars, index, -1);
  const next = neighborChar(chars, index, 1);
  if (prev === "&" || prev === ">" || prev === "<" || prev === "|") return false;
  if (next === "&" || next === ">") return false;
  return true;
}

function neighborChar(chars: string[], index: number, dir: -1 | 1): string {
  let i = index + dir;
  while (i >= 0 && i < chars.length && /\s/.test(chars[i] ?? "")) i += dir;
  return chars[i] ?? "";
}

type Outcome =
  | { background: true }
  | { background: false; end: CommandEnd; exitCode: number | null };

/**
 * What the runner reported. Its own `status` wins. Without one, only the closing
 * line counts: a file that merely contains the note is ordinary output.
 */
function readOutcome(result: string, status = ""): Outcome {
  if (status === "background") return { background: true };
  if (status === "timeout" || status === "stopped") return { background: false, end: status, exitCode: null };
  if (status === "error") return { background: false, end: "failed", exitCode: null };
  const exit = /^exit:(-?\d+)$/.exec(status);
  if (exit) {
    const exitCode = Number(exit[1]);
    return { background: false, end: exitCode === 0 ? "done" : "failed", exitCode };
  }
  const text = result.replace(/\s+$/, "");
  const last = text.slice(text.lastIndexOf("\n") + 1);
  if (last === BACKGROUND_NOTE) return { background: true };
  const code = /^exit (-?\d+)$/.exec(last);
  if (code) return { background: false, end: "failed", exitCode: Number(code[1]) };
  if (/^command timed out after \d+s$/.test(last)) return { background: false, end: "timeout", exitCode: null };
  if (last === "Skipped: stopped.") return { background: false, end: "stopped", exitCode: null };
  if (text.startsWith("Error: ")) return { background: false, end: "failed", exitCode: null };
  return { background: false, end: "done", exitCode: null };
}

export function commandFailed(run: CommandRun): boolean {
  return !commandLive(run) && (run.end === "failed" || run.end === "timeout");
}

export function commandEndLabel(run: CommandRun): string {
  if (commandLive(run)) return "";
  if (run.end === "timeout") return "Timed out";
  if (run.end === "stopped") return "Stopped";
  if (run.end === "failed") return run.exitCode && run.exitCode > 0 ? `Exit ${run.exitCode}` : "Failed";
  return "Done";
}

/** Every character this command has printed, including what the cap dropped. */
export function commandWritten(run: CommandRun): number {
  return (run.dropped ?? 0) + run.output.length;
}

const OUTPUT_CAP = 80_000;
const runs = new Map<string, CommandRun>();
/** The last command in each chat that ended on its own. Lets the card bridge a short gap. */
const lastEnded = new Map<string, CommandRun>();
/** Ids that already left, so a late duplicate start cannot reopen one. */
const gone = new Set<string>();
/** Foreground ids that disagreed with the app on the last check. */
const missed = new Set<string>();

function forget(id: string) {
  runs.delete(id);
  missed.delete(id);
  gone.add(id);
  if (gone.size > 500) gone.delete(gone.values().next().value as string);
}
const listeners = new Set<() => void>();
let snapshot: CommandRun[] = [];

function publish() {
  snapshot = [...runs.values()];
  listeners.forEach((cb) => cb());
}

export function getCommandRuns(): CommandRun[] {
  return snapshot;
}

/** The command that ended on its own with this id. Null when it was dismissed or stopped by hand. */
export function endedCommandRun(chatId: string, id: string): CommandRun | null {
  const row = lastEnded.get(chatId);
  return row?.id === id ? row : null;
}

/** Foreground, left in the background, output open, or finished and gone. */
export type CommandPhase = "running" | "background" | "watching" | "exited";

/**
 * Background wins, even if a foreground exit cleared `running` first.
 * A finished command is `watching` only while its output is open.
 */
export function commandPhase(run: Pick<CommandRun, "running" | "watching" | "background">): CommandPhase {
  if (run.background) return "background";
  if (run.running) return "running";
  if (run.watching) return "watching";
  return "exited";
}

/**
 * A command stays above the input while it runs. Once it finishes, it stays
 * only when its output is open. A background command is still running.
 */
export function commandRunVisible(run: CommandRun | null, _now = Date.now()): boolean {
  if (!run) return false;
  return commandPhase(run) !== "exited";
}

function commandLive(run: CommandRun): boolean {
  const phase = commandPhase(run);
  return phase === "running" || phase === "background";
}

/**
 * The command the terminal should show. Open output stays in front, so a new
 * command does not take away what is being read. Otherwise the newest running
 * command wins, so a check covers a server until the check finishes.
 */
export function commandRunForChat(
  chatId: string,
  rows: CommandRun[] = snapshot,
  now = Date.now(),
): CommandRun | null {
  if (!chatId) return null;
  let newest: CommandRun | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.chatId !== chatId || !commandRunVisible(row, now)) continue;
    if (row.watching) return row;
    newest ??= row;
  }
  return newest;
}

/** How many commands in this chat are running or left in the background. */
export function liveCommandCount(chatId: string, rows: CommandRun[] = snapshot): number {
  let count = 0;
  for (const row of rows) if (row.chatId === chatId && commandLive(row)) count++;
  return count;
}

export function startCommandRun(
  run: Pick<CommandRun, "id" | "chatId" | "command" | "label" | "description">,
): void {
  runs.set(run.id, {
    ...run,
    output: "",
    dropped: 0,
    running: true,
    watching: false,
    // A guess only. The runner's result is what keeps the terminal open.
    background: false,
    exitCode: null,
    startedAt: Date.now(),
  });
  publish();
}

function capped(text: string, dropped = 0): { output: string; dropped: number } {
  const extra = Math.max(0, text.length - OUTPUT_CAP);
  return { output: extra ? text.slice(extra) : text, dropped: dropped + extra };
}

export function appendCommandOutput(id: string, chunk: string): void {
  const row = runs.get(id);
  if (!row || !chunk) return;
  const joined = visibleOutput(row.output + chunk);
  if (joined === row.output) return;
  runs.set(id, { ...row, ...capped(joined, row.dropped) });
  publish();
}

function endRun(row: CommandRun, end: CommandEnd, exitCode: number | null): CommandRun {
  return { ...row, running: false, background: false, end, exitCode, endedAt: Date.now() };
}

/** Record an ending. Unwatched output leaves; watched output stays with its result. */
function closeRun(row: CommandRun): void {
  if (row.watching) {
    runs.set(row.id, row);
  } else {
    forget(row.id);
    lastEnded.set(row.chatId, row);
  }
}

export function finishCommandRun(id: string, exitCode: number | null = null): void {
  const row = runs.get(id);
  if (!row || !row.running) return;
  // A background command is still running. An exit before the runner's note
  // must not hide it or take the Stop button away.
  if (row.background) return;
  runs.set(id, endRun(row, exitCode ? "failed" : "done", exitCode));
  publish();
}

/**
 * The tool call returned. A backgrounded command stays pinned above the input.
 * A finished command leaves, unless its output is open.
 */
export function settleCommandRun(id: string, result: string, status = ""): void {
  const row = runs.get(id);
  if (!row) return;
  // The runner's own report is the truth. `&&` used to look like a background
  // job, and that guess must not keep the terminal up after a normal command.
  const outcome = readOutcome(result, status);
  if (!outcome.background) {
    if (!commandLive(row) && row.watching) return;
    let output = row.output;
    const body = status === "error" ? result : result.replace(/(?:^|\n)(?:exit -?\d+|Skipped: stopped\.)$/, "");
    const text = body.trim();
    if (!output.trim() && text && text !== "(no output)" && !text.endsWith(BACKGROUND_NOTE)) output = text;
    missed.delete(id);
    closeRun({ ...endRun(row, outcome.end, outcome.exitCode), output });
    publish();
    return;
  }
  const output = row.output.trim()
    ? row.output
    : result.trim().replace(new RegExp(`\\n?${BACKGROUND_NOTE}$`), "").trim();
  if (row.background && row.running && row.output === output) return;
  missed.delete(id);
  runs.set(id, { ...row, background: true, running: true, output, exitCode: null, end: undefined, endedAt: undefined });
  publish();
}

/** The output was opened or closed. Closing a finished command drops it. */
export function watchCommandRun(id: string, watching: boolean): void {
  const row = runs.get(id);
  if (!row || row.watching === watching) return;
  if (!watching && !commandLive(row)) {
    forget(id);
    publish();
    return;
  }
  runs.set(id, { ...row, watching });
  publish();
}

export type CommandStreamEvent = {
  kind: string;
  text?: string | null;
  tool?: { id: string; name: string; arguments: string } | null;
};

export function isCommandStreamEvent(kind: string): boolean {
  return kind === "command-start" || kind === "command" || kind === "command-exit";
}

/**
 * A local turn reports each shell command on the chat stream.
 * Start shows it, chunks grow the output, and exit drops it unless it is
 * still running in the background or the output is open.
 */
export function noteCommandStream(chatId: string, event: CommandStreamEvent): void {
  if (!chatId) return;
  const id = event.tool?.id?.trim() ?? "";
  if (!id) return;
  if (event.kind === "command-start") {
    // A repeated start must not reset the clock or reopen a finished command.
    if (runs.has(id) || gone.has(id)) return;
    const command = String(event.text ?? "");
    const description = String(event.tool?.arguments ?? "")
      .trim()
      .replace(/\s+/g, " ");
    const named = description.replace(/^run\s+/i, "");
    const trimmed = command.trim();
    startCommandRun({
      id,
      chatId,
      command,
      description: description.charAt(0).toUpperCase() + description.slice(1),
      label: named ? `Run ${named}` : trimmed ? `Run ${trimmed}` : "Run command",
    });
    return;
  }
  if (event.kind === "command") {
    if (event.text) appendCommandOutput(id, event.text);
    return;
  }
  // On exit the runner sends its outcome where the start carried the description.
  if (event.kind === "command-exit") settleCommandRun(id, event.text ?? "", event.tool?.arguments ?? "");
}

export type LiveCommand = { id: string; background: boolean };

/** Sample commands on the Components screen have no process to check. */
export const SAMPLE_CHAT_ID = "ui-kit-commands";

/** Ids worth checking with the app before a request leaves. */
export function commandIdsToCheck(rows: CommandRun[] = snapshot): string[] {
  return rows.filter((row) => commandLive(row) && row.chatId !== SAMPLE_CHAT_ID).map((row) => row.id);
}

/**
 * Match the cards against what the app is really running. `checked` holds the ids
 * read before the request left, so a command that started meanwhile is safe.
 * An exit that was missed, or a background job that quit, ends here.
 */
export function reconcileCommandRuns(checked: readonly string[], live: readonly LiveCommand[]): void {
  const alive = new Map(live.map((row) => [row.id, row.background]));
  let changed = false;
  for (const id of checked) {
    const row = runs.get(id);
    if (!row || !commandLive(row)) continue;
    const background = alive.get(id);
    if (background !== undefined && (row.background || !background)) {
      missed.delete(id);
      continue;
    }
    // A foreground exit event can be a moment behind. It gets one more check.
    if (!row.background && !missed.has(id)) {
      missed.add(id);
      continue;
    }
    missed.delete(id);
    if (background) runs.set(id, { ...row, background: true, running: true });
    else closeRun(endRun(row, "done", null));
    changed = true;
  }
  if (changed) publish();
}

/** Stop was pressed. Foreground commands in this chat end now; background jobs keep running. */
export function stopForegroundCommandRuns(chatId: string): void {
  let changed = false;
  for (const row of [...runs.values()]) {
    if (row.chatId !== chatId || commandPhase(row) !== "running") continue;
    const ended = endRun(row, "stopped", null);
    if (ended.watching) runs.set(row.id, ended);
    else forget(row.id);
    changed = true;
  }
  if (changed) publish();
}

/** A new turn began. Output left open from an earlier one has had its time. */
export function dismissFinishedCommandRuns(chatId: string): void {
  let changed = false;
  for (const [id, row] of runs) {
    if (row.chatId !== chatId || commandLive(row)) continue;
    forget(id);
    changed = true;
  }
  if (changed) publish();
}

export function clearCommandRun(id: string): void {
  if (!runs.has(id)) return;
  forget(id);
  publish();
}

export function clearCommandRunsForChat(chatId: string): void {
  lastEnded.delete(chatId);
  let changed = false;
  for (const [id, row] of runs) {
    if (row.chatId !== chatId) continue;
    forget(id);
    changed = true;
  }
  if (changed) publish();
}

export function subscribeCommandRuns(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function resetCommandRunsForTests(): void {
  runs.clear();
  lastEnded.clear();
  gone.clear();
  missed.clear();
  snapshot = [];
  listeners.clear();
}

export function useCommandRuns(): CommandRun[] {
  return useSyncExternalStore(subscribeCommandRuns, getCommandRuns, getCommandRuns);
}

export function useCommandRun(chatId: string): CommandRun | null {
  const pick = () => commandRunForChat(chatId, getCommandRuns(), Date.now());
  return useSyncExternalStore(subscribeCommandRuns, pick, pick);
}

/** Live commands in the same chat besides this one. */
export function useOtherCommandCount(run: CommandRun): number {
  const pick = () => {
    const rows = getCommandRuns();
    const self = rows.find((row) => row.id === run.id);
    return liveCommandCount(run.chatId, rows) - (self && commandLive(self) ? 1 : 0);
  };
  return useSyncExternalStore(subscribeCommandRuns, pick, pick);
}
