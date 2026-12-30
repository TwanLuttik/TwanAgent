import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { newThreadKind, newThreadOpen, setNewThreadOpen, subscribeNewThread } from "../../lib/new-thread-open";
import { useMain } from "./context";
import { SessionComposer } from "./SessionComposer";

/** A new conversation floats over the window. Esc returns to the last chat. */
export function NewThreadModal() {
  const { folderOpen } = useMain();
  const open = useSyncExternalStore(subscribeNewThread, newThreadOpen, () => false);
  const panel = useRef<HTMLDivElement>(null);
  const menuAtPress = useRef(false);
  const captain = newThreadKind() === "captain";

  const menuOpen = () => Boolean(panel.current?.querySelector('[aria-expanded="true"]'));
  const focusInput = () => panel.current?.querySelector<HTMLElement>("[data-composer-input]")?.focus();

  useEffect(() => {
    if (!open || folderOpen) return;
    let menuWasOpen = false;
    // Read before any menu closes itself, so one Esc closes one layer.
    function onCapture(event: KeyboardEvent) {
      if (event.key === "Escape") menuWasOpen = menuOpen();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (menuWasOpen) {
        requestAnimationFrame(focusInput);
        return;
      }
      setNewThreadOpen(false);
    }
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, folderOpen]);

  return createPortal(
    <AnimatePresence>
      {open ? (
        <motion.div
          key="new-thread"
          className="fixed inset-0 z-[60] flex items-center justify-center px-6 pb-[8vh]"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
        >
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close"
            className="absolute inset-0 cursor-default bg-canvas/65 backdrop-blur-sm"
            onPointerDown={() => {
              menuAtPress.current = menuOpen();
            }}
            onClick={() => {
              if (menuAtPress.current) {
                menuAtPress.current = false;
                focusInput();
                return;
              }
              setNewThreadOpen(false);
            }}
          />
          <motion.div
            ref={panel}
            role="dialog"
            aria-modal
            aria-label={captain ? "Captain" : "New chat"}
            data-drop-chat="new-thread"
            className="new-thread-dialog relative w-full max-w-[720px]"
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
          >
            <SessionComposer placement="thread" />
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
