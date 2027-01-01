import type { CSSProperties, HTMLAttributes, MouseEvent, ReactNode, Ref } from "react";
import { useTabStrip } from "../hooks/useTabStrip";
import { Symbol } from "./Symbol";
import { Spinner } from "./ui/spinner";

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

export function tabEdgeClass(edges: { left: boolean; right: boolean }): string {
  return `${edges.left ? " is-scrolled-left" : ""}${edges.right ? " is-scrolled-right" : ""}`;
}

/** `activeKey` is the `tabKey` of the selected tab. `layout` changes when tabs are added, closed, or moved. */
export function ChromeTabStrip({ activeKey, layout, children }: { activeKey: string; layout: string; children: ReactNode }) {
  const [scroller, edges] = useTabStrip(activeKey, layout);
  return (
    <div
      className="relative z-10 flex min-h-11 min-w-0 flex-1 items-center self-stretch"
      role="tablist"
      aria-label="Main view"
      data-tauri-drag-region="false"
    >
      <div
        ref={scroller}
        className={`chrome-tab-scroll no-scrollbar flex min-w-0 items-center gap-1 self-stretch overflow-x-auto overflow-y-hidden px-3${tabEdgeClass(edges)}`}
        data-tauri-drag-region="false"
      >
        {children}
      </div>
      <div className="min-w-0 flex-1 self-stretch" data-tauri-drag-region />
    </div>
  );
}

export function ChromeTab({
  tabKey,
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
  /** Names this tab inside its strip, so the strip can scroll to it. */
  tabKey?: string;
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
      data-tab-key={tabKey}
      data-tauri-drag-region="false"
      onClick={onClick}
      onContextMenu={onContextMenu}
      {...middleClickClose(onClose)}
      className={`chrome-tab ${selected ? "chrome-tab-on" : "chrome-tab-off"}${onClose ? " chrome-tab-closable" : ""}${grouped ? " chrome-tab-grouped" : ""}${marked ? " chrome-tab-marked" : ""}${className ? ` ${className}` : ""}`}
    >
      <span className="chrome-tab-face" aria-hidden />
      <span className="chrome-tab-inner">
        <span className="chrome-tab-icon">
          {running ? <Spinner className="chrome-tab-spinner" label="Running" /> : icon}
        </span>
        <span className="chrome-tab-label">{label}</span>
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
          <Symbol name="xmark" className="size-[11px]" />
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
      <span className="chrome-tab-face" aria-hidden />
      <div className="chrome-tab-group-row">{children}</div>
    </div>
  );
}
