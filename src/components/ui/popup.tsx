import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { menuMotionOrigin, placePopup, type PopupRect } from "../../lib/menu-place";
import { popoverClass } from "./styles";

export type { PopupRect };

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const ENTER_MS = 160;

export type PopupPoint = { x: number; y: number };

type PopupBox = {
  left: number;
  top: number;
  originX: "left" | "right";
  originY: "top" | "bottom";
};

/**
 * A surface anchored to a point, usually the click.
 * The near edge lines up with that point and flips to stay on screen.
 * Escape and a click outside both call onClose.
 */
export function Popup({
  point,
  anchor,
  label,
  onClose,
  onEscape,
  children,
  className = "",
  width = 360,
}: {
  point: PopupPoint;
  /** Box that was clicked. The popup sits outside it, still lined up with point. */
  anchor?: PopupRect;
  label: string;
  onClose: () => void;
  /** Escape key. Defaults to onClose. */
  onEscape?: () => void;
  children: ReactNode;
  className?: string;
  width?: number;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const played = useRef(false);
  const [box, setBox] = useState<PopupBox | null>(null);
  const dismiss = onEscape ?? onClose;

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    function place() {
      const el = panel.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const placed = placePopup(
        point.x,
        point.y,
        rect.width,
        rect.height,
        { width: window.innerWidth, height: window.innerHeight },
        8,
        8,
        anchor,
      );
      const origin = menuMotionOrigin(point.x, point.y, placed, rect.width, rect.height);
      const next = { ...placed, ...origin };
      setBox((current) =>
        current &&
        current.left === next.left &&
        current.top === next.top &&
        current.originX === next.originX &&
        current.originY === next.originY
          ? current
          : next,
      );
    }
    place();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    ro?.observe(node);
    window.addEventListener("resize", place);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [point.x, point.y, anchor?.left, anchor?.top, anchor?.right, anchor?.bottom]);

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node || !box || played.current) return;
    played.current = true;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const fromY = box.originY === "bottom" ? 6 : -6;
    node.animate(
      [
        { opacity: 0, transform: `translateY(${fromY}px) scale(0.98)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: ENTER_MS, easing: EASE, fill: "backwards" },
    );
  }, [box]);

  useEffect(() => {
    function onDoc(event: MouseEvent) {
      if (panel.current?.contains(event.target as Node)) return;
      onClose();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    }
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose, dismiss]);

  if (typeof document === "undefined") return null;
  const panelWidth = Math.max(160, Math.min(width, window.innerWidth - 16));
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={label}
      aria-modal="false"
      data-popup=""
      className={cn("fixed z-[80] overflow-hidden", popoverClass, className)}
      style={{
        left: box?.left ?? point.x,
        top: box?.top ?? point.y,
        width: panelWidth,
        visibility: box ? "visible" : "hidden",
        transformOrigin: box ? `${box.originX} ${box.originY}` : "top left",
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}
