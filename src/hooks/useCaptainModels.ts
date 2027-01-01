import { useEffect, useRef, useSyncExternalStore } from "react";
import { captainOverview, subscribeCaptains } from "../lib/captain-store";

/** Gives every captain a model once captains, chats, and models have loaded. */
export function useCaptainModels(settle: () => Promise<void>, models: number, groups: unknown, chats: number) {
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const latest = useRef(settle);
  latest.current = settle;
  const timer = useRef(0);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      timer.current = 0;
    },
    [],
  );
  useEffect(() => {
    if (!board.captains.length || !models || timer.current) return;
    // Let the live model list replace the cached one first.
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      void latest.current();
    }, 3000);
  }, [board.captains, models, groups, chats]);
}
