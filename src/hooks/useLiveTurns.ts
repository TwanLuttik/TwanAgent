import { useCallback, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { ChatUsage } from "../lib/context";
import {
  liveTurns,
  liveUsage,
  sidebarTurns,
  turnActivityNow,
  turnStepNow,
  updateLiveTurns,
  usageTick,
  type TurnMap,
} from "../lib/live-turns";

const quiet = () => () => undefined;

/**
 * Replaces `useState` for the running turns. The setter takes the same updates,
 * but an activity change alone does not render the caller. Views read activity
 * with `useTurnActivity` or `useLiveTurns`.
 */
export function useRunningTurns(): [TurnMap, Dispatch<SetStateAction<TurnMap>>] {
  const [shown, setShown] = useState(liveTurns.get);
  const set = useCallback((update: SetStateAction<TurnMap>) => {
    const next = updateLiveTurns(update);
    if (next) setShown(next);
  }, []);
  return [shown, set];
}

export function useTurnActivity(map: Readonly<TurnMap> | undefined, id: string, sidebar = false) {
  const read = () => turnActivityNow(map, id, sidebar);
  const source = sidebar ? sidebarTurns : liveTurns;
  return useSyncExternalStore(map?.[id] && liveTurns.owns(map) ? source.subscribe : quiet, read, read);
}

/** When the current step of one turn began. Changes with its activity. */
export function useTurnStepAt(map: Readonly<TurnMap> | undefined, id: string, sidebar = false): number {
  const read = () => turnStepNow(map, id);
  const source = sidebar ? sidebarTurns : liveTurns;
  return useSyncExternalStore(map?.[id] && liveTurns.owns(map) ? source.subscribe : quiet, read, read);
}

/** The whole map at the sidebar's pace. Prefer `useTurnActivity` where one chat's label is enough. */
export function useSidebarTurns<T extends Readonly<TurnMap>>(map: T): T {
  const live = liveTurns.owns(map);
  const read = () => (live ? (sidebarTurns.get() as T) : map);
  return useSyncExternalStore(live ? sidebarTurns.subscribe : quiet, read, read);
}

export function useChatUsage(id: string): ChatUsage | undefined {
  const read = () => liveUsage.get()[id];
  return useSyncExternalStore(liveUsage.subscribe, read, read);
}

export function useUsageTick(): number {
  return useSyncExternalStore(usageTick.subscribe, usageTick.get, usageTick.get);
}
