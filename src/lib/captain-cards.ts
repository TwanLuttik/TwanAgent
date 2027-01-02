import { askOptionLabel, parseAskUserArgs } from "./captain.ts";
import type { ChatMessage, ChatToolCall } from "./chat-types.ts";
import { parseToolArgs } from "./tool-text.ts";

/** Reads the arguments of the tools the captain chat draws. Mirrors `captain_cards.rs`. */

type Row = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((row): row is Row => Boolean(row) && typeof row === "object") : []);
const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => (options.includes(value as T) ? (value as T) : fallback);

export type PlanState = "todo" | "active" | "done" | "skipped";
export type PlanStep = { text: string; status: PlanState; member: string };
export type Plan = { title: string; steps: PlanStep[]; done: number; finished: boolean };

export function readPlan(raw: string): Plan | null {
  const args = parseToolArgs(raw);
  const title = text(args.title);
  const steps = rows(args.steps)
    .map((row) => ({ text: text(row.text), status: oneOf<PlanState>(row.status, ["todo", "active", "done", "skipped"], "todo"), member: text(row.member) }))
    .filter((step) => step.text);
  if (!title || !steps.length) return null;
  const done = steps.filter((step) => step.status === "done" || step.status === "skipped").length;
  return { title, steps, done, finished: done === steps.length };
}

export type Stat = { label: string; value: string; change: string; tone: "good" | "bad" | "neutral" };
export type ChartPoint = { label: string; value: number };
export type Severity = "high" | "medium" | "low" | "info";
export type Finding = { title: string; detail: string; severity: Severity; path: string };
export type CardFile = { path: string; note: string };

export type ResultCard = { title: string; note: string } & (
  | { kind: "stats"; stats: Stat[] }
  | { kind: "chart"; chart: "bar" | "line"; unit: string; points: ChartPoint[] }
  | { kind: "findings"; findings: Finding[]; action: string }
  | { kind: "files"; files: CardFile[] }
);

export function readCard(raw: string): ResultCard | null {
  const args = parseToolArgs(raw);
  const head = { title: text(args.title), note: text(args.note) };
  if (!head.title) return null;
  switch (args.kind) {
    case "stats": {
      const stats = rows(args.stats)
        .map((row) => ({ label: text(row.label), value: text(row.value), change: text(row.change), tone: oneOf<Stat["tone"]>(row.tone, ["good", "bad", "neutral"], "neutral") }))
        .filter((row) => row.label && row.value);
      return stats.length ? { ...head, kind: "stats", stats } : null;
    }
    case "chart": {
      const points = rows(args.points)
        .map((row) => ({ label: text(row.label), value: typeof row.value === "number" ? row.value : NaN }))
        .filter((row) => row.label && Number.isFinite(row.value));
      return points.length >= 2 ? { ...head, kind: "chart", chart: args.chart === "line" ? "line" : "bar", unit: text(args.unit), points } : null;
    }
    case "findings": {
      const findings = rows(args.findings)
        .map((row) => ({ title: text(row.title), detail: text(row.detail), severity: oneOf<Severity>(row.severity, ["high", "medium", "low", "info"], "info"), path: text(row.path) }))
        .filter((row) => row.title);
      return findings.length ? { ...head, kind: "findings", findings, action: text(args.action) || "Fix" } : null;
    }
    case "files": {
      const files = rows(args.files).map((row) => ({ path: text(row.path), note: text(row.note) })).filter((row) => row.path);
      return files.length ? { ...head, kind: "files", files } : null;
    }
    default:
      return null;
  }
}

export function readReplies(raw: string): string[] {
  const given = parseToolArgs(raw).replies;
  if (!Array.isArray(given)) return [];
  return [...new Set(given.filter((row): row is string => typeof row === "string").map((row) => row.trim()).filter(Boolean))].slice(0, 4);
}

/** The result each call got, matched in order because some providers reuse ids. */
export function callResults(messages: readonly ChatMessage[]): Map<ChatToolCall, ChatMessage> {
  const open = new Map<string, ChatToolCall>();
  const out = new Map<ChatToolCall, ChatMessage>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) if (call?.id) open.set(call.id, call);
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = open.get(message.tool_call_id);
    if (!call) continue;
    open.delete(message.tool_call_id);
    out.set(call, message);
  }
  return out;
}

export const planShown = (result: string | null | undefined) => String(result ?? "").startsWith("Plan shown");
export const cardShown = (result: string | null | undefined) => String(result ?? "").startsWith("Card shown");
export const repliesShown = (result: string | null | undefined) => String(result ?? "").startsWith("They will appear");

/** The newest plan and every card in a stretch of transcript. */
export function shownCards(messages: readonly ChatMessage[]): { plan: Plan | null; cards: { id: string; card: ResultCard }[] } {
  let plan: Plan | null = null;
  const cards: { id: string; card: ResultCard }[] = [];
  for (const [call, result] of callResults(messages)) {
    if (call.name === "set_plan" && planShown(result.content)) plan = readPlan(call.arguments) ?? plan;
    if (call.name === "show_card" && cardShown(result.content)) {
      const card = readCard(call.arguments);
      if (card) cards.push({ id: call.id, card });
    }
  }
  return { plan, cards };
}

/** `src/a.ts:42` or `src/a.ts:42-50` split into path and line. */
export function splitPathLine(raw: string): { path: string; line: string } {
  const clean = raw.trim().replace(/^`|`$/g, "");
  const match = /^(.+?)(?::|#L)(\d+(?:[-–:]\d+)?)$/.exec(clean);
  return match ? { path: match[1], line: match[2] } : { path: clean, line: "" };
}

/**
 * The request sent for the findings the user picked. It stays short: the runtime
 * (`captain_runtime/picked.rs`) matches this exact wording back to the card and
 * hands the full details to the captain and the builder.
 */
export function findingsRequest(card: { title: string; action: string }, picked: readonly Finding[], from = ""): string {
  const source = from ? `"${card.title}" (${from})` : `"${card.title}"`;
  const lines = picked.map((row) => `- ${row.title}${row.path ? ` (${row.path})` : ""}`);
  return `${card.action} ${picked.length === 1 ? "this" : "these"} from ${source}:\n${lines.join("\n")}`;
}

export type RequestedFinding = { title: string; path: string };
/** `source` is the card's title. `from` is the member whose card it was, or empty. */
export type FindingsRequest = { action: string; source: string; from: string; items: RequestedFinding[] };

const REQUEST_HEAD = /^([^\n]+?) (this|these) from "([^\n]+):$/;
/** `captain_cards.rs` takes no more findings than this. */
const MOST_FINDINGS = 20;
const BARE_FILES = /^(?:Makefile|Dockerfile|Justfile|Rakefile|Gemfile|Procfile|LICENSE|README|CHANGELOG)$/i;

/** Index of the `(` that opens the group closing `value`, or -1. */
function openingParen(value: string): number {
  if (!value.endsWith(")")) return -1;
  let depth = 0;
  for (let i = value.length - 1; i >= 0; i--) {
    if (value[i] === "\n") return -1;
    if (value[i] === ")") depth++;
    else if (value[i] === "(" && --depth === 0) return i;
  }
  return -1;
}

/** Whether the words in parentheses after a title read as a file rather than part of the title. */
function looksLikePath(raw: string): boolean {
  if (!raw || raw !== raw.trim() || /:\/\//.test(raw)) return false;
  const { path, line } = splitPathLine(raw);
  const slashed = /[/\\]/.test(path);
  const name = path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? "";
  if (!/\p{L}/u.test(name) || /[,;!?"'<>|*=]/.test(path)) return false;
  const extended = /[^.]\.[a-z][a-z0-9_+-]{0,9}$/i.test(name) || /^\.[a-z][\w.-]*$/i.test(name);
  if (/\s/.test(path)) return slashed && extended && Boolean(line) && path.split(/\s/).length <= 4 && !/^(?:see|in|at|e\.g\.|via|from|and|or)\s/i.test(path);
  if (line) return extended || slashed || BARE_FILES.test(name) || /^[\w-]+$/.test(name);
  if (extended || BARE_FILES.test(name)) return true;
  if (!slashed) return false;
  // `read/write` is prose. `src/lib/`, `./bin`, and `src/lib/tests` are folders.
  return /^(?:\.{0,2}|~|[a-z]:)[/\\]/i.test(path) || /[/\\]$/.test(path) || path.split(/[/\\]/).length > 2;
}

function requestedFinding(value: string): RequestedFinding {
  const open = openingParen(value);
  if (open > 1 && value[open - 1] === " ") {
    const path = value.slice(open + 1, -1);
    const title = value.slice(0, open - 1);
    if (title === title.trimEnd() && looksLikePath(path)) return { title, path };
  }
  return { title: value, path: "" };
}

/** Reads back what `findingsRequest` wrote. Null for anything else, so it stays a plain message. */
export function parseFindingsRequest(raw: string): FindingsRequest | null {
  if (!raw.includes(' from "')) return null;
  const body = raw.trim().replace(/\r\n?/g, "\n");
  const [first, ...lines] = body.split("\n");
  const head = REQUEST_HEAD.exec(first);
  if (!head || !lines[0]?.startsWith("- ")) return null;
  const [, action, which, rest] = head;
  // An action is a button label, not a sentence.
  if (action.length > 40 || action.split(/\s+/).length > 5 || /[.!?:;,"]/.test(action)) return null;

  let source = "";
  let from = "";
  if (rest.endsWith('"')) source = rest.slice(0, -1);
  else {
    const open = openingParen(rest);
    if (open < 0 || rest.slice(open - 2, open) !== '" ') return null;
    source = rest.slice(0, open - 2);
    from = rest.slice(open + 1, -1);
    if (!from) return null;
  }
  if (!source || source !== source.trim() || from !== from.trim() || action !== action.trim()) return null;

  const entries: string[] = [];
  for (const line of lines) {
    // A blank line starts a new paragraph, which a finding's title doesn't have.
    if (!line.trim()) return null;
    if (line.startsWith("- ")) entries.push(line.slice(2));
    else entries[entries.length - 1] += `\n${line}`;
  }
  if (entries.length > MOST_FINDINGS || (which === "this") !== (entries.length === 1)) return null;
  const items = entries.map(requestedFinding);
  if (items.some((row) => !row.title || row.title !== row.title.trim())) return null;
  return { action, source, from, items };
}

/** Compact axis and value text: `1.2k`, `3.4`. */
export function chartValue(value: number, unit = ""): string {
  const size = Math.abs(value);
  const shown = size >= 10_000
    ? new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value)
    : new Intl.NumberFormat("en", { maximumFractionDigits: size < 10 ? 2 : 1 }).format(value);
  if (!unit) return shown;
  if (unit === "$" || unit === "€" || unit === "£") return `${unit}${shown}`;
  return unit === "%" || unit.length <= 2 ? `${shown}${unit}` : `${shown} ${unit}`;
}

export type AskChoice = { label: string; detail: string; recommended: boolean };
export type Ask = { id: string; question: string; choices: AskChoice[]; multiple: boolean };

export function readAsk(call: ChatToolCall): Ask | null {
  const parsed = parseAskUserArgs(call.arguments);
  if ("error" in parsed) return null;
  const args = parseToolArgs(call.arguments);
  const given = Array.isArray(args.options) ? args.options : [];
  const details = Array.isArray(args.details) ? args.details : [];
  const wanted = text(args.recommended).toLowerCase();
  const choices: AskChoice[] = [];
  given.forEach((item, i) => {
    const label = askOptionLabel(item);
    if (!label || choices.some((row) => row.label === label)) return;
    const inner = item && typeof item === "object" ? (item as Row) : {};
    choices.push({
      label,
      detail: text(details[i]) || text(inner.detail) || text(inner.description),
      recommended: (Boolean(wanted) && label.toLowerCase() === wanted) || inner.recommended === true,
    });
  });
  return { id: call.id, question: parsed.question, choices, multiple: args.multiple === true && choices.length > 1 };
}

export function askAnswer(picked: readonly string[]): string {
  return picked.join("\n");
}

/** The choices an answer picked. Empty when it was written by hand. */
export function pickedChoices(ask: Ask, answer: string): string[] {
  const said = answer.trim();
  const labels = ask.choices.map((row) => row.label);
  if (labels.includes(said)) return [said];
  if (!ask.multiple || !said) return [];
  const parts = said.split("\n").map((part) => part.trim());
  return parts.every((part) => labels.includes(part)) ? parts : [];
}
