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
  Screenshot: ["took 1 screenshot", "took % screenshots"],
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
  "Screenshot",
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

/** `Web search: …` is a search. Any other `Web …` label is a page screenshot. */
function countType(label: string): string {
  const kind = toolTrailKind(label);
  if (kind === "Web" && !label.trim().startsWith("Web search")) return "Screenshot";
  return kind === "Editing" ? "Edit" : kind;
}

/** One row per tool kind, for the hover breakdown. Subagents stay on their own cards. */
export function finishedToolCounts(labels: readonly string[]): FinishedToolCount[] {
  const counts = new Map<string, number>();
  const details = new Map<string, string[]>();
  const seen: string[] = [];
  for (const label of labels) {
    if (isSubagentLabel(label)) continue;
    const type = countType(label);
    if (!type || type === "Subagent") continue;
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
      icon: type === "Screenshot" ? "camera" : toolTrailTypeIcon(type),
      detail: formatCountDetails(details.get(type) ?? []),
    }));
}

/** One row in the hover popup. Same words as the summary sentence. */
export function finishedCountLine(row: Pick<FinishedToolCount, "type" | "title" | "count">): string {
  const n = row.count;
  const text = namedClause(row.type, n) ?? (n === 1 ? row.title : `${row.title} ${n}`);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** File changes first, then the work that led there. Find is the same chip as search. */
const CHIP_ORDER = ["Write", "Edit", "Read", "$", "Search", "Web", "Screenshot"];

export type SummaryChip = {
  key: string;
  icon: string;
  label: string;
  count: number;
};

/** Short label for one chip. A whole phrase, so a narrow row drops a chip instead of cutting a word. */
export function finishedChipLabel(row: Pick<FinishedToolCount, "type" | "title" | "count">): string {
  const n = row.count;
  const files = n === 1 ? "1 file" : `${n} files`;
  switch (row.type) {
    case "Read":
      return `Read ${files}`;
    case "Edit":
      return `Edited ${files}`;
    case "Write":
      return `Created ${files}`;
    case "Search":
    case "Find":
      return n === 1 ? "1 search" : `${n} searches`;
    case "$":
      return n === 1 ? "1 command" : `${n} commands`;
    case "Web":
      return n === 1 ? "Web search" : `${n} web searches`;
    case "Screenshot":
      return n === 1 ? "1 screenshot" : `${n} screenshots`;
    default:
      return n === 1 ? row.title : `${row.title} ${n}`;
  }
}

function chipRank(type: string): number {
  const index = CHIP_ORDER.indexOf(type);
  return index === -1 ? CHIP_ORDER.length : index;
}

/** One chip per tool kind. A long sentence truncates mid-word, so the row uses these instead. */
export function summaryChips(counts: readonly FinishedToolCount[]): SummaryChip[] {
  const merged: { row: FinishedToolCount; index: number }[] = [];
  const at = new Map<string, number>();
  counts.forEach((row, index) => {
    const type = row.type === "Find" ? "Search" : row.type;
    const slot = at.get(type);
    if (slot == null) {
      at.set(type, merged.length);
      const next =
        type === row.type
          ? row
          : { ...row, type: "Search", title: "Search", icon: toolTrailTypeIcon("Search") };
      merged.push({ row: next, index });
      return;
    }
    const prev = merged[slot];
    if (!prev) return;
    prev.row = { ...prev.row, count: prev.row.count + row.count };
  });
  merged.sort((a, b) => chipRank(a.row.type) - chipRank(b.row.type) || a.index - b.index);
  return merged.map(({ row }) => ({
    key: row.type,
    icon: row.icon,
    label: finishedChipLabel(row),
    count: row.count,
  }));
}

/** Summary chips light the rows they count. Search also covers Find, since they share a chip. */
export function toolMatchesChip(label: string, chips: readonly string[]): boolean {
  const type = countType(label);
  if (!type || type === "Subagent") return false;
  return chips.some((chip) => (chip === "Search" ? type === "Search" || type === "Find" : type === chip));
}

/**
 * How many leading chips fit in `available` pixels.
 * Anything past that leaves room for a "N more" chip. At least one chip stays.
 */
export function fitSummaryChips(
  widths: readonly number[],
  moreWidth: number,
  gap: number,
  available: number,
): number {
  const n = widths.length;
  if (n === 0) return 0;
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * (n - 1);
  if (total <= available) return n;
  let used = 0;
  let fit = 1;
  for (let i = 0; i < n; i++) {
    const width = widths[i] ?? 0;
    const between = i > 0 ? gap : 0;
    const remaining = n - i - 1;
    const reserve = remaining > 0 ? gap + moreWidth : 0;
    if (i > 0 && used + between + width + reserve > available) break;
    used += between + width;
    fit = i + 1;
  }
  return fit;
}

/**
 * Largest prefix that fits. `moreWidth` is the "N more" chip for the chips
 * that would stay hidden, so a wide remainder cannot be sized as a short one.
 * One pixel of slack keeps rounding from dropping the last chip.
 */
export function fitSummaryVisible(
  widths: readonly number[],
  gap: number,
  available: number,
  moreWidth: (firstHidden: number) => number,
): number {
  const n = widths.length;
  if (n === 0) return 0;
  const slack = 1;
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, n - 1);
  if (total <= available + slack) return n;
  for (let shown = n - 1; shown >= 1; shown--) {
    const used = widths.slice(0, shown).reduce((sum, width) => sum + width, 0) + gap * Math.max(0, shown - 1);
    if (used + gap + moreWidth(shown) <= available + slack) return shown;
  }
  return 1;
}

/** How many of the latest calls stay on screen while a turn is still running. */
export const LIVE_TOOL_PREVIEW = 3;

/**
 * The folded trail keeps the latest few tool lines while a turn is running, so the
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
