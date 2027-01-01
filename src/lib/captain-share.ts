import type { CaptainOverview } from "./captain-settings.ts";
import type { Feed, FeedItem } from "./captain-timeline.ts";
import { keepSame, sameData } from "./keep-same.ts";

/** Reuses objects from an earlier read, so memoized views skip what did not change. */

/** `next` with every unchanged row taken from `prev`. The same array when nothing changed. */
export function shareRows<T>(prev: readonly T[] | undefined, next: T[], keyOf: (row: T) => string, share: (a: T, b: T) => T = keepSame): T[] {
  if (!prev || prev === next) return next;
  if (!prev.length) return next.length ? next : (prev as T[]);
  let byKey: Map<string, T> | null = null;
  let same = prev.length === next.length;
  const out = next.map((row, i) => {
    const key = keyOf(row);
    let old: T | undefined = prev[i];
    if (old === undefined || keyOf(old) !== key) {
      byKey ??= new Map(prev.map((item) => [keyOf(item), item]));
      old = byKey.get(key);
    }
    const kept = old === undefined ? row : share(old, row);
    if (kept !== prev[i]) same = false;
    return kept;
  });
  return same ? (prev as T[]) : out;
}

/** `shareRows` for lists whose rows stay at the same place, such as a growing timeline. */
export function shareList<T>(prev: readonly T[] | undefined, next: T[]): T[] {
  if (!prev || prev === next) return next;
  let same = prev.length === next.length;
  const out = next.map((row, i) => {
    const kept = i < prev.length ? keepSame(prev[i], row) : row;
    if (kept !== prev[i]) same = false;
    return kept;
  });
  return same ? (prev as T[]) : out;
}

const idOf = (row: { id: string }) => row.id;
const keyOf = (row: { key: string }) => row.key;

/**
 * Unchanged rows of the overview keep their identity. The list of captains stays
 * a new array, because effects keyed on it retry their work on every update.
 */
export function shareOverview(prev: CaptainOverview, next: CaptainOverview): CaptainOverview {
  const captains = shareRows(prev.captains, next.captains, idOf);
  return {
    ...next,
    captains: captains === prev.captains && next.captains !== prev.captains ? captains.slice() : captains,
    approvals: shareRows(prev.approvals, next.approvals, idOf),
    members: shareRows(prev.members, next.members, idOf),
  };
}

function shareItem(prev: FeedItem, next: FeedItem): FeedItem {
  if (prev === next) return prev;
  if (prev.kind === "team" && next.kind === "team") {
    const runs = shareRows(prev.runs, next.runs, keyOf);
    const merged = runs === next.runs ? next : { ...next, runs };
    return runs === prev.runs ? keepSame(prev, merged) : merged;
  }
  return keepSame(prev, next);
}

export function shareFeedItems(prev: readonly FeedItem[] | undefined, next: FeedItem[]): FeedItem[] {
  return shareRows(prev, next, keyOf, shareItem);
}

/** Every save rebuilds the whole feed. Items that read the same keep their identity. */
export function shareFeed(prev: Feed | undefined, next: Feed): Feed {
  if (!prev || prev === next) return next;
  const items = shareFeedItems(prev.items, next.items);
  const trailing = keepSame(prev.trailing, next.trailing);
  const replies = keepSame(prev.replies, next.replies);
  if (items === prev.items && trailing === prev.trailing && replies === prev.replies && prev.asking === next.asking) return prev;
  return { items, trailing, replies, asking: next.asking };
}

/** `next` with unchanged values taken from `prev`. The same map when nothing changed. */
export function shareMap<K, V>(prev: ReadonlyMap<K, V> | undefined, next: Map<K, V>): Map<K, V> {
  if (!prev || prev === next) return next;
  let same = prev.size === next.size;
  const out = new Map<K, V>();
  for (const [key, value] of next) {
    const old = prev.get(key);
    const kept = old !== undefined && sameData(old, value) ? old : value;
    if (kept !== old) same = false;
    out.set(key, kept);
  }
  return same ? (prev as Map<K, V>) : out;
}

/** Same keys holding the same values. */
export function sameShallow<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.is(left[key], right[key]));
}
