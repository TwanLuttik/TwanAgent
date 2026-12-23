import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { useDialogMotion } from "./dialog-motion";
import { dialogOverlayClass, dialogPanelClass } from "./styles";

const widths = {
  sm: "w-[min(320px,calc(100%-2rem))]",
  md: "w-[min(440px,calc(100%-2rem))]",
  lg: "w-[min(640px,calc(100%-2rem))]",
  xl: "w-[min(720px,calc(100%-2rem))]",
} as const;

/**
 * Centered modal. Escape and a click on the scrim both call onClose.
 * Large animated shells (docs, folder picker) share dialogPanelClass instead.
 */
export function Dialog({
  label,
  onClose,
  children,
  width = "md",
  className = "",
  zClass = "z-[80]",
}: {
  label: string;
  onClose?: () => void;
  children: ReactNode;
  width?: keyof typeof widths;
  className?: string;
  zClass?: string;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogMotion(overlayRef, panelRef);

  useEffect(() => {
    if (!onClose) return;
    const close = onClose;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div ref={overlayRef} className={cn(dialogOverlayClass, zClass)} onMouseDown={() => onClose?.()}>
      <div
        ref={panelRef}
        data-dialog-panel
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cn(dialogPanelClass, widths[width], "p-5", className)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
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
