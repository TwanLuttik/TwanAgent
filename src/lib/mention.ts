import { HEAVY_DIRS } from "./core.ts";
import { fileBaseName } from "./file-icon.ts";

export type MentionFile = { path: string; name: string };

export type MentionQuery = { start: number; end: number; query: string };

const MENTION = /(?:^|[\s([{])@([^\s@]*)$/;

/** The `@query` sitting at the caret, if the user is mentioning a file. */
export function mentionAtCursor(text: string, cursor: number): MentionQuery | null {
  const head = text.slice(0, Math.max(0, cursor));
  const match = MENTION.exec(head);
  if (!match || match.index == null) return null;
  const token = match[1] ?? "";
  const at = head.lastIndexOf("@");
  if (at < 0) return null;
  return { start: at, end: cursor, query: token };
}

type MentionRow = { file: MentionFile; name: string; path: string };

function shortestMentionFiles(files: readonly MentionFile[], limit: number): MentionFile[] {
  const ranked: MentionFile[] = [];
  for (const file of files) {
    const at = ranked.findIndex(
      (item) =>
        file.path.length < item.path.length ||
        (file.path.length === item.path.length && file.path.localeCompare(item.path) < 0),
    );
    if (at === -1) {
      if (ranked.length < limit) ranked.push(file);
      continue;
    }
    ranked.splice(at, 0, file);
    if (ranked.length > limit) ranked.pop();
  }
  return ranked;
}

type MentionFileIndex = {
  rows: MentionRow[];
  /** Lowercased names, sorted so a prefix is one contiguous range. */
  byName: MentionRow[];
};

const mentionIndexes = new WeakMap<readonly MentionFile[], MentionFileIndex>();

/**
 * One index per file-list identity. The composer keeps that array between keystrokes,
 * so typing `@` does not lowercase every path again.
 */
function mentionIndexOf(files: readonly MentionFile[]): MentionFileIndex {
  const cached = mentionIndexes.get(files);
  if (cached) return cached;
  const rows = files.map((file) => ({
    file,
    name: file.name.toLowerCase(),
    path: file.path.toLowerCase(),
  }));
  const byName = rows.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const index = { rows, byName };
  mentionIndexes.set(files, index);
  return index;
}

function namePrefixStart(rows: readonly MentionRow[], query: string): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.name < query) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type RankedMention = { file: MentionFile; score: number };

function mentionScorePrepared(name: string, path: string, query: string): number {
  if (!query) return 1;
  if (name === query) return 100;
  if (name.startsWith(query)) return 80;
  if (path.endsWith(`/${query}`)) return 70;
  if (name.includes(query)) return 50;
  if (path.includes(query)) return 30;
  return 0;
}

function considerMention(ranked: RankedMention[], file: MentionFile, score: number, limit: number) {
  if (score <= 0) return;
  const row = { file, score };
  const at = ranked.findIndex(
    (item) =>
      row.score > item.score ||
      (row.score === item.score &&
        (row.file.path.length < item.file.path.length ||
          (row.file.path.length === item.file.path.length && row.file.path.localeCompare(item.file.path) < 0))),
  );
  if (at === -1) {
    if (ranked.length < limit) ranked.push(row);
    return;
  }
  ranked.splice(at, 0, row);
  if (ranked.length > limit) ranked.pop();
}

function rankMentionRows(rows: readonly MentionRow[], query: string, limit: number): MentionFile[] {
  const ranked: RankedMention[] = [];
  for (const row of rows) considerMention(ranked, row.file, mentionScorePrepared(row.name, row.path, query), limit);
  return ranked.map((row) => row.file);
}

export function filterMentionFiles(files: MentionFile[], query: string, limit = 8): MentionFile[] {
  if (files.length === 0 || limit <= 0) return [];
  const q = query.trim().toLowerCase();
  // Just `@` matches every file. Ranking by path length does not need the name index.
  if (!q) return shortestMentionFiles(files, limit);
  const index = mentionIndexOf(files);
  // A filename prefix outranks a path or middle match, so a full prefix range is enough.
  let prefixCount = 0;
  const ranked: RankedMention[] = [];
  for (let i = namePrefixStart(index.byName, q); i < index.byName.length; i++) {
    const row = index.byName[i]!;
    if (!row.name.startsWith(q)) break;
    prefixCount += 1;
    considerMention(ranked, row.file, mentionScorePrepared(row.name, row.path, q), limit);
  }
  if (prefixCount >= limit) return ranked.map((row) => row.file);
  return rankMentionRows(index.rows, q, limit);
}

export type MentionSpan = { start: number; end: number; file: MentionFile };

/** Ranges of `@name` tokens that match a known file, so the composer can color them. */
export function draftMentionSpans(text: string, files: MentionFile[]): MentionSpan[] {
  if (!text.includes("@") || files.length === 0) return [];
  const byName = new Map<string, MentionFile>();
  for (const file of files) {
    const key = file.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, file);
  }
  const spans: MentionSpan[] = [];
  const re = /(^|[\s([{])@([^\s@]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const lead = match[1] ?? "";
    const token = match[2] ?? "";
    const file = byName.get(token.toLowerCase());
    if (!file) continue;
    const start = match.index + lead.length;
    spans.push({ start, end: start + token.length + 1, file });
  }
  return spans;
}

type MentionIndex = Map<string, string>;

const mentionIndex = new WeakMap<readonly MentionFile[], MentionIndex>();

/** Path to display name. Built once per file-list identity, not once per message. */
function fileMentionIndex(files: readonly MentionFile[]): MentionIndex {
  const cached = mentionIndex.get(files);
  if (cached) return cached;
  const byPath: MentionIndex = new Map();
  for (const file of files) {
    const path = file.path.replace(/\\/g, "/");
    const name = file.name || fileBaseName(file.path);
    if (!name || !path.includes("/") || byPath.has(path)) continue;
    byPath.set(path, name);
  }
  mentionIndex.set(files, byPath);
  return byPath;
}

/** A `.` can be an extension or a sentence. Peel trailing punctuation until the path is known. */
function mentionName(byPath: MentionIndex, token: string): { name: string; length: number } | null {
  let end = token.length;
  while (end > 0) {
    const path = token.slice(0, end);
    const name = byPath.get(path);
    if (name) return { name, length: end };
    if (!".,;:!?".includes(token[end - 1] ?? "")) return null;
    end -= 1;
  }
  return null;
}

/**
 * Show a sent file mention as `@name`. The stored prompt keeps the workspace path
 * so the model still sees it; only paths from the mention list are folded.
 * The file list can be every file in the project. Matching the text's own tokens
 * avoids scanning that list, and compiling it into one regex, on every bubble.
 */
export function displayFileMentions(text: string, files: MentionFile[]): string {
  if (!text || !files.length || !text.includes("/")) return text;
  const byPath = fileMentionIndex(files);
  let out = "";
  let cursor = 0;
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "/") continue;
    let start = i;
    while (start > 0 && isMentionPathChar(text[start - 1] ?? "")) start -= 1;
    if (start > 0 && !isMentionLead(text[start - 1] ?? "")) continue;
    let end = i + 1;
    while (end < text.length && isMentionPathChar(text[end] ?? "")) end += 1;
    const found = mentionName(byPath, text.slice(start, end));
    if (!found) continue;
    changed = true;
    out += text.slice(cursor, start);
    out += `@${found.name}`;
    cursor = start + found.length;
    i = cursor - 1;
  }
  if (!changed) return text;
  out += text.slice(cursor);
  return out;
}

function isMentionLead(ch: string): boolean {
  return /\s/.test(ch) || ch === "(" || ch === "[" || ch === "{";
}

function isMentionPathChar(ch: string): boolean {
  // `.` stays inside the token so `prefs.ts` is one path. Trailing punctuation is peeled later.
  return ch !== "" && !/[\s()[\]{},;:!?]/.test(ch);
}

/** Replace each picked `@name` with that file's workspace path. Unpicked mentions stay. */
export function expandFileMentions(text: string, mentions: MentionFile[]): string {
  if (!mentions.length || !text.includes("@")) return text;
  const byName = new Map<string, MentionFile[]>();
  for (const file of mentions) {
    const key = file.name.toLowerCase();
    const rows = byName.get(key) ?? [];
    rows.push(file);
    byName.set(key, rows);
  }
  return text.replace(/(^|[\s([{])@([^\s@]+)/g, (full, lead: string, token: string) => {
    const rows = byName.get(token.toLowerCase());
    if (!rows?.length) return full;
    const picked =
      rows.find((file) => file.name === token) ??
      rows.find((file) => fileBaseName(file.path).toLowerCase() === token.toLowerCase()) ??
      rows[0];
    return `${lead}${picked.path}`;
  });
}

export function applyMention(
  text: string,
  mention: MentionQuery,
  file: MentionFile,
): { text: string; cursor: number } {
  const next = `${text.slice(0, mention.start)}@${file.name} ${text.slice(mention.end)}`;
  const cursor = mention.start + file.name.length + 2;
  return { text: next, cursor };
}

type DirEntry = { name: string; path: string; kind: string };

/** Walk the workspace and collect files, skipping heavy folders. */
export async function collectWorkspaceFiles(
  listDir: (path: string) => Promise<DirEntry[]>,
  cap = 4000,
): Promise<MentionFile[]> {
  const files: MentionFile[] = [];
  const queue = [""];
  const seen = new Set<string>();
  while (queue.length && files.length < cap) {
    const dir = queue.shift() ?? "";
    if (seen.has(dir)) continue;
    seen.add(dir);
    let rows: DirEntry[] = [];
    try {
      rows = await listDir(dir);
    } catch {
      continue;
    }
    for (const row of rows) {
      if (HEAVY_DIRS.has(row.name) || row.name === ".git") continue;
      if (row.kind === "dir") {
        queue.push(row.path);
        continue;
      }
      files.push({ path: row.path.replace(/\\/g, "/"), name: row.name || fileBaseName(row.path) });
      if (files.length >= cap) break;
    }
  }
  return files;
}
