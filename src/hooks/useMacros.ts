import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { EMPTY_MACROS, type MacroBoard } from "../lib/captain-macros";
import { isGlobalCaptainHome } from "../lib/captain-profile";
import { captainCan } from "../lib/captain-settings";
import { captainError } from "../lib/captain-store";
import { macroBoard, scopeKey, subscribeMacros, watchMacros, type MacroScope } from "../lib/macro-store";
import { useCaptainRow } from "./useCaptainSelect";

/** Part of a macro scope. The caller renders only when that part changes. */
export function useMacroSelect<T>(scope: MacroScope | null, select: (board: MacroBoard) => T): T {
  const key = scopeKey(scope);
  const held = useRef(scope);
  held.current = scope;
  useEffect(() => (key && held.current ? watchMacros(held.current) : undefined), [key]);
  const read = () => select(key ? macroBoard(key) : EMPTY_MACROS);
  return useSyncExternalStore(subscribeMacros, read, read);
}

export const useMacros = (scope: MacroScope | null) => useMacroSelect(scope, (board) => board);

/** The scope of one captain's project. Null when its server is too old or it has no project. */
export function useCaptainMacroScope(id: string, home: string): MacroScope | null {
  const row = useCaptainRow(id);
  const where = row?.home || home;
  if (!id || !where || isGlobalCaptainHome(where) || !captainCan(row, "macros")) return null;
  return { captain: id, home: where };
}

export function useMacroAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (task: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await task();
      return true;
    } catch (e) {
      setError(captainError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}
