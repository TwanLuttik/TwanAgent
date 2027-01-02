import { useEffect, useRef, useSyncExternalStore } from "react";
import { captainOverview, subscribeCaptains } from "../lib/captain-store";
import { onMobileModelChanged, type MobileModelChange } from "../lib/tauri";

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

/** Keeps the composer in step with model changes made on a phone. */
export function useFollowedCaptainModels(follow: (change: MobileModelChange) => void, followRemote: () => void) {
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const latest = useRef({ follow, followRemote });
  latest.current = { follow, followRemote };
  useEffect(() => {
    let gone = false;
    let stop: (() => void) | undefined;
    onMobileModelChanged((change) => latest.current.follow(change))
      .then((off) => (gone ? off() : (stop = off)))
      .catch(() => undefined);
    return () => {
      gone = true;
      stop?.();
    };
  }, []);
  useEffect(() => {
    latest.current.followRemote();
  }, [board.captains]);
}
