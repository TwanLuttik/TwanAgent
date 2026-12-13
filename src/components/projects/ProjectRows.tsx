import { type HTMLAttributes, type ReactNode } from "react";
import { Button } from "../Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { useSortable } from "@dnd-kit/sortable";
import { CSS, type Transform } from "@dnd-kit/utilities";
import type { ProjectGit } from "../../lib/project-git";
import type { WorktreeChild } from "../../lib/worktree.ts";
import { AnchoredMenu } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { MachineHover } from "./MachineHover";

/** Move the held row without stretching it to the height of the row it passes over. */
function rowDragTransform(transform: Transform | null): string | undefined {
  if (!transform) return undefined;
  return CSS.Translate.toString({ ...transform, scaleX: 1, scaleY: 1 });
}

export function ProjectSection({
  id,
  header,
  children,
  card = false,
  open = true,
}: {
  id: string;
  header: (drag: HTMLAttributes<HTMLDivElement>) => ReactNode;
  children?: ReactNode;
  /** A project group. The card face stays mounted so it can ease in and out. */
  card?: boolean;
  /** Whether that card is showing. Ignored when `card` is false. */
  open?: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    // Tab would focus this drag handle and WKWebView paints that as a selection bar.
    attributes: { tabIndex: -1 },
  });
  const body = (
    <>
      {header({ ...attributes, ...listeners })}
      {children}
    </>
  );
  return (
    <section
      ref={setNodeRef}
      style={{ transform: rowDragTransform(transform), transition }}
      className={isDragging ? "relative z-10 opacity-70" : undefined}
    >
      {card ? <GroupCard open={open}>{body}</GroupCard> : body}
    </section>
  );
}

/** Stays mounted so the face eases in with the body and eases out as it closes. */
function GroupCard({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      className={`overflow-hidden border transition-[background-color,border-color,border-radius,margin,padding] duration-200 ease-out motion-reduce:transition-none ${
        open
          ? "mb-1 rounded-[12px] border-line/40 bg-wash/40 p-1"
          : "mb-0 rounded-[6px] border-transparent bg-transparent p-0"
      }`}
    >
      {children}
    </div>
  );
}

export function ProjectGitRow({ git }: { git: ProjectGit }) {
  const tracking = [git.ahead ? `↑${git.ahead}` : "", git.behind ? `↓${git.behind}` : ""].filter(Boolean);
  return (
    <div className="mr-1 flex h-6 max-w-[46%] shrink-0 items-center gap-1 text-[11px] text-muted select-none">
      <Symbol name="arrow.triangle.branch" className="size-3.5 shrink-0 text-ok" />
      <span className="min-w-0 truncate" title={git.branch}>
        {git.branch}
      </span>
      {tracking.length ? (
        <span className="shrink-0 font-mono text-[10px] text-muted/80 tabular-nums">{tracking.join(" ")}</span>
      ) : null}
    </div>
  );
}

export function WorktreeRow({
  child,
  closed,
  current,
  onToggle,
  onOpen,
  onMenu,
}: {
  child: WorktreeChild;
  closed: boolean;
  current: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onMenu: (x: number, y: number) => void;
}) {
  return (
    <div
      className={`group/wt flex h-6 items-center gap-1 rounded-[6px] pr-1 pl-1 text-[11px] select-none hover:bg-wash ${
        current ? "bg-wash-strong/70" : ""
      }`}
      onContextMenu={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onMenu(ev.clientX, ev.clientY);
      }}
    >
      <button
        type="button"
        aria-label={closed ? `Expand ${child.branch}` : `Collapse ${child.branch}`}
        onClick={onToggle}
        className="flex size-5 shrink-0 items-center justify-center rounded text-muted hover:text-ink"
      >
        <Symbol
          name="chevron.down"
          className={`size-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none ${
            closed ? "-rotate-90" : ""
          }`}
        />
      </button>
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
        <Symbol name="arrow.triangle.branch" className={`size-3 shrink-0 ${current ? "text-ok" : "text-ok/70"}`} />
        <span className={`min-w-0 flex-1 truncate ${current ? "font-medium text-ink" : "text-ink/65"}`} title={child.branch}>
          {child.branch}
        </span>
      </button>
    </div>
  );
}

export function WorktreeContextMenu({
  x,
  y,
  name,
  onNewChat,
  onDelete,
}: {
  x: number;
  y: number;
  name: string;
  onNewChat: () => void;
  onDelete?: () => void;
}) {
  return (
    <AnchoredMenu x={x} y={y} label={name}>
      <button
        type="button"
        role="menuitem"
        onClick={onNewChat}
        className="flex w-full px-2.5 py-1.5 text-left text-[13px] text-ink/80 hover:bg-inset"
      >
        New chat
      </button>
      {onDelete ? (
        <button
          type="button"
          role="menuitem"
          onClick={onDelete}
          className="flex w-full px-2.5 py-1.5 text-left text-[13px] text-err hover:bg-inset"
        >
          Delete
        </button>
      ) : null}
    </AnchoredMenu>
  );
}

export function DeleteWorktreeDialog({
  name,
  onCancel,
  onConfirm,
}: {
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog label={`Delete ${name}`} onClose={onCancel} width="sm">
      <DialogTitle>Delete {name}?</DialogTitle>
      <DialogDescription>This removes the worktree and deletes its folder. Uncommitted changes keep the folder.</DialogDescription>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" variant="danger-fill" onClick={onConfirm}>
          Delete
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Status icons that sit on the project name. Add the next one as another child. */
export function ProjectMarks({
  remote,
  server,
}: {
  remote?: boolean;
  server?: {
    machineName: string;
    host: string;
    user: string;
    port: number;
    remotePath: string;
    online: boolean;
    providers?: string[];
  };
}) {
  if (!remote && !server?.host) return null;
  const offline = server?.online === false;
  return (
    <MachineHover
      host={server?.host ?? ""}
      port={server?.port || 22}
      name={server?.machineName ?? ""}
      online={server ? server.online !== false : null}
      className="ml-auto flex shrink-0 items-center pr-1.5 pl-1.5"
    >
      <span className={offline ? "text-err" : "text-[#3b82f6]"} aria-label={offline ? "Cloud project offline" : "Cloud project"}>
        <Symbol name="server.rack" className="size-4" />
      </span>
    </MachineHover>
  );
}
