import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { holdOverlay } from "../lib/overlay";
import { dismissAnswer, FREE, holdsOverlay, type DismissBy, type ServersHold } from "../lib/server-guard";

/** An edit inside the servers dialog that an accidental close would lose. */
export type GuardedEdit = {
  hold: ServersHold;
  /** Escape, or a click beside the dialog, that the edit handles itself. */
  step: () => void;
  /** Keep the draft while the confirmation has focus. */
  park?: () => void;
  /** Throw the draft away before leaving. */
  discard?: () => void;
  /** Leaves the edit but keeps the dialog open. */
  exit?: () => void;
};

export type ReportEdit = (edit: GuardedEdit | null) => void;

/** Tells the surrounding dialog about this edit for as long as it lasts. */
export function useGuardedEdit(report: ReportEdit, edit: GuardedEdit | null) {
  useLayoutEffect(() => {
    report(edit);
  });
  useLayoutEffect(() => () => report(null), [report]);
}

/** `close` shuts the dialog. `back` only leaves the edit. A function opens another page. */
type Leaving = { to: "close" | "back" | (() => void); hold: ServersHold; focus: Element | null };

export function useServersGuard({ open, onClose }: { open: boolean; onClose?: () => void }) {
  const edit = useRef<GuardedEdit | null>(null);
  const [holding, setHolding] = useState(false);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;
  const release = useRef<(() => void) | null>(null);

  const ask = useCallback((next: Leaving | null) => {
    leavingRef.current = next;
    setLeaving(next);
  }, []);

  const report = useCallback<ReportEdit>(
    (next) => {
      edit.current = next;
      const hold = next?.hold ?? FREE;
      setHolding(holdsOverlay(hold));
      const asked = leavingRef.current;
      // Work that finished, or a flow that moved on, makes the question stale.
      if (asked && dismissAnswer(hold, "close") !== dismissAnswer(asked.hold, "close")) ask(null);
    },
    [ask],
  );

  function goOn(go: (() => void) | undefined) {
    release.current?.();
    release.current = null;
    go?.();
  }

  function close() {
    goOn(onClose);
  }

  function dismiss(by: DismissBy, go?: () => void) {
    if (!open || !(go ?? onClose) || leavingRef.current) return;
    const current = edit.current;
    const hold = current?.hold ?? FREE;
    const answer = dismissAnswer(hold, by);
    if (answer === "close") goOn(go ?? onClose);
    else if (answer === "step") current?.step();
    else {
      current?.park?.();
      ask({ to: go ?? (by === "escape" ? "back" : "close"), hold, focus: document.activeElement });
    }
  }
  const latest = useRef(dismiss);
  latest.current = dismiss;

  useEffect(() => {
    if (!holding || !open) return;
    release.current = holdOverlay((go) => latest.current("close", go));
    // Pressing the close button or another section must not blur a field that saves on blur.
    const keepFocus = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-dialog-close], [data-dialog-nav]")) event.preventDefault();
    };
    window.addEventListener("mousedown", keepFocus, true);
    return () => {
      release.current?.();
      release.current = null;
      window.removeEventListener("mousedown", keepFocus, true);
    };
  }, [holding, open]);

  return {
    report,
    dismiss,
    /** The edit being asked about, while the confirmation is up. */
    asking: leaving?.hold ?? null,
    stay() {
      const focus = leavingRef.current?.focus;
      ask(null);
      if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true });
    },
    leave() {
      const to = leavingRef.current?.to;
      if (!to) return;
      ask(null);
      edit.current?.discard?.();
      if (typeof to === "function") goOn(to);
      else if (to === "close") close();
      else edit.current?.exit?.();
    },
    /** Closes without asking, for a choice that is meant to leave. */
    close,
  };
}
