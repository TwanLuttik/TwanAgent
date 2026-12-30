import { useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type MouseEvent, type ReactNode, type Ref } from "react";

/** Middle-click closes a tab the same way the close button does. */
function middleClickClose(onClose: (() => void) | undefined) {
  if (!onClose) return {};
  return {
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onAuxClick: (event: MouseEvent<HTMLElement>) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    },
  };
}

export function ChromeTabStrip({ children }: { children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const watcher = useRef<ResizeObserver | null>(null);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const read = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    el.addEventListener("scroll", read, { passive: true });
    watcher.current = new ResizeObserver(read);
    return () => {
      el.removeEventListener("scroll", read);
      watcher.current?.disconnect();
      watcher.current = null;
    };
  }, []);

  // Observing again reports after this frame's layout. Measuring here would force one.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !watcher.current) return;
    watcher.current.unobserve(el);
    watcher.current.observe(el);
  }, [children]);

  return (
    <div
      className="relative z-10 flex min-h-11 min-w-0 flex-1 items-center self-stretch"
      role="tablist"
      aria-label="Main view"
      data-tauri-drag-region="false"
    >
      <div
        ref={scroller}
        className={`chrome-tab-scroll no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto px-3${edges.left ? " is-scrolled-left" : ""}${edges.right ? " is-scrolled-right" : ""}`}
        data-tauri-drag-region="false"
      >
        {children}
      </div>
      <div className="min-w-0 flex-1 self-stretch" data-tauri-drag-region />
    </div>
  );
}

export function ChromeTab({
  selected,
  label,
  icon,
  running = false,
  grouped = false,
  marked = false,
  accessory,
  expanded,
  tip,
  closeTip,
  onClick,
  onClose,
  onContextMenu,
  className,
  style,
  drag,
  rootRef,
}: {
  selected: boolean;
  label: string;
  icon: ReactNode;
  running?: boolean;
  /** True when this tab sits inside a split group. The group draws the shared face. */
  grouped?: boolean;
  /** Command-clicked, waiting to be grouped into a split. */
  marked?: boolean;
  accessory?: ReactNode;
  /** Set when the tab has a menu. True while that menu is open. */
  expanded?: boolean;
  /** Native tooltip. Pass "" to suppress it. Defaults to the label. */
  tip?: string;
  /** Tooltip on the close button. Defaults to "Close {label}". */
  closeTip?: string;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onClose?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  className?: string;
  style?: CSSProperties;
  /** Pointer drag listeners. Role stays tab. */
  drag?: HTMLAttributes<HTMLDivElement>;
  rootRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={rootRef}
      style={style}
      {...drag}
      role="tab"
      aria-selected={selected}
      aria-busy={running || undefined}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      title={tip ?? label}
      data-tauri-drag-region="false"
      onClick={onClick}
      onContextMenu={onContextMenu}
      {...middleClickClose(onClose)}
      className={`chrome-tab ${selected ? "chrome-tab-on" : "chrome-tab-off"}${onClose ? " chrome-tab-closable" : ""}${grouped ? " chrome-tab-grouped" : ""}${marked ? " chrome-tab-marked" : ""}${className ? ` ${className}` : ""}`}
    >
      {grouped ? null : <span className={`chrome-tab-face${selected ? "" : " chrome-tab-face-off"}`} aria-hidden />}
      <span className="chrome-tab-inner">
        {running ? (
          <span
            className="size-3.5 shrink-0 animate-spin rounded-full border border-current/40 border-t-transparent"
            aria-label="Running"
          />
        ) : (
          icon
        )}
        <span className="chrome-tab-label max-w-[14rem]">{label}</span>
        {accessory}
      </span>
      {onClose ? (
        <button
          type="button"
          aria-label={closeTip ?? `Close ${label}`}
          title={closeTip ?? `Close ${label}`}
          data-tauri-drag-region="false"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          className="chrome-tab-close"
        >
          <span aria-hidden>×</span>
        </button>
      ) : null}
    </div>
  );
}

/** Two conversation tabs that share one chrome face because their chats are side by side. */
export function ChromeTabGroup({
  selected,
  children,
}: {
  selected: boolean;
  children: ReactNode;
}) {
  return (
    <div
      role="presentation"
      data-tauri-drag-region="false"
      className={`chrome-tab-group ${selected ? "chrome-tab-on" : "chrome-tab-off"}`}
    >
      <span className={`chrome-tab-face${selected ? "" : " chrome-tab-face-off"}`} aria-hidden />
      <div className="chrome-tab-group-row">{children}</div>
    </div>
  );
}
