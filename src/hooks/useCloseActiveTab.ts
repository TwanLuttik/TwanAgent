import { useEffect, useRef } from "react";
import { isMacOS } from "../components/WindowButtons";
import { activeTabToClose, type ActiveTabSurface, type ClosableTab } from "../lib/active-tab";
import { isCloseTabHotkey } from "../lib/hotkeys";

/**
 * A dialog sitting on top of the tab bar. Docs stays mounted after it closes,
 * so a hidden dialog must not block the shortcut.
 */
function modalCoversTabs(): boolean {
  for (const node of document.querySelectorAll("[role='dialog']")) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.closest("[aria-hidden='true']")) continue;
    return true;
  }
  return false;
}

/** ⌘W / Ctrl+W closes the selected chrome tab. The window stays open. */
export function useCloseActiveTab(surface: ActiveTabSurface, close: (target: ClosableTab) => void) {
  const surfaceRef = useRef(surface);
  const closeRef = useRef(close);
  surfaceRef.current = surface;
  closeRef.current = close;

  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      if (!isCloseTabHotkey(ev, isMacOS())) return;
      // The menu used to close the window on this key. Swallow it even when
      // there is no tab, so a repeat cannot fall through to that.
      ev.preventDefault();
      ev.stopPropagation();
      const target = activeTabToClose(surfaceRef.current);
      // The servers dialog decides for itself whether it may close.
      if (target?.kind !== "servers" && modalCoversTabs()) return;
      if (!target) return;
      closeRef.current(target);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}
