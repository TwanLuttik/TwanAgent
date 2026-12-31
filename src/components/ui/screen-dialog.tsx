import { createContext, useContext, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { Symbol } from "../Symbol";
import { IconButton } from "./button";
import { Dialog, DialogTitle } from "./dialog";

export type ScreenDialogMotion = { open: boolean; onExited: () => void };

type Slots = { lead: HTMLElement | null; note: HTMLElement | null; actions: HTMLElement | null };

const HeaderSlots = createContext<Slots>({ lead: null, note: null, actions: null });

/**
 * Lets a page fill the header of the dialog around it.
 * `lead` replaces the title, `note` sits beside it, and `actions` go before the close button.
 */
export function InHeader({ at, children }: { at: keyof Slots; children: ReactNode }) {
  const slot = useContext(HeaderSlots)[at];
  return slot ? createPortal(children, slot) : null;
}

/** The wide floating shell of Settings, with its sections down the left side. Pair it with ScreenDialogBody. */
export function ScreenDialog({
  title,
  onClose,
  onBackdrop,
  motion,
  sidebar,
  collapsed = false,
  onCollapse,
  section,
  children,
}: {
  title: string;
  onClose?: () => void;
  /** Replaces onClose for a click beside the dialog. */
  onBackdrop?: (event: MouseEvent<HTMLDivElement>) => void;
  motion: ScreenDialogMotion;
  /** Navigation down the left side. The title sits above it. */
  sidebar: ReactNode;
  /** Narrows the sidebar to its icons. */
  collapsed?: boolean;
  /** Shows a button that collapses and expands the sidebar. */
  onCollapse?: () => void;
  /** Name of the open section, shown over the content. */
  section?: string;
  children: ReactNode;
}) {
  const [lead, setLead] = useState<HTMLElement | null>(null);
  const [note, setNote] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ lead, note, actions }), [lead, note, actions]);
  const toggle = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <Dialog
      label={title}
      {...motion}
      onClose={onClose}
      onBackdrop={onBackdrop}
      width="wide"
      zClass="z-[70]"
      flush
      className="flex h-[min(780px,calc(100%-2rem))]"
    >
      <div
        data-dialog-nav
        className={cn(
          "flex shrink-0 flex-col overflow-hidden bg-ink/[0.025] transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          collapsed ? "w-14" : "w-[200px]",
        )}
      >
        <div className={cn("flex h-14 shrink-0 items-center", collapsed ? "justify-center" : "justify-between pr-3.5 pl-[22px]")}>
          {collapsed ? null : (
            <div className="min-w-0 overflow-hidden whitespace-nowrap">
              <DialogTitle>{title}</DialogTitle>
            </div>
          )}
          {onCollapse ? (
            <IconButton tone="flat" label={toggle} title="" data-tip={toggle} data-tip-side={collapsed ? "right" : "bottom"} onClick={onCollapse}>
              <Symbol name="sidebar.left" className="size-4" />
            </IconButton>
          ) : null}
        </div>
        {sidebar}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 pr-4 pl-[22px]">
          <div ref={setLead} className="peer flex min-w-0 flex-1 items-center empty:hidden" />
          <div className="shrink-0 whitespace-nowrap peer-[:not(:empty)]:hidden">
            <DialogTitle>{section}</DialogTitle>
          </div>
          <div ref={setNote} className="flex min-w-0 items-center empty:hidden" />
          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            <div ref={setActions} className="flex min-w-0 items-center gap-1.5 empty:hidden" />
            <IconButton tone="flat" data-dialog-close label={`Close ${title.toLowerCase()}`} title="Close" onClick={() => onClose?.()}>
              <Symbol name="xmark" className="size-3.5" />
            </IconButton>
          </div>
        </header>
        <HeaderSlots value={slots}>{children}</HeaderSlots>
      </div>
    </Dialog>
  );
}

/** Scrolling content under the header. Give it the tab as its key to start each tab at the top. */
export function ScreenDialogBody({ children }: { children: ReactNode }) {
  return (
    <div role="tabpanel" className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6 [scrollbar-gutter:stable_both-edges]">
      {children}
    </div>
  );
}
