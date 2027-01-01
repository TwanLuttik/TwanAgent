import { parseAssignArgs, type ChannelItem, type TeamMember, type TeamMemberStatus } from "./captain.ts";
import { callResults, shownCards, type Plan, type ResultCard } from "./captain-cards.ts";
import { TURN_FAILURE_PREFIX, type ChatImage, type ChatMessage, type ChatToolCall } from "./chat-types.ts";
import { isCompactionEvent } from "./compact.ts";
import { fileBaseName } from "./file-icon.ts";
import { mergeToolFileChanges, parseToolArgs, readLineRangeLabel, toolFileChange, type ToolFileChange } from "./tool-text.ts";
import { transcriptItems, type TranscriptItem } from "./transcript.ts";

type Trail = Extract<TranscriptItem, { kind: "tools" }>;

/** One entry in a member's timeline. Tool calls and thoughts between two notes share an entry. */
export type MemberStep =
  | { kind: "note"; text: string }
  /** A later message to the member. `from` is empty for the user. */
  | { kind: "steer"; text: string; from: string; at: string }
  | { kind: "work"; thought: string; trail: Trail | null }
  | { kind: "error"; text: string }
  | { kind: "compaction" };

export type MemberFile = {
  /** Path as the member wrote it. */
  path: string;
  name: string;
  folder: string;
  /** Relative path inside the project. Empty for scratch and outside files. */
  open: string;
  calls: number;
  change: ToolFileChange | null;
};

export type MemberReport = { text: string; outcome: "done" | "stopped" | "failed" };

export type MemberWork = {
  task: string;
  steps: MemberStep[];
  report: MemberReport | null;
  toolCount: number;
  failedCount: number;
  changed: MemberFile[];
  read: MemberFile[];
  model: string;
  /** Status the runtime gave the newest saved call. */
  lastStatus: string;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function isSteer(message: ChatMessage): boolean {
  return message.role === "user" && (message.author_kind === "steer" || message.author_kind === "steer_user");
}

/** A later message without the check level the runtime may have put behind it. */
const steerText = (message: ChatMessage, body: string) =>
  message.author_kind === "steer" ? body.replace(/\n\n\(Check level: (?:none|light|full)\)$/, "").trim() : body;

const steerFrom = (message: ChatMessage) => (message.author_kind === "steer_user" ? "" : text(message.author_name) || "Captain");

/** Calls the chat draws as cards instead of listing as steps. */
const DRAWN = new Set(["set_plan", "show_card"]);

function isClosing(message: ChatMessage): boolean {
  return message.role === "assistant" && !message.tool_calls?.length && Boolean(text(message.content));
}

export function outcomeOf(message: Pick<ChatMessage, "content" | "error">): MemberReport["outcome"] {
  const body = text(message.content);
  if (message.error || body.startsWith(TURN_FAILURE_PREFIX) || /^failed[:.]/i.test(body)) return "failed";
  return /^stopped\.?$/i.test(body) || body.startsWith("Stopped early at the step limit") ? "stopped" : "done";
}

export function callFailed(result: string): boolean {
  return /^(Error:|Skipped:|Unknown tool:|User skipped this command\.|The user declined:)/.test(result.trimStart());
}

/** The runtime's label for a call. Mirrors `tool_status` in tools.rs. */
export function runtimeStatus(call: ChatToolCall): string {
  const args = parseToolArgs(call.arguments);
  const path = text(args.path);
  const file = path || "a file";
  const pattern = text(args.pattern);
  let label: string;
  switch (call.name) {
    case "read_file": {
      const range = readLineRangeLabel(args);
      label = range ? `Reading ${file} ${range}` : `Reading ${file}`;
      break;
    }
    case "write_file":
      label = `Writing ${file}`;
      break;
    case "edit_file":
      label = `Editing ${file}`;
      break;
    case "list_dir":
      label = `Listing ${path || "."}`;
      break;
    case "grep":
      label = pattern ? `Searching for ${pattern}` : "Searching";
      break;
    case "glob":
      label = pattern ? `Finding ${pattern}` : "Finding files";
      break;
    case "run_command":
      label = `Running ${text(args.description) || "a command"}`;
      break;
    case "browser_screenshot": {
      const host = text(args.url).replace(/^(https?:\/\/)+/, "").split(/[/?#]/)[0].trim().replace(/\.+$/, "");
      label = `Opening ${host || "a page"}`;
      break;
    }
    case "request_credential":
      label = "Waiting for a credential";
      break;
    case "run_interactive":
      label = "Waiting for you in the terminal";
      break;
    case "load_skill":
      label = `Loading ${text(args.name) || "a skill"}`;
      break;
    default:
      label = call.name.startsWith("mcp__") ? `MCP ${call.name.slice(5).split("__").join(" ")}` : `Using ${call.name}`;
  }
  return [...label.trim()].slice(0, 140).join("");
}

const PLAIN_STATUS: Record<string, string> = {
  web_search: "Searching the web",
  git_status: "Checking git status",
  git_diff: "Reading the diff",
  git_log: "Reading git history",
  git_commit: "Committing",
  list_chats: "Listing chats",
  read_chat: "Reading a chat",
  set_plan: "Updating the plan",
  show_card: "Putting results together",
};

/** Live status of a member waiting for a free slot. */
export const QUEUED_STATUS = "Queued";

/** Readable form of a runtime status. */
export function statusLabel(status: string): string {
  const raw = status.trim();
  const used = /^Using (\S+)$/.exec(raw);
  if (used) return PLAIN_STATUS[used[1]] ?? `Using ${used[1].replace(/_/g, " ")}`;
  // Command descriptions are already sentences, such as "Build the app".
  const described = /^Running (.+)$/s.exec(raw)?.[1];
  return described && described !== "a command" ? described : raw;
}

/**
 * What a working member is doing now. The runtime keeps the last tool's label
 * after that tool is saved, so a label that matches the saved tail means thinking.
 */
export function memberActivity(status: string, work: Pick<MemberWork, "lastStatus"> | null): string {
  const raw = status.trim();
  if (raw === QUEUED_STATUS) return "Waiting for a free slot";
  if (!raw || raw === "Starting" || /^working\.?$/i.test(raw) || (work?.lastStatus && raw === work.lastStatus.trim())) return "Thinking";
  return statusLabel(raw);
}

/** Relative project path for a tool path, or empty when the editor can't open it. */
export function projectPath(path: string, root: string): string {
  let clean = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("~") || /^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) return "";
  if (clean.startsWith("/") || /^[a-z]:\//i.test(clean)) {
    const base = root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!base || !clean.startsWith(`${base}/`)) return "";
    clean = clean.slice(base.length + 1);
  }
  if (!clean || clean.split("/").includes("..")) return "";
  return clean;
}

const OUTPUT_LINES = 60;
const OUTPUT_CHARS = 4000;

/** The end of a command's output, where the result usually is. */
export function outputTail(output: string): string {
  const body = output.replace(/\r\n/g, "\n").trim();
  let lines = body.split("\n");
  let cut = lines.length > OUTPUT_LINES;
  if (cut) lines = lines.slice(-OUTPUT_LINES);
  let out = lines.join("\n");
  if (out.length > OUTPUT_CHARS) {
    out = out.slice(-OUTPUT_CHARS);
    cut = true;
  }
  return cut ? `…\n${out}` : out;
}

const SHOWS_OUTPUT = new Set(["run_command", "run_interactive", "git_status", "git_diff", "git_log", "git_commit"]);
const GROUPED = new Set(["read_file", "list_dir", "grep", "glob"]);

function withOutput(trail: Trail, calls: Map<string, ChatToolCall>, results: Map<string, string>): Trail {
  const commands = [...trail.commands];
  const details = [...trail.details];
  trail.callIds.forEach((id, i) => {
    const call = calls.get(id);
    const result = results.get(id);
    if (!call || result === undefined) return;
    const failed = callFailed(result);
    if (failed && details[i]) {
      details[i] = null;
      commands[i] = `${text(parseToolArgs(call.arguments).path)}\n\n${outputTail(result)}`;
      return;
    }
    if (GROUPED.has(call.name)) return;
    if (!failed && !SHOWS_OUTPUT.has(call.name) && !call.name.startsWith("mcp__")) return;
    const shell = call.name === "run_command" || call.name === "run_interactive";
    const head = shell ? text(parseToolArgs(call.arguments).command) : commands[i];
    const body = outputTail(result) || (shell ? "(no output)" : "");
    commands[i] = [head, body].filter(Boolean).join("\n\n");
  });
  return { ...trail, commands, details };
}

function joinTrails(a: Trail | null, b: Trail): Trail {
  if (!a) return b;
  const shots = [...(a.shots ?? []), ...(b.shots ?? [])];
  return {
    kind: "tools",
    labels: [...a.labels, ...b.labels],
    files: mergeToolFileChanges([...a.files, ...b.files]),
    details: [...a.details, ...b.details],
    commands: [...a.commands, ...b.commands],
    callIds: [...a.callIds, ...b.callIds],
    ...(shots.length ? { shots } : {}),
    ...(a.shotInfo || b.shotInfo
      ? {
          shotInfo: [a, b].flatMap((trail) =>
            (trail.shots ?? []).map((_, i) => trail.shotInfo?.[i] ?? { url: "", warning: "", notes: [] }),
          ),
        }
      : {}),
  };
}

function memberFile(path: string, root: string, change: ToolFileChange | null): MemberFile {
  const open = projectPath(path, root);
  const shown = open || path.trim().replace(/\\/g, "/");
  const cut = shown.lastIndexOf("/");
  return { path: shown, name: fileBaseName(shown), folder: cut > 0 ? shown.slice(0, cut) : "", open, calls: 1, change };
}

/** Everything the member page shows, read from the member's own transcript. */
export function memberWork(messages: readonly ChatMessage[], root = ""): MemberWork {
  let task = "";
  let model = "";
  let lastStatus = "";
  let toolCount = 0;
  let failedCount = 0;
  const calls = new Map<string, ChatToolCall>();
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call_id) results.set(message.tool_call_id, String(message.content ?? ""));
  }
  let closing = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "tool" || message.role === "system") continue;
    if (isClosing(message)) closing = i;
    break;
  }

  const changed = new Map<string, MemberFile>();
  const read = new Map<string, MemberFile>();
  const body: ChatMessage[] = [];
  const drawn = new Set<string>();
  messages.forEach((message, i) => {
    if (message.role === "user") {
      if (isSteer(message)) {
        body.push(message);
        lastStatus = "";
      } else if (!task) task = text(message.content);
      return;
    }
    if (message.role === "system" && !isCompactionEvent(message)) return;
    if (message.role === "tool" && drawn.has(message.tool_call_id ?? "")) return;
    if (text(message.model)) model = text(message.model);
    for (const call of message.tool_calls ?? []) {
      if (!call?.name) continue;
      lastStatus = runtimeStatus(call);
      if (DRAWN.has(call.name)) {
        drawn.add(call.id);
        continue;
      }
      calls.set(call.id, call);
      toolCount++;
      const result = results.get(call.id);
      if (result !== undefined && callFailed(result)) {
        failedCount++;
        continue;
      }
      const path = text(parseToolArgs(call.arguments).path);
      if (!path) continue;
      const change = toolFileChange(call);
      const into = change ? changed : call.name === "read_file" ? read : null;
      if (!into) continue;
      const file = memberFile(path, root, change ? mergeToolFileChanges([change])[0] : null);
      const before = into.get(file.path);
      if (before) {
        before.calls++;
        if (before.change && change) before.change = mergeToolFileChanges([before.change, change])[0];
      } else into.set(file.path, file);
    }
    if (i === closing) {
      if (text(message.reasoning)) body.push({ role: "assistant", content: "", reasoning: message.reasoning });
      return;
    }
    body.push(message.tool_calls?.some((call) => DRAWN.has(call.name)) ? { ...message, tool_calls: message.tool_calls.filter((call) => !DRAWN.has(call.name)) } : message);
  });
  const steers = body.filter((message) => message.role === "user");
  let steer = 0;

  const steps: MemberStep[] = [];
  const work = () => {
    const last = steps[steps.length - 1];
    if (last?.kind === "work") return last;
    const next: Extract<MemberStep, { kind: "work" }> = { kind: "work", thought: "", trail: null };
    steps.push(next);
    return next;
  };
  for (const item of transcriptItems(body)) {
    if (item.kind === "thinking") {
      const step = work();
      step.thought = step.thought ? `${step.thought}\n\n${item.content}` : item.content;
    } else if (item.kind === "tools") {
      const step = work();
      step.trail = joinTrails(step.trail, withOutput(item, calls, results));
    } else if (item.kind === "user") {
      const row = steers[steer++];
      if (row) steps.push({ kind: "steer", text: steerText(row, item.content.trim()), from: steerFrom(row), at: text(row.finishedAt) });
    } else if (item.kind === "assistant") {
      if (item.content.trim()) steps.push({ kind: "note", text: item.content.trim() });
    } else if (item.kind === "error") steps.push({ kind: "error", text: item.content });
    else if (item.kind === "compaction") steps.push({ kind: "compaction" });
  }

  const end = closing >= 0 ? messages[closing] : null;
  return {
    task,
    steps,
    report: end ? { text: text(end.content), outcome: outcomeOf(end) } : null,
    toolCount,
    failedCount,
    changed: [...changed.values()],
    read: [...read.values()].filter((file) => !changed.has(file.path)),
    model,
    lastStatus,
  };
}

/** Changes when the transcript grows. Members only append. */
export function transcriptMark(messages: readonly ChatMessage[]): string {
  const last = messages[messages.length - 1];
  return `${messages.length}:${last?.role ?? ""}:${last?.tool_call_id ?? ""}:${String(last?.content ?? "").length}`;
}

export type MemberPost = Extract<ChannelItem, { kind: "teammate" }>;

export function memberPosts(items: readonly ChannelItem[], id: string): MemberPost[] {
  return items.filter((item): item is MemberPost => item.kind === "teammate" && item.id === id);
}

export const LIMIT_NOTE = "Automatic follow-ups are at their limit.";

function isLifecyclePost(post: string): boolean {
  return /^working\.?$/i.test(post) || /^(needs approval|approved|denied):/i.test(post) || post.startsWith(LIMIT_NOTE);
}

/** The closing post, for when the member's transcript is gone. */
export function postedReport(posts: readonly MemberPost[]): MemberReport | null {
  for (let i = posts.length - 1; i >= 0; i--) {
    const body = posts[i].text;
    if (isLifecyclePost(body)) continue;
    return { text: body, outcome: outcomeOf({ content: body }) };
  }
  return null;
}

/** The saved report. A stop mid-reply leaves half a sentence saved, so the post decides. */
export function memberReport(saved: MemberReport | null, posts: readonly MemberPost[]): MemberReport | null {
  const posted = postedReport(posts);
  if (!saved) return posted;
  return saved.outcome === "done" && posted && posted.outcome !== "done" ? { ...saved, outcome: posted.outcome } : saved;
}

/** When the member finished, from their closing post. */
export function finishedAt(posts: readonly MemberPost[]): string {
  for (let i = posts.length - 1; i >= 0; i--) {
    if (!isLifecyclePost(posts[i].text)) return posts[i].at ?? "";
  }
  return "";
}

/** Approval decisions in order. */
export function memberDecisions(posts: readonly MemberPost[]): { allowed: boolean; what: string; at: string }[] {
  const out: { allowed: boolean; what: string; at: string }[] = [];
  for (const post of posts) {
    const match = /^(approved|denied):\s*([\s\S]*)$/i.exec(post.text);
    if (match) out.push({ allowed: match[1].toLowerCase() === "approved", what: match[2].trim(), at: post.at ?? "" });
  }
  return out;
}

/** The member an `assign` or `message_member` result names. Older results name none. */
export function startedMemberId(result: string): string {
  return /\nMember id: (\S+)\s*$/.exec(result)?.[1] ?? /^Assigned .* \(([^()\s]+)\)$/.exec(result.trim())?.[1] ?? "";
}

/** The `assign` call that started this member, matched by id, or by name and order. */
export function memberAssignment(
  messages: readonly ChatMessage[],
  member: Pick<TeamMember, "id" | "name">,
  team: readonly Pick<TeamMember, "id" | "name">[],
  task = "",
): { role: string; task: string } | null {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call_id) results.set(message.tool_call_id, text(message.content));
  }
  const found: { role: string; task: string }[] = [];
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call.name !== "assign") continue;
      const result = results.get(call.id) ?? "";
      if (result === "busy" || result.startsWith("Error")) continue;
      const args = parseAssignArgs(call.arguments);
      if ("error" in args) continue;
      const id = startedMemberId(result);
      if (id) {
        if (id === member.id) return args;
        continue;
      }
      if (args.name !== member.name) continue;
      if (task && args.task === task) return args;
      found.push(args);
    }
  }
  if (!found.length || task) return null;
  const twins = team.filter((row) => row.name === member.name);
  const index = twins.findIndex((row) => row.id === member.id);
  // Count from the end, since older calls may be missing from a partial transcript.
  const back = index < 0 ? 0 : twins.length - 1 - index;
  return found[Math.max(0, found.length - 1 - back)];
}

/** Status for the member page. A saved report outranks a stale or missing post. */
export function shownStatus(status: TeamMemberStatus, live: boolean, report: MemberReport | null): TeamMemberStatus {
  if (live || !report) return status;
  return report.outcome === "done" ? "done" : "stopped";
}

export function reportOutcomeLabel(report: MemberReport | null, status: TeamMemberStatus): string {
  if (status === "working") return "Working";
  if (status === "needs you") return "Needs you";
  if (status === "done") return "Done";
  if (status === "stopped") return report?.outcome === "failed" ? "Failed" : "Stopped";
  return "Waiting";
}

/** `42s`, `3m 12s`, `1h 5m`. */
export function formatSpan(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return total % 60 ? `${minutes}m ${total % 60}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

/** Keeps the line breaks of a hand-written brief when it is rendered as markdown. */
export function briefMarkdown(brief: string): string {
  let fenced = false;
  const lines = brief.replace(/\r\n/g, "\n").split("\n");
  return lines
    .map((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      const next = lines[i + 1];
      if (fenced || !line.trim() || next === undefined || !next.trim() || line.trimStart().startsWith("|")) return line;
      return `${line.trimEnd()}  `;
    })
    .join("\n");
}

/** One plain line of a markdown text. */
export function plainPreview(source: string, max = 280): string {
  return source
    .slice(0, max * 3)
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** `direct` messages go to the member. The rest go to the captain. */
export type FollowUp = { id: string; label: string; icon: string; draft: string; direct?: boolean };

export const RESUME_TEXT = "Please continue where you stopped.";
export const RETRY_TEXT = "That failed. Please try again from where you left off.";

/** Suggestions when the member takes messages itself. */
export function directFollowUps(
  member: Pick<TeamMember, "name" | "role">,
  status: TeamMemberStatus,
  report: MemberReport | null,
): FollowUp[] {
  const direct = (id: string, label: string, icon: string, draft: string): FollowUp => ({ id, label, icon, draft, direct: true });
  const relayed = followUps(member, status, report);
  if (status === "working" || status === "needs you") {
    return [direct("change", "Redirect", "arrow.turn.down.right", "Change of plan: "), ...relayed.filter((row) => row.id === "next")];
  }
  if (status === "stopped") {
    return [report?.outcome === "failed" ? direct("retry", "Retry", "arrow.clockwise", RETRY_TEXT) : direct("retry", "Resume", "play", RESUME_TEXT)];
  }
  if (status !== "done") return [];
  const out = relayed.filter((row) => row.id === "review" || row.id === "fix" || row.id === "build");
  if (member.role === "builder") out.push(direct("tweak", "Adjust", "pencil", "Please also change "));
  else if (member.role === "tester") out.push(direct("rerun", "Rerun", "arrow.clockwise", "Please rerun the checks that failed."));
  else out.push(direct("more", "Dig deeper", "magnifyingglass", "Look further into "));
  out.push(direct("explain", "Explain", "info.circle", "Explain your report in simpler terms."));
  return out;
}

/** Suggestions for a message to the captain about this member. */
export function followUps(
  member: Pick<TeamMember, "name" | "role">,
  status: TeamMemberStatus,
  report: MemberReport | null,
): FollowUp[] {
  const who = member.name;
  if (status === "working" || status === "needs you") {
    return [
      { id: "change", label: "Redirect", icon: "arrow.turn.down.right", draft: `Stop ${who} and instead ` },
      { id: "next", label: "Plan next", icon: "clock", draft: `When ${who} is done, ` },
    ];
  }
  if (status === "stopped") {
    const again: FollowUp =
      report?.outcome === "failed"
        ? { id: "retry", label: "Retry", icon: "arrow.clockwise", draft: `${who} failed. Please look into why and try again.` }
        : { id: "retry", label: "Resume", icon: "play", draft: `Please pick up where ${who} stopped.` };
    return [again];
  }
  if (status !== "done") return [];
  const out: FollowUp[] = [];
  if (member.role === "builder") {
    out.push({ id: "review", label: "Review", icon: "eye", draft: `Have a reviewer check what ${who} did.` });
    out.push({ id: "tweak", label: "Adjust", icon: "pencil", draft: `Following up on ${who}'s work, please change ` });
  } else if (member.role === "tester") {
    out.push({ id: "fix", label: "Fix failures", icon: "wrench", draft: `Have a builder fix the failures ${who} found.` });
    out.push({ id: "rerun", label: "Rerun", icon: "arrow.clockwise", draft: `Have ${who} rerun the checks that failed.` });
  } else if (member.role === "reviewer") {
    out.push({ id: "fix", label: "Fix findings", icon: "wrench", draft: `Have a builder fix what ${who} found.` });
  } else if (member.role === "scout") {
    out.push({ id: "build", label: "Build on it", icon: "wrench", draft: `Based on what ${who} found, ` });
  }
  out.push({ id: "explain", label: "Explain", icon: "info.circle", draft: `Explain ${who}'s report in simpler terms.` });
  return out;
}

/**
 * Each stretch of work in a member's transcript. A message that arrives after
 * a closing reply starts the next one.
 */
export function memberRuns(messages: readonly ChatMessage[]): ChatMessage[][] {
  const runs: ChatMessage[][] = [[]];
  let closed = false;
  for (const message of messages) {
    if (isSteer(message) && closed) {
      runs.push([]);
      closed = false;
    } else if (message.role === "assistant") closed = isClosing(message);
    runs[runs.length - 1].push(message);
  }
  return runs;
}

export type CheckKind = "tests" | "build" | "types" | "lint";
export type Check = { kind: CheckKind; ok: boolean; label: string; command: string; output: string };

const CHECKS: [CheckKind, RegExp][] = [
  ["tests", /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\b(cargo|go|swift|dotnet|deno|mix|flutter|gradle|mvn|make)\s+(\S+\s+)?test\b|\b(vitest|jest|pytest|mocha|rspec|phpunit|ctest|unittest)\b|\bnode\s+(\S+\s+)*--test\b|\bplaywright\s+test\b/],
  ["types", /\b(tsc|mypy|pyright|vue-tsc)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check|check-types)\b|\bcargo\s+check\b/],
  ["lint", /\b(eslint|ruff|clippy|golangci-lint|rubocop|biome|shellcheck)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?lint\b|\bmake\s+lint\b/],
  ["build", /\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\b(cargo|go|swift|dotnet|vite|next|docker)\s+build\b|\bxcodebuild\b/],
];
const CHECK_NAME: Record<CheckKind, string> = { tests: "Tests", build: "Build", types: "Type check", lint: "Lint" };

function sum(output: string, pattern: RegExp): number {
  let total = 0;
  for (const match of output.matchAll(pattern)) total += Number(match[1]);
  return total;
}

/** Pass and fail counts from common test runners. */
function testCounts(output: string): { passed: number; failed: number } {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const cargo = [...plain.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.length) return { passed: cargo.reduce((n, m) => n + Number(m[1]), 0), failed: cargo.reduce((n, m) => n + Number(m[2]), 0) };
  const node = /^[ℹ#] pass (\d+)$/m.exec(plain);
  if (node) return { passed: Number(node[1]), failed: sum(plain, /^[ℹ#] fail (\d+)$/gm) };
  const lines = plain.split("\n").filter((line) => /\b\d+ (passed|failed|passing|failing)\b/.test(line) && !/test suites|test files/i.test(line));
  const line = lines[lines.length - 1] ?? "";
  return { passed: sum(line, /\b(\d+) pass(?:ed|ing)\b/g), failed: sum(line, /\b(\d+) fail(?:ed|ing)\b/g) };
}

/** What a test, build, or lint command concluded. Null for other commands. */
export function commandCheck(command: string, output: string): Check | null {
  if (callFailed(output) || /\b(install|add|grep|rg|which)\s/.test(command.trimStart().slice(0, 12))) return null;
  const kind = CHECKS.find(([, pattern]) => pattern.test(command))?.[0];
  if (!kind) return null;
  if (/(?:^|\n)(Skipped: stopped\.|still running in the background)\s*$/.test(output)) return null;
  const exited = /(?:^|\n)(exit (-?\d+|signal)|command timed out after \d+s)\s*$/.test(output);
  const counts = kind === "tests" ? testCounts(output) : { passed: 0, failed: 0 };
  const ok = !exited && counts.failed === 0;
  let label = `${CHECK_NAME[kind]} ${ok ? "passed" : "failed"}`;
  if (kind === "tests") {
    if (counts.failed) label = `${counts.failed} ${counts.failed === 1 ? "test" : "tests"} failed`;
    else if (ok && counts.passed) label = `${counts.passed} ${counts.passed === 1 ? "test" : "tests"} passed`;
  }
  return { kind, ok, label, command, output: outputTail(output) };
}

export type MemberNote = { text: string; from: string };

/** What one stretch of a member's work amounts to in the captain chat. */
export type RunSummary = {
  task: string;
  /** Who wrote `task`. Empty for the user. */
  from: string;
  /** Messages that arrived during this stretch. */
  notes: MemberNote[];
  toolCount: number;
  changed: MemberFile[];
  readCount: number;
  additions: number;
  deletions: number;
  checks: Check[];
  shots: ChatImage[];
  plan: Plan | null;
  cards: { id: string; card: ResultCard }[];
  report: MemberReport | null;
  lastStatus: string;
  messages: ChatMessage[];
};

export function runSummary(messages: ChatMessage[], root = ""): RunSummary {
  const work = memberWork(messages, root);
  const first = messages.find((message) => message.role === "user");
  const checks = new Map<CheckKind, Check>();
  const shots: ChatImage[] = [];
  for (const [call, result] of callResults(messages)) {
    if (call.name === "run_command") {
      const check = commandCheck(text(parseToolArgs(call.arguments).command), String(result.content ?? ""));
      if (check) {
        checks.delete(check.kind);
        checks.set(check.kind, check);
      }
    }
    for (const image of result.images ?? []) if (image.kind !== "file" && image.path) shots.push(image);
  }
  const steers = work.steps.flatMap((step) => (step.kind === "steer" ? [{ text: step.text, from: step.from }] : []));
  const resumed = first ? isSteer(first) : false;
  return {
    task: first ? steerText(first, text(first.content)) : "",
    from: first && resumed ? steerFrom(first) : "Captain",
    notes: resumed ? steers.slice(1) : steers,
    toolCount: work.toolCount,
    changed: work.changed,
    readCount: work.read.length,
    additions: work.changed.reduce((n, file) => n + (file.change?.additions ?? 0), 0),
    deletions: work.changed.reduce((n, file) => n + (file.change?.deletions ?? 0), 0),
    checks: [...checks.values()],
    shots,
    ...shownCards(messages),
    report: work.report,
    lastStatus: work.lastStatus,
    messages,
  };
}

/** Every stretch of a member's work. A continued member keeps the plan it left open. */
export function runSummaries(messages: readonly ChatMessage[], root = ""): RunSummary[] {
  let carried: Plan | null = null;
  return memberRuns(messages).map((rows) => {
    const run = runSummary(rows, root);
    if (!run.plan && carried) run.plan = carried;
    carried = run.plan && !run.plan.finished ? run.plan : null;
    return run;
  });
}

const LEAD_CHARS = 260;

/** The opening of a report, and whether more follows. */
export function reportLead(report: string): { lead: string; more: boolean } {
  const body = report.trim();
  if (body.length <= 320 && body.split("\n").length <= 4) return { lead: body, more: false };
  const blocks = body.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  // A heading alone says little.
  const block = blocks.find((part) => !/^#{1,6}\s[^\n]*$/.test(part) && !/^\*\*[^*\n]{1,40}\*\*:?$/.test(part)) ?? blocks[0] ?? body;
  const listy = /^(\s*([-*+]|\d+\.)\s|```|\||>)/.test(block);
  let lead = listy ? plainPreview(block, LEAD_CHARS * 2) : block.replace(/^#{1,6}\s[^\n]*\n/, "").trim();
  if (lead.length > LEAD_CHARS) {
    const plain = plainPreview(lead, LEAD_CHARS * 2);
    const sentence = /^(.{60,}?[.!?])\s/.exec(plain)?.[1];
    lead = sentence && sentence.length <= LEAD_CHARS ? sentence : `${plain.slice(0, LEAD_CHARS).replace(/\s+\S*$/, "")}…`;
  }
  return { lead, more: true };
}

/** Names the member unless the message already does. */
export function followUpMessage(name: string, message: string): string {
  const body = message.trim();
  const who = name.trim();
  if (!who || body.toLowerCase().includes(who.toLowerCase())) return body;
  return `About ${who}: ${body}`;
}
