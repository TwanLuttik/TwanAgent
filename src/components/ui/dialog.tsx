import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { useDialogMotion, useDialogPop } from "./dialog-motion";
import { dialogOverlayClass, dialogPanelClass } from "./styles";

const widths = {
  sm: "w-[min(320px,calc(100%-2rem))]",
  md: "w-[min(440px,calc(100%-2rem))]",
  lg: "w-[min(640px,calc(100%-2rem))]",
  xl: "w-[min(720px,calc(100%-2rem))]",
  wide: "w-[min(940px,calc(100%-2rem))]",
} as const;

/** True when another live modal is stacked over this one. Docs stays in the DOM, inert, while hidden. */
function coveredByModal(overlay: HTMLElement | null): boolean {
  if (!overlay) return false;
  const depth = (node: Element) => Number.parseInt(getComputedStyle(node).zIndex, 10) || 0;
  const mine = depth(overlay);
  for (const modal of document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')) {
    if (overlay.contains(modal) || modal.closest('[inert], [aria-hidden="true"]')) continue;
    let layer = modal;
    while (layer.parentElement && layer.parentElement !== document.body) layer = layer.parentElement;
    const theirs = depth(layer);
    if (theirs > mine) return true;
    if (theirs === mine && overlay.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
  }
  return false;
}

const INNER_ESCAPE = "dialog-inner-escape";

/** The handler for this Escape. One nested inside another goes first. */
function innerEscape(overlay: HTMLElement | null): Element | null {
  const selector = `[data-${INNER_ESCAPE}]`;
  const focused = document.activeElement?.closest(selector);
  let inner = focused && overlay?.contains(focused) ? focused : (overlay?.querySelector(selector) ?? null);
  for (let deeper = inner?.querySelector(selector); deeper; deeper = deeper.querySelector(selector)) inner = deeper;
  return inner;
}

/** While `active`, Escape inside the surrounding dialog calls `onEscape` instead of closing it. */
export function useInnerEscape(ref: RefObject<HTMLElement | null>, active: boolean, onEscape: () => void) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    const node = ref.current;
    if (!active || !node) return;
    const run = () => latest.current();
    node.setAttribute(`data-${INNER_ESCAPE}`, "");
    node.addEventListener(INNER_ESCAPE, run);
    return () => {
      node.removeAttribute(`data-${INNER_ESCAPE}`);
      node.removeEventListener(INNER_ESCAPE, run);
    };
  }, [ref, active]);
}

/**
 * Centered modal. Escape and a click on the scrim both call onClose.
 * Large animated shells (docs, folder picker) share dialogPanelClass instead.
 */
export function Dialog({
  label,
  onClose,
  onBackdrop,
  children,
  width = "md",
  className = "",
  zClass = "z-[80]",
  flush = false,
  open,
  onExited,
}: {
  label: string;
  onClose?: () => void;
  /** Replaces onClose for a click on the scrim. */
  onBackdrop?: (event: MouseEvent<HTMLDivElement>) => void;
  children: ReactNode;
  width?: keyof typeof widths;
  className?: string;
  zClass?: string;
  /** No padding, for content with its own header and scrolling body. Takes focus while open. */
  flush?: boolean;
  /** Set this to animate the real panel out. useDialogPresence holds the mount until onExited. */
  open?: boolean;
  onExited?: () => void;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const shown = open !== false;
  useDialogMotion(overlayRef, panelRef, open === undefined);
  useDialogPop(overlayRef, panelRef, shown, open !== undefined, onExited);
  const close = shown ? onClose : undefined;

  useEffect(() => {
    if (!flush || !shown) return;
    const before = document.activeElement;
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [flush, shown]);

  useEffect(() => {
    if (!close) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      // An open menu, popover, or dialog on top takes this Escape. The dialog closes on the next one.
      if (document.querySelector('[data-escape-layer]:not([aria-hidden="true"])') || coveredByModal(overlayRef.current)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      // Holding the key must not walk out through every layer.
      if (event.repeat) return;
      const inner = innerEscape(overlayRef.current);
      if (inner) inner.dispatchEvent(new Event(INNER_ESCAPE));
      else close?.();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close]);

  return createPortal(
    <div
      ref={overlayRef}
      className={cn(dialogOverlayClass, zClass, !shown && "pointer-events-none")}
      inert={!shown}
      onMouseDown={(event) => {
        // A dialog stacked on this one from inside it bubbles here through React.
        if (event.target !== event.currentTarget || !close) return;
        if (onBackdrop) onBackdrop(event);
        else close();
      }}
    >
      <div
        ref={panelRef}
        data-dialog-panel
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={flush ? -1 : undefined}
        className={cn(dialogPanelClass, widths[width], !flush && "p-5", className)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** Keeps a Dialog mounted from open until its exit has finished. */
export function useDialogPresence(open: boolean) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return { mounted: open || mounted, motion: { open, onExited: () => setMounted(false) } };
}

export function DialogTitle({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="m-0 text-[14px] font-semibold tracking-[-0.011em] text-ink">
      {children}
    </h2>
  );
}

export function DialogDescription({ children }: { children: ReactNode }) {
  return <p className="mt-1 mb-0 text-[13px] leading-relaxed text-muted">{children}</p>;
}

export function DialogFooter({ children }: { children: ReactNode }) {
  return <div className="mt-4 flex items-center justify-end gap-2">{children}</div>;
}
