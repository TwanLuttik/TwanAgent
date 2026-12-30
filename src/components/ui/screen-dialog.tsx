import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Symbol } from "../Symbol";
import { IconButton } from "./button";
import { Dialog, DialogTitle } from "./dialog";

export type ScreenDialogMotion = { open: boolean; onExited: () => void };

/** The wide floating shell that app screens such as Usage and Settings share. Pair it with ScreenDialogBody. */
export function ScreenDialog({
  title,
  onClose,
  motion,
  tabs,
  sidebar,
  section,
  actions,
  children,
}: {
  title: string;
  onClose?: () => void;
  motion: ScreenDialogMotion;
  /** Tabs beside the title. */
  tabs?: ReactNode;
  /** Navigation down the left side, for a longer list of sections. The title moves above it. */
  sidebar?: ReactNode;
  /** Name of the open section, shown over the content when there is a sidebar. */
  section?: string;
  /** Controls before the close button. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  const header = (
    <header className={cn("flex h-14 shrink-0 items-center gap-3 pr-4", sidebar ? "pl-[22px]" : "pl-6")}>
      <DialogTitle>{sidebar ? section : title}</DialogTitle>
      {tabs}
      <div className="ml-auto flex items-center gap-1.5">
        {actions}
        <IconButton tone="flat" label={`Close ${title.toLowerCase()}`} title="Close" onClick={() => onClose?.()}>
          <Symbol name="xmark" className="size-3.5" />
        </IconButton>
      </div>
    </header>
  );
  return (
    <Dialog
      label={title}
      {...motion}
      onClose={onClose}
      width="wide"
      zClass="z-[70]"
      flush
      className={cn("flex h-[min(780px,calc(100%-2rem))]", !sidebar && "flex-col")}
    >
      {sidebar ? (
        <>
          <div className="flex w-[200px] shrink-0 flex-col bg-ink/[0.025]">
            <div className="flex h-14 shrink-0 items-center pl-[22px]">
              <DialogTitle>{title}</DialogTitle>
            </div>
            {sidebar}
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            {header}
            {children}
          </div>
        </>
      ) : (
        <>
          {header}
          {children}
        </>
      )}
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
