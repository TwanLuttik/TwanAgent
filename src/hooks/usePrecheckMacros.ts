import { useCaptainMacroScope, useMacroSelect } from "./useMacros";

/** Macros of this captain's project that can serve as a routine's precheck. */
export function usePrecheckMacros(id: string, on: boolean, chosen: string): { value: string; label: string }[] {
  const scope = useCaptainMacroScope(on ? id : "", "");
  const macros = useMacroSelect(scope, (board) => board.macros);
  const options = macros
    .filter((m) => m.id === chosen || (!m.ask_first && !m.steps.some((s) => s.type === "edit" || s.type === "commit")))
    .map((m) => ({ value: m.id, label: `Macro: ${m.name}` }));
  if (chosen && !options.some((o) => o.value === chosen)) options.push({ value: chosen, label: "Saved macro" });
  return options;
}
