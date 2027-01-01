/**
 * The mounted window of a transcript is counted from its end. Left alone, each
 * row a running turn adds drops one from the top and moves what is being read.
 * A held top pins the first mounted row instead.
 */

type Head = { role: string; content?: string | null };

export type HeldTop = {
  /** Message index of the turn the window starts in. */
  at: number;
  head: Head;
  /** Rows left out above the window, as `visibleTranscriptEnd` counts them in an open turn. */
  skip: number;
  /** Rows mounted when this top was chosen. */
  base: number;
};

/** Rows a window may grow past its first size before it is trimmed, while following the end. */
export const HELD_GROWTH = 192;

function sameHead(a: Head | undefined, b: Head): boolean {
  return a != null && (a === b || (a.role === b.role && String(a.content ?? "") === String(b.content ?? "")));
}

/** Where the held turn begins in `messages`, or -1 when this is not the same history. */
export function findHeldTop(messages: readonly Head[], held: HeldTop): number {
  if (sameHead(messages[held.at], held.head)) return held.at;
  // A compaction notice shifts later messages by one.
  if (held.head.role !== "user") return -1;
  for (const at of [held.at + 1, held.at - 1, held.at + 2]) {
    if (at >= 0 && sameHead(messages[at], held.head)) return at;
  }
  return -1;
}

/** A cut finished turn spends one row on its prompt. A cut open turn does not. */
function promptCost(head: Head, t: number, count: number): number {
  return t < count - 1 && head.role === "user" ? 1 : 0;
}

/** Pin the top of a window that shows the last `rows` rows. `sizes` are the rows of each turn. */
export function holdTop(messages: readonly Head[], starts: readonly number[], sizes: readonly number[], rows: number): HeldTop | null {
  let left = Math.max(1, Math.floor(rows));
  const base = left;
  for (let t = sizes.length - 1; t >= 0; t--) {
    const size = sizes[t]!;
    if (left < size || t === 0) {
      const at = starts[t];
      const head = at == null ? undefined : messages[at];
      if (!head) return null;
      const cut = Math.max(0, size - left);
      return { at: at!, head, skip: cut ? cut + promptCost(head, t, sizes.length) : 0, base };
    }
    left -= size;
  }
  return null;
}

/** Rows from the held top to the end, or -1 when that turn is not among `starts`. */
export function heldRows(held: HeldTop, at: number, starts: readonly number[], sizes: readonly number[]): number {
  const t = starts.lastIndexOf(at);
  if (t < 0) return -1;
  const cut = held.skip ? held.skip - promptCost(held.head, t, sizes.length) : 0;
  let rows = Math.max(1, sizes[t]! - cut);
  for (let i = t + 1; i < sizes.length; i++) rows += sizes[i]!;
  return rows;
}
