import { useEffect, useRef } from "react";
import { useStableCallback } from "./useStableCallback";

/** Calls `onDone` once `ms` of unpaused time has passed. */
export function useNoticeTimer(ms: number, paused: boolean, onDone: () => void): void {
  const left = useRef(ms);
  const done = useStableCallback(onDone);
  useEffect(() => {
    if (paused || ms <= 0) return;
    const started = Date.now();
    const id = window.setTimeout(done, Math.max(0, left.current));
    return () => {
      window.clearTimeout(id);
      left.current -= Date.now() - started;
    };
  }, [ms, paused, done]);
}
