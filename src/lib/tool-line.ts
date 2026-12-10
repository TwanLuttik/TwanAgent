import { isSubagentLabel } from "./subagent.ts";
import { toolTrailKind, toolTrailParts, toolTrailTypeIcon } from "./transcript.ts";

function clause(count: number, one: string, many: string): string {
  return count === 1 ? one : many.replace("%", String(count));
}

/** Words shared by the summary line and the hover row. `%` is the count. */
const COUNT_CLAUSE: Record<string, readonly [one: string, many: string]> = {
  Read: ["read 1 file", "read % files"],
  Edit: ["edited 1 file", "edited % files"],
  Write: ["created 1 file", "created % files"],
  Search: ["searched code 1 time", "searched code % times"],
  Find: ["found 1 pattern", "found % patterns"],
  $: ["ran 1 command", "ran % commands"],
};

function namedClause(type: string, count: number): string | null {
  const row = COUNT_CLAUSE[type];
  if (!row) return null;
  return clause(count, row[0], row[1]);
}

function sentence(parts: string[]): string {
  if (parts.length === 0) return "";
  const [first, ...rest] = parts;
  const head = first.charAt(0).toUpperCase() + first.slice(1);
  if (rest.length === 0) return head;
  if (rest.length === 1) return `${head} and ${rest[0]}`;
  return `${head}, ${rest.slice(0, -1).join(", ")}, and ${rest[rest.length - 1]}`;
}

function isCodeSearch(label: string): boolean {
  const text = label.trim();
  return text === "Search" || text.startsWith("Search ") || text === "Find" || text.startsWith("Find ");
}

function isFileRead(label: string): boolean {
  const text = label.trim();
  return text === "Read" || text.startsWith("Read ");
}

function isFileEdit(label: string): boolean {
  const text = label.trim();
  return text === "Edit" || text.startsWith("Edit ") || text === "Editing" || text.startsWith("Editing ");
}

function isFileCreate(label: string): boolean {
  const text = label.trim();
  return text === "Write" || text.startsWith("Write ");
}

function isCommand(label: string): boolean {
  const text = label.trim();
  return text === "Run" || text.startsWith("Run ") || text.startsWith("$ ");
}

/** One line for a finished tool batch. File changes stay visible; the rest is counted underneath. */
export function finishedToolLine(labels: readonly string[]): string {
  let reads = 0;
  let edits = 0;
  let creates = 0;
  let searches = 0;
  let commands = 0;
  let other = 0;
  for (const label of labels) {
    if (isSubagentLabel(label)) continue;
    if (isFileRead(label)) reads += 1;
    else if (isFileEdit(label)) edits += 1;
    else if (isFileCreate(label)) creates += 1;
    else if (isCodeSearch(label)) searches += 1;
    else if (isCommand(label)) commands += 1;
    else if (label.trim()) other += 1;
  }
  const parts: string[] = [];
  if (reads) parts.push(namedClause("Read", reads)!);
  if (edits) parts.push(namedClause("Edit", edits)!);
  if (creates) parts.push(namedClause("Write", creates)!);
  if (searches) parts.push(namedClause("Search", searches)!);
  if (commands) parts.push(namedClause("$", commands)!);
  if (other) parts.push(clause(other, "performed 1 other action", "performed % other actions"));
  return sentence(parts);
}

const COUNT_ORDER = [
  "Read",
  "Edit",
  "Write",
  "Search",
  "Find",
  "$",
  "List",
  "Web",
  "Diff",
  "Git status",
  "Commit",
  "Skill",
  "Chat",
  "Chats",
  "Create",
  "MCP",
];

const COUNT_TITLE: Record<string, string> = {
  $: "Run",
  Write: "New file",
  Web: "Web search",
};

export type FinishedToolCount = {
  type: string;
  title: string;
  count: number;
  icon: string;
  /** Paths, commands, or queries. Empty when the title already says it. */
  detail: string;
};

function cleanCountDetail(type: string, raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  if (type === "Web") text = text.replace(/^search:\s*/i, "");
  if (!text || text === ".") return "";
  return text.length > 72 ? `${text.slice(0, 71)}…` : text;
}

function formatCountDetails(parts: string[]): string {
  if (parts.length === 0) return "";
  if (parts.length <= 2) return parts.join(", ");
  return `${parts[0]}, ${parts[1]} +${parts.length - 2}`;
}

/** One row per tool kind, for the hover breakdown. Subagents stay on their own cards. */
export function finishedToolCounts(labels: readonly string[]): FinishedToolCount[] {
  const counts = new Map<string, number>();
  const details = new Map<string, string[]>();
  const seen: string[] = [];
  for (const label of labels) {
    if (isSubagentLabel(label)) continue;
    const kind = toolTrailKind(label);
    if (!kind || kind === "Subagent") continue;
    const type = kind === "Editing" ? "Edit" : kind;
    if (!counts.has(type)) seen.push(type);
    counts.set(type, (counts.get(type) ?? 0) + 1);
    const detail = cleanCountDetail(type, toolTrailParts(label).detail);
    if (!detail) continue;
    const list = details.get(type) ?? [];
    if (!list.includes(detail)) list.push(detail);
    details.set(type, list);
  }
  const rank = (type: string) => {
    const index = COUNT_ORDER.indexOf(type);
    return index === -1 ? COUNT_ORDER.length + seen.indexOf(type) : index;
  };
  return [...counts.keys()]
    .sort((a, b) => rank(a) - rank(b))
    .map((type) => ({
      type,
      title: COUNT_TITLE[type] ?? type,
      count: counts.get(type) ?? 0,
      icon: toolTrailTypeIcon(type),
      detail: formatCountDetails(details.get(type) ?? []),
    }));
}

/** One row in the hover popup. Same words as the summary line above it. */
export function finishedCountLine(row: Pick<FinishedToolCount, "type" | "title" | "count">): string {
  const n = row.count;
  const text = namedClause(row.type, n) ?? (n === 1 ? row.title : `${row.title} ${n}`);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** How many of the latest calls stay on screen while a turn is still running. */
export const LIVE_TOOL_PREVIEW = 3;

/**
 * Design V2 keeps the latest few tool lines while a turn is running, so the
 * call in progress stays on screen without the whole trail. Subagent cards stay.
 * Each one opens a chat.
 */
export function collapsedToolRows<T extends { label: string }>(rows: readonly T[]): T[] {
  const keep = new Set<number>();
  let kept = 0;
  for (let i = rows.length - 1; i >= 0 && kept < LIVE_TOOL_PREVIEW; i--) {
    if (!isSubagentLabel(rows[i]?.label ?? "")) {
      keep.add(i);
      kept += 1;
    }
  }
  const out: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (isSubagentLabel(row.label) || keep.has(i)) out.push(row);
  }
  return out;
}
