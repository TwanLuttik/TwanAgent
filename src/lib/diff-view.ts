import type { DiffLine } from "./git-diff.ts";
import { lineDiffRows, type LineDiffPart } from "./line-diff.ts";

export type DiffToken = LineDiffPart;

/** One row of a unified review diff. Code stays readable. Only real edits are marked. */
export type DiffViewRow =
  | { kind: "hunk"; title: string; range: string }
  | { kind: "context" | "add" | "del"; oldNo?: number; newNo?: number; parts: DiffToken[] };

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Turn parsed diff lines into review rows.
 * A deletion followed by an addition highlights only the words that differ.
 * A line that was rewritten entirely stays a plain add or delete, so the row color is enough.
 */
export function buildDiffRows(lines: DiffLine[]): DiffViewRow[] {
  const out: DiffViewRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.kind === "meta") {
      index += 1;
      continue;
    }
    if (line.kind === "hunk") {
      out.push(hunkRow(line.text));
      index += 1;
      continue;
    }
    if (line.kind !== "del" && line.kind !== "add") {
      out.push(plain("context", line));
      index += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    while (index < lines.length && lines[index]?.kind === "del") {
      const next = lines[index];
      if (next) removed.push(next);
      index += 1;
    }
    const added: DiffLine[] = [];
    while (index < lines.length && lines[index]?.kind === "add") {
      const next = lines[index];
      if (next) added.push(next);
      index += 1;
    }
    const paired = lineDiffRows(
      removed.map((row) => row.text),
      added.map((row) => row.text),
    );
    let removedAt = 0;
    let addedAt = 0;
    for (const row of paired) {
      if (row.kind === "change") {
        const before = removed[removedAt++];
        const after = added[addedAt++];
        if (before) out.push(marked("del", before, soften(row.removed)));
        if (after) out.push(marked("add", after, soften(row.added)));
        continue;
      }
      if (row.kind === "del" || row.kind === "same") {
        const before = removed[removedAt++];
        if (before) out.push(plain("del", before));
      }
      if (row.kind === "add" || row.kind === "same") {
        const after = added[addedAt++];
        if (after) out.push(plain("add", after));
      }
    }
  }
  return out;
}

function hunkRow(raw: string): DiffViewRow {
  const match = HUNK.exec(raw.trim());
  if (!match) return { kind: "hunk", title: raw.trim() || "Change", range: "" };
  const start = Number(match[1]);
  const count = match[2] == null ? 1 : Number(match[2]);
  const end = count > 1 ? start + count - 1 : start;
  const range = count <= 1 ? `L${start}` : `L${start}–${end}`;
  const title = match[3]?.trim() ?? "";
  return { kind: "hunk", title: title || range, range: title ? range : "" };
}

function plain(kind: "context" | "add" | "del", line: DiffLine): DiffViewRow {
  return marked(kind, line, [{ text: line.text, changed: false }]);
}

function marked(kind: "context" | "add" | "del", line: DiffLine, parts: DiffToken[]): DiffViewRow {
  return { kind, oldNo: line.oldNo, newNo: line.newNo, parts };
}

/** Drop a highlight that covers almost the whole line. The row color already says it changed. */
function soften(parts: DiffToken[]): DiffToken[] {
  const text = parts.map((part) => part.text).join("");
  if (!text) return [{ text: "", changed: false }];
  const changed = parts
    .filter((part) => part.changed)
    .map((part) => part.text)
    .join("").length;
  if (changed / text.length > 0.75) return [{ text, changed: false }];
  return parts;
}
