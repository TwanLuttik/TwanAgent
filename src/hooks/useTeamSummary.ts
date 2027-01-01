import { useCallback, useEffect, useSyncExternalStore } from "react";
import { readTeamSummary, SUMMARY_BATCH, summaryUnsupported, type MemberBrief } from "../lib/captain-summary";
import { captainError, loadTeamSummary } from "../lib/captain-store";
import { keepSame } from "../lib/keep-same";

/** Summaries of finished member work, fetched in batches for the rows on screen. */

type Shelf = {
  captain: string;
  home: string;
  held: Map<string, MemberBrief>;
  /** The mark each member was last asked at. */
  asked: Map<string, string>;
  queue: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | undefined;
  off: boolean;
  listeners: Set<() => void>;
};

const shelves = new Map<string, Shelf>();
const KEPT = 6;

function shelfFor(captain: string, home: string): Shelf {
  const key = `${home}\0${captain}`;
  let shelf = shelves.get(key);
  if (!shelf) {
    shelf = { captain, home, held: new Map(), asked: new Map(), queue: new Map(), timer: undefined, off: false, listeners: new Set() };
    shelves.set(key, shelf);
    for (const [old, row] of shelves) {
      if (shelves.size <= KEPT) break;
      if (old !== key && !row.listeners.size) shelves.delete(old);
    }
  }
  return shelf;
}

async function flush(shelf: Shelf) {
  shelf.timer = undefined;
  const batch = [...shelf.queue].slice(0, SUMMARY_BATCH);
  for (const [id, mark] of batch) {
    shelf.queue.delete(id);
    shelf.asked.set(id, mark);
  }
  if (shelf.queue.size) shelf.timer = setTimeout(() => void flush(shelf), 60);
  if (!batch.length || shelf.off) return;
  try {
    const got = readTeamSummary(await loadTeamSummary(shelf.captain, shelf.home, batch.map(([id]) => id)));
    if (!got) {
      shelf.off = true;
      return;
    }
    let moved = false;
    for (const [id, brief] of got) {
      const before = shelf.held.get(id);
      const next = before ? keepSame(before, brief) : brief;
      if (next !== before) {
        shelf.held.set(id, next);
        moved = true;
      }
    }
    if (moved) {
      shelf.held = new Map(shelf.held);
      for (const l of shelf.listeners) l();
    }
  } catch (error) {
    if (summaryUnsupported(captainError(error))) shelf.off = true;
    // Otherwise the next change of that member asks again.
    else for (const [id] of batch) shelf.asked.delete(id);
  }
}

export type SummaryWant = { id: string; mark: string };

/** Briefs of the wanted members. `on` is false when the captain's server can't give them. */
export function useTeamSummary(captain: string, home: string, on: boolean, wanted: readonly SummaryWant[]): ReadonlyMap<string, MemberBrief> {
  const subscribe = useCallback(
    (listener: () => void) => {
      const shelf = shelfFor(captain, home);
      shelf.listeners.add(listener);
      return () => void shelf.listeners.delete(listener);
    },
    [captain, home],
  );
  const held = useSyncExternalStore(subscribe, () => shelfFor(captain, home).held);
  useEffect(() => {
    if (!on || !captain || !home) return;
    const shelf = shelfFor(captain, home);
    if (shelf.off) return;
    for (const { id, mark } of wanted) if (id && shelf.asked.get(id) !== mark) shelf.queue.set(id, mark);
    if (shelf.queue.size && !shelf.timer) shelf.timer = setTimeout(() => void flush(shelf), 80);
  }, [captain, home, on, wanted]);
  return held;
}
