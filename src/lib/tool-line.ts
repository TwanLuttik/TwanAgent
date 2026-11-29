import { isSubagentLabel } from "./subagent.ts";

function clause(count: number, one: string, many: string): string {
  return count === 1 ? one : many.replace("%", String(count));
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

/** One line for a finished tool batch. Reads, code searches, then everything else. */
export function finishedToolLine(labels: readonly string[]): string {
  let reads = 0;
  let searches = 0;
  let other = 0;
  for (const label of labels) {
    if (isSubagentLabel(label)) continue;
    if (isFileRead(label)) reads += 1;
    else if (isCodeSearch(label)) searches += 1;
    else if (label.trim()) other += 1;
  }
  const parts: string[] = [];
  if (reads) parts.push(clause(reads, "read 1 file", "read % files"));
  if (searches) parts.push(clause(searches, "searched code 1 time", "searched code % times"));
  if (other) parts.push(clause(other, "performed 1 other action", "performed % other actions"));
  return sentence(parts);
}

/**
 * Design V2 keeps one tool line, the latest call, so the text can change in place.
 * Subagent cards stay. Each one opens a chat.
 */
export function collapsedToolRows<T extends { label: string }>(rows: readonly T[]): T[] {
  let latest = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!isSubagentLabel(rows[i]?.label ?? "")) {
      latest = i;
      break;
    }
  }
  const kept: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (isSubagentLabel(row.label) || i === latest) kept.push(row);
  }
  return kept;
}
