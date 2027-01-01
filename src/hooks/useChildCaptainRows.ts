import { useEffect, useRef, useSyncExternalStore } from "react";
import { captainOverview, subscribeCaptains } from "../lib/captain-store";

/** Lists child captains as soon as the overview knows them. */
export function useChildCaptainRows(fill: () => void, groups: unknown, chats: unknown, workspace: string) {
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const latest = useRef(fill);
  latest.current = fill;
  useEffect(() => {
    if (board.captains.length) latest.current();
  }, [board.captains, groups, chats, workspace]);
}
