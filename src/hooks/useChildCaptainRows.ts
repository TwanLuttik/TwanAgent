import { useEffect, useRef, useSyncExternalStore } from "react";
import { captainOverview, subscribeCaptains } from "../lib/captain-store";
import { createCaptainOpen, subscribeCreateCaptain } from "../lib/create-captain";

/** Lists captains made elsewhere as soon as the overview knows them. */
export function useChildCaptainRows(fill: () => void, groups: unknown, chats: unknown, workspace: string) {
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const latest = useRef(fill);
  latest.current = fill;
  // Closing the dialog may have changed the default model for new captains.
  const editing = useSyncExternalStore(subscribeCreateCaptain, createCaptainOpen, () => false);
  useEffect(() => {
    latest.current();
  }, [board.captains, groups, chats, workspace, editing]);
}
