import { useRef, useSyncExternalStore } from "react";
import type { CaptainOverview } from "../lib/captain-settings";
import { shareRows } from "../lib/captain-share";
import { captainOverview, subscribeCaptains } from "../lib/captain-store";
import { keepSame } from "../lib/keep-same";

/**
 * Part of the captain overview. The caller renders only when that part changes.
 * `keep` returns the held value when the new one reads the same.
 */
export function useCaptainSelect<T>(select: (view: CaptainOverview) => T, keep: (prev: T, next: T) => T = keepSame): T {
  const held = useRef<{ value: T } | null>(null);
  const read = () => {
    const next = select(captainOverview());
    const value = held.current ? keep(held.current.value, next) : next;
    held.current = { value };
    return value;
  };
  return useSyncExternalStore(subscribeCaptains, read, read);
}

const idOf = (row: { id: string }) => row.id;
const shareById = <T extends { id: string }>(prev: T[], next: T[]) => shareRows(prev, next, idOf);

export const useCaptainRow = (id: string) => useCaptainSelect((view) => view.captains.find((row) => row.id === id));
export const useCaptainLive = (id: string) => useCaptainSelect((view) => view.members.filter((row) => row.captain_id === id), shareById);
export const useCaptainApprovals = (id: string) => useCaptainSelect((view) => view.approvals.filter((row) => row.captain_id === id), shareById);

/** Holds on to the earlier value, or parts of it, while `next` reads the same. */
export function useShared<T>(next: T, share: (prev: T, next: T) => T = keepSame): T {
  const held = useRef<{ from: T; value: T } | null>(null);
  if (!held.current) held.current = { from: next, value: next };
  else if (held.current.from !== next) held.current = { from: next, value: share(held.current.value, next) };
  return held.current.value;
}
