export type EditorBuffer = {
  path: string;
  original: string;
  draft: string;
  error: string | null;
};

export type EditorBuffers = Record<string, EditorBuffer>;

export function bufferIsDirty(buffer: EditorBuffer): boolean {
  return buffer.draft !== buffer.original;
}

/**
 * What survives a refresh from disk. Unsaved edits stay. The open file stays too,
 * so it remains on screen while it is read again instead of unmounting.
 */
export function buffersAfterRefresh(buffers: EditorBuffers, open: string): EditorBuffers {
  let next = buffers;
  for (const [file, buffer] of Object.entries(buffers)) {
    if (file === open || bufferIsDirty(buffer)) continue;
    if (next === buffers) next = { ...buffers };
    delete next[file];
  }
  return next;
}

/** Takes a read from disk. An unsaved edit wins, and an unchanged file returns the same object. */
export function buffersWithRead(
  buffers: EditorBuffers,
  path: string,
  read: { text: string } | { error: string },
): EditorBuffers {
  const cur = buffers[path];
  if (cur && bufferIsDirty(cur)) return buffers;
  const text = "text" in read ? read.text : "";
  const error = "error" in read ? read.error : null;
  if (cur && cur.original === text && cur.error === error) return buffers;
  return { ...buffers, [path]: { path, original: text, draft: text, error } };
}

export function sameMarks<K, V>(a: Map<K, V>, b: Map<K, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/** Text as CodeMirror holds it. Given CRLF, its wrapper would replace the whole document on every update. */
export function editorText(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** The smallest single replacement that turns `before` into `after`, so the rest keeps its scroll and cursor. */
export function minimalChange(before: string, after: string): { from: number; to: number; insert: string } {
  const limit = Math.min(before.length, after.length);
  let from = 0;
  while (from < limit && before.charCodeAt(from) === after.charCodeAt(from)) from += 1;
  // Never split a surrogate pair.
  if (from > 0 && isHighSurrogate(before.charCodeAt(from - 1))) from -= 1;
  let tail = 0;
  while (tail < limit - from && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) {
    tail += 1;
  }
  if (tail > 0 && isLowSurrogate(before.charCodeAt(before.length - tail))) tail -= 1;
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}
