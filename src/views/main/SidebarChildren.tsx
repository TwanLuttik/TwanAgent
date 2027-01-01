import { memo, useState } from "react";
import { ChildFace, ChildGlyph, childLabel } from "../../components/captain/ChildBits";
import { Symbol } from "../../components/Symbol";
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui";
import type { SidebarChild } from "../../hooks/useSidebarChildren";
import type { CaptainIcon } from "../../lib/captain-profile";

type RowActions = {
  onOpen: (captain: CaptainIcon) => void;
  onMenu: (captain: CaptainIcon, x: number, y: number) => void;
  onReopen?: (captain: CaptainIcon) => void;
};

/** `id` when it names one of these children, so a change elsewhere leaves the group alone. */
export function childAmong(id: string, rows: readonly SidebarChild[], closed: readonly SidebarChild[]): string {
  return id && (rows.some((row) => row.captain.id === id) || closed.some((row) => row.captain.id === id)) ? id : "";
}

/** Child captains under their parent, with closed ones behind a disclosure. */
export const SidebarChildren = memo(function SidebarChildren({
  rows,
  closed,
  activeId,
  heldId,
  ...actions
}: RowActions & { rows: readonly SidebarChild[]; closed: readonly SidebarChild[]; activeId: string; heldId: string }) {
  const [shown, setShown] = useState(false);
  if (!rows.length && !closed.length) return null;
  const unfolded = shown || closed.some((row) => row.captain.id === activeId);
  const draw = (row: SidebarChild) => (
    <ChildRow key={row.captain.id} row={row} current={row.captain.id === activeId} held={row.captain.id === heldId} {...actions} />
  );
  return (
    <div role="group" aria-label="Child captains" className="mt-0.5 mb-1 ml-[23px] flex flex-col gap-px border-l border-ink/10 pl-1.5">
      {rows.map(draw)}
      {closed.length ? (
        <>
          <button
            type="button"
            aria-expanded={unfolded}
            onClick={() => setShown(!unfolded)}
            className="flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-[6px] px-2 text-left text-[11.5px] text-muted/80 outline-none hover:bg-wash hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30 focus-visible:ring-inset"
          >
            <Symbol name="chevron.right" className={`mx-1 size-2.5 shrink-0 transition-transform motion-reduce:transition-none ${unfolded ? "rotate-90" : ""}`} />
            {closed.length} closed
          </button>
          {unfolded ? closed.map(draw) : null}
        </>
      ) : null}
    </div>
  );
});

const ChildRow = memo(function ChildRow({ row, current, held, onOpen, onMenu, onReopen }: RowActions & { row: SidebarChild; current: boolean; held: boolean }) {
  const { captain, badge, status } = row;
  const closed = status === "closed";
  const unread = badge === "unread" && !closed;
  const needs = status === "needs you";
  const label = `${captain.name} · ${childLabel(status).toLowerCase()}${unread ? " · unread" : ""}`;
  const reopen = closed && onReopen && row.reopenable;
  return (
    <div className={`group/child flex min-w-0 items-center rounded-[6px] transition-colors duration-150 motion-reduce:transition-none ${current ? "bg-select" : held ? "bg-wash" : "hover:bg-wash"}`}>
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-current={current ? "true" : undefined}
        onClick={() => onOpen(captain)}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(captain, event.clientX, event.clientY);
        }}
        className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/30 focus-visible:ring-inset"
      >
        <ChildFace face={captain} name={captain.name} moving={status === "working"} className={`size-[18px] ${closed ? "opacity-50" : ""}`} />
        <span className={`min-w-0 flex-1 truncate text-[12.5px] ${unread || needs ? "font-semibold text-ink" : current ? "font-medium text-ink" : closed ? "text-muted" : "text-ink/80 group-hover/child:text-ink"}`}>
          {captain.name}
        </span>
        {reopen ? null : (
          <span className={`flex shrink-0 items-center gap-1 text-[11px] ${needs ? "font-medium text-[color-mix(in_srgb,var(--color-warn)_80%,var(--color-ink))]" : "text-muted/85"}`}>
            {childLabel(status)}
            <ChildGlyph status={status} className="size-3" />
          </span>
        )}
        {unread ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent" /> : null}
      </button>
      {reopen ? (
        <button
          type="button"
          aria-label={`Reopen ${captain.name}`}
          onClick={() => onReopen(captain)}
          className="mr-1 h-5 shrink-0 cursor-pointer rounded-[5px] px-1.5 text-[11px] font-medium text-muted outline-none hover:bg-wash-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30"
        >
          Reopen
        </button>
      ) : null}
    </div>
  );
});

export const ChildDialogs = memo(function ChildDialogs({
  confirming,
  problem,
  onConfirm,
  onCancel,
  onDismiss,
}: {
  confirming: { captain: CaptainIcon; text: string; action: string } | null;
  problem: { name: string; text: string } | null;
  onConfirm: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  if (confirming) {
    return (
      <Dialog label={`Close ${confirming.captain.name}`} onClose={onCancel} width="sm" zClass="z-[80]">
        <DialogTitle>Close {confirming.captain.name}?</DialogTitle>
        <DialogDescription>{confirming.text}</DialogDescription>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="danger-fill" size="sm" onClick={onConfirm}>
            {confirming.action}
          </Button>
        </DialogFooter>
      </Dialog>
    );
  }
  if (!problem) return null;
  return (
    <Dialog label={`Couldn't update ${problem.name}`} onClose={onDismiss} width="sm" zClass="z-[80]">
      <DialogTitle>Couldn't update {problem.name}</DialogTitle>
      <DialogDescription>{problem.text}</DialogDescription>
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
          OK
        </Button>
      </DialogFooter>
    </Dialog>
  );
});
