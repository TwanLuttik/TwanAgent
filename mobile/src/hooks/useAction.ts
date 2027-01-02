import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { explain } from "../lib/errors";
import { haptic } from "../platform/native";

export const ToastContext = createContext<(text: string) => void>(() => {});
export const useToast = () => useContext(ToastContext);

/** One action at a time; failures surface as a toast. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const lock = useRef(false);
  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>) => {
      if (lock.current) return false;
      lock.current = true;
      setBusy(key);
      try {
        await fn();
        return true;
      } catch (e) {
        haptic.error();
        toast(explain(e));
        return false;
      } finally {
        lock.current = false;
        setBusy(null);
      }
    },
    [toast],
  );
  return { busy, run };
}

export type StopPhase = "idle" | "confirm" | "stopping";

/** Tap once to arm, again to stop, like the desktop. */
export function useConfirm(fn: () => Promise<unknown>) {
  const [phase, setPhase] = useState<StopPhase>("idle");
  const { run } = useAction();
  useEffect(() => {
    if (phase !== "confirm") return;
    const t = setTimeout(() => setPhase("idle"), 3000);
    return () => clearTimeout(t);
  }, [phase]);
  const press = async () => {
    if (phase === "idle") {
      haptic.warn();
      return setPhase("confirm");
    }
    if (phase !== "confirm") return;
    haptic.medium();
    setPhase("stopping");
    await run("go", fn);
    setPhase("idle");
  };
  return { phase, press };
}
