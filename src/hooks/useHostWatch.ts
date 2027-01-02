import { useEffect, useRef, useSyncExternalStore } from "react";
import { holdHostWatch } from "../lib/host-watch";
import { watchServerHost } from "../lib/tauri";

function subscribe(fn: () => void) {
  document.addEventListener("visibilitychange", fn);
  return () => document.removeEventListener("visibilitychange", fn);
}

const isVisible = () => document.visibilityState !== "hidden";

/** Receive live readings for these servers while mounted and the window is visible. */
export function useHostWatch(ids: readonly string[], onResume?: () => void): boolean {
  const visible = useSyncExternalStore(subscribe, isVisible, isVisible);
  const key = JSON.stringify(ids);
  const resume = useRef(onResume);
  resume.current = onResume;
  const wasHidden = useRef(false);

  useEffect(() => {
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    if (wasHidden.current) {
      wasHidden.current = false;
      resume.current?.();
    }
    return holdHostWatch(JSON.parse(key) as string[], watchServerHost);
  }, [key, visible]);

  return visible;
}
