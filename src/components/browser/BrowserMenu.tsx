import type { RefObject } from "react";
import { zoomLabel } from "../../lib/browser-prefs";
import { PopMenu } from "../composer/PopMenu";
import { MenuSeparator } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui/button";
import { menuItemClass } from "../ui/styles";

export type BrowserMenuItem = { label: string; icon: string; keys?: string; disabled?: boolean; run: () => void } | "separator";

export const PAGE_WIDTHS = [
  { width: 0, label: "Fill" },
  { width: 390, label: "Phone" },
  { width: 768, label: "Tablet" },
  { width: 1280, label: "Desktop" },
];

export function BrowserMenu({
  open,
  anchor,
  onClose,
  page,
  zoom,
  width,
  onZoom,
  onWidth,
  items,
}: {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** A page is loaded, so zoom and width apply. */
  page: boolean;
  zoom: number;
  width: number;
  onZoom: (direction: 1 | -1 | 0) => void;
  onWidth: (width: number) => void;
  items: BrowserMenuItem[];
}) {
  return (
    <PopMenu open={open} anchor={anchor} label="Browser menu" align="end" width={248} placement="below" onClose={onClose}>
      {page ? (
        <>
          <div className="flex h-8 items-center gap-1 pr-1 pl-2 text-[12px] text-ink/80">
            <span className="flex-1">Zoom</span>
            <IconButton tone="flat" size="sm" label="Zoom out" onClick={() => onZoom(-1)}>
              <Symbol name="minus" className="size-3" />
            </IconButton>
            <button type="button" title="Reset zoom" onClick={() => onZoom(0)} className="h-6 w-12 cursor-pointer rounded-[5px] text-[12px] tabular-nums hover:bg-wash">
              {zoomLabel(zoom)}
            </button>
            <IconButton tone="flat" size="sm" label="Zoom in" onClick={() => onZoom(1)}>
              <Symbol name="plus" className="size-3" />
            </IconButton>
          </div>
          <div role="group" aria-label="Page width" className="m-1 grid grid-cols-4 gap-0.5 rounded-[8px] bg-ink/[0.05] p-0.5">
            {PAGE_WIDTHS.map((row) => (
              <button
                key={row.width}
                type="button"
                aria-pressed={row.width === width}
                title={row.width ? `${row.width}px wide` : "Fill the pane"}
                onClick={() => onWidth(row.width)}
                className={`h-6 cursor-pointer rounded-[6px] text-[11px] ${row.width === width ? "bg-ink/12 text-ink" : "text-muted hover:text-ink"}`}
              >
                {row.label}
              </button>
            ))}
          </div>
          <MenuSeparator />
        </>
      ) : null}
      {items.map((item, i) =>
        item === "separator" ? (
          <MenuSeparator key={i} />
        ) : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.run();
            }}
            className={`${menuItemClass} h-7 text-ink/85`}
          >
            <Symbol name={item.icon} className="size-3.5 text-muted" />
            <span className="min-w-0 flex-1 truncate text-[12px]">{item.label}</span>
            {item.keys ? <span className="shrink-0 text-[11px] text-muted">{item.keys}</span> : null}
          </button>
        ),
      )}
    </PopMenu>
  );
}
