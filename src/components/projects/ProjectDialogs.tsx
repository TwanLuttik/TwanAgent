import { useEffect, useState } from "react";
import * as api from "../../lib/tauri";
import { Button } from "../Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import type { ProjectRemoval } from "../../lib/tauri";
import { formatBytes } from "../../lib/usage";
import { AnchoredMenu, MenuItem, MenuSeparator, MenuSubmenu } from "../ContextMenu";

export function ProjectContextMenu({
  x,
  y,
  name,
  path,
  onNewChat,
  onCaptain,
  onFavorite,
  favorite = false,
  onSettings,
  onDelete,
  onCopied,
  onReveal,
  onLocate,
  onGroup,
  addTargets,
  onAddTo,
  removeLabel = "Remove project",
  removeDanger = true,
  zIndex,
}: {
  x: number;
  y: number;
  name: string;
  path?: string;
  onNewChat?: () => void;
  onCaptain?: () => void;
  onFavorite?: () => void;
  favorite?: boolean;
  onSettings?: () => void;
  onDelete: () => void;
  onCopied?: () => void;
  onReveal?: () => void;
  onLocate?: () => void;
  onGroup?: () => void;
  addTargets?: { path: string; name: string }[];
  onAddTo?: (groupPath: string) => void;
  removeLabel?: string;
  removeDanger?: boolean;
  /** Raises the menu over a dialog. Escape then closes only the menu. */
  zIndex?: number;
}) {
  const hasActions = Boolean(onNewChat || onCaptain || onFavorite || onSettings);
  const hasPlace = Boolean(onReveal || onLocate || path);
  const hasOrganize = Boolean(onGroup || (addTargets && addTargets.length > 0));
  return (
    <AnchoredMenu x={x} y={y} label={name} zIndex={zIndex} escapeLayer={zIndex != null}>
      {onNewChat ? <MenuItem onClick={onNewChat}>New chat</MenuItem> : null}
      {onCaptain ? <MenuItem onClick={onCaptain}>Captain</MenuItem> : null}
      {onFavorite ? <MenuItem onClick={onFavorite}>{favorite ? "Unfavorite" : "Favorite"}</MenuItem> : null}
      {onSettings ? <MenuItem onClick={onSettings}>Settings</MenuItem> : null}
      {hasActions && hasPlace ? <MenuSeparator /> : null}
      {onLocate ? <MenuItem onClick={onLocate}>Locate folder</MenuItem> : null}
      {onReveal ? <MenuItem onClick={onReveal}>Open in Finder</MenuItem> : null}
      {path ? (
        <MenuItem
          onClick={() => {
            void navigator.clipboard.writeText(path).catch(() => undefined);
            onCopied?.();
          }}
        >
          Copy path
        </MenuItem>
      ) : null}
      {(hasActions || hasPlace) && hasOrganize ? <MenuSeparator /> : null}
      {onGroup ? <MenuItem onClick={onGroup}>Group projects</MenuItem> : null}
      {addTargets && addTargets.length > 0 ? (
        <MenuSubmenu label="Add to group">
          {addTargets.map((target) => (
            <MenuItem key={target.path} onClick={() => onAddTo?.(target.path)}>
              {target.name}
            </MenuItem>
          ))}
        </MenuSubmenu>
      ) : null}
      {hasActions || hasPlace || hasOrganize ? <MenuSeparator /> : null}
      <MenuItem danger={removeDanger} onClick={onDelete}>
        {removeLabel}
      </MenuItem>
    </AnchoredMenu>
  );
}

export type ProjectDeleteMode = "list" | "files" | "worktrees";

export function DeleteProjectDialog({
  name,
  path,
  appManaged,
  zClass = "z-50",
  onCancel,
  onConfirm,
}: {
  zClass?: string;
  name: string;
  path: string;
  appManaged: boolean;
  onCancel: () => void;
  onConfirm: (mode: ProjectDeleteMode) => void;
}) {
  const [report, setReport] = useState<ProjectRemoval | null>(null);
  useEffect(() => {
    let gone = false;
    void api.projectRemoval(path).then(
      (next) => {
        if (!gone) setReport(next);
      },
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [path]);
  const worktrees = (report?.worktrees ?? 0) + (report?.app ?? 0);
  const everything = (report?.project ?? 0) + worktrees;
  const count = report?.worktree_count ?? 0;
  const hasWorktrees = count > 0 || (report?.worktrees ?? 0) > 0;
  const [mode, setMode] = useState<ProjectDeleteMode | null>(null);
  const chosen = mode === "worktrees" && !hasWorktrees ? null : mode;
  return (
    <Dialog label={`Remove ${name}`} onClose={onCancel} width="sm" zClass={zClass}>
      <div
        onKeyDown={(ev) => {
          if (ev.key === "Enter" && chosen) onConfirm(chosen);
        }}
      >
        <DialogTitle>Remove {name}?</DialogTitle>
        <DialogDescription>
          Choose what leaves the disk. The project folder stays unless you delete it.
        </DialogDescription>
        <div className="mt-3 flex flex-col gap-0.5" role="radiogroup" aria-label="What to remove">
          {hasWorktrees ? (
            <DeleteChoice
              label={count === 1 ? "Delete worktree" : "Delete worktrees"}
              detail={
                report
                  ? `Removes ${count === 1 ? "the checkout" : `${count} checkouts`} and frees ${formatBytes(worktrees)}. The project stays.`
                  : "Checking how much the checkouts use…"
              }
              selected={chosen === "worktrees"}
              onClick={() => setMode("worktrees")}
            />
          ) : null}
          <DeleteChoice
            label={appManaged ? "Delete project" : "Delete all files"}
            detail={
              report
                ? `Deletes the folder, its chats, and its worktrees. Frees ${formatBytes(everything)}.`
                : "Checking how much this project uses…"
            }
            selected={chosen === "files"}
            onClick={() => setMode("files")}
          />
          <DeleteChoice
            label="Remove from list"
            detail="The folder on disk is left alone. It just leaves the sidebar."
            selected={chosen === "list"}
            onClick={() => setMode("list")}
          />
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" variant="danger-fill" disabled={!chosen} onClick={() => chosen && onConfirm(chosen)}>
            Confirm
          </Button>
        </DialogFooter>
      </div>
    </Dialog>
  );
}

function DeleteChoice({
  label,
  detail,
  selected,
  onClick,
}: {
  label: string;
  detail: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={`flex items-start gap-2 rounded-[6px] px-2 py-1.5 text-left hover:bg-wash ${
        selected ? "bg-select" : ""
      }`}
    >
      <span
        className={`mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border ${
          selected ? "border-err" : "border-muted/50"
        }`}
      >
        {selected ? <span className="size-1.5 rounded-full bg-err" /> : null}
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] text-ink">{label}</span>
        <span className="mt-0.5 block text-[11px] leading-snug text-muted">{detail}</span>
      </span>
    </button>
  );
}

function locateError(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message.trim()) return err.message;
  return "Could not use that folder";
}

/** Point a missing project at the folder it moved to. Chats stay with the project. */
export function LocateFolderDialog({
  name,
  path,
  zClass = "z-50",
  onCancel,
  onConfirm,
}: {
  zClass?: string;
  name: string;
  path: string;
  onCancel: () => void;
  onConfirm: (path: string) => Promise<void>;
}) {
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function choose() {
    setError("");
    const picked = await api.pickDir();
    if (picked) setChosen(picked);
  }

  async function confirm() {
    if (!chosen || busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm(chosen);
    } catch (err) {
      setError(locateError(err));
      setBusy(false);
    }
  }

  return (
    <Dialog label={`Locate ${name}`} onClose={busy ? undefined : onCancel} width="md" zClass={zClass}>
      <div
        onKeyDown={(ev) => {
          if (ev.key === "Enter" && chosen && !busy) void confirm();
        }}
      >
        <DialogTitle>Locate {name}</DialogTitle>
        <DialogDescription>
          This folder is no longer where it was saved. Choose it if you moved it, and the project continues there.
        </DialogDescription>
        <p className="mt-3 mb-0 truncate rounded-[6px] bg-wash px-2 py-1.5 font-mono text-[11px] text-muted" title={path}>
          {path}
        </p>
        <button
          type="button"
          onClick={() => void choose()}
          disabled={busy}
          className="mt-2 flex w-full items-center rounded-[8px] border border-line bg-panel px-2.5 py-2 text-left text-[12px] hover:bg-wash disabled:opacity-60"
        >
          <span className={`min-w-0 flex-1 truncate ${chosen ? "font-mono text-ink" : "text-muted"}`}>
            {chosen || "Choose folder"}
          </span>
        </button>
        {error ? <p className="mt-2 mb-0 text-[12px] text-err">{error}</p> : null}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" variant="primary" disabled={!chosen || busy} onClick={() => void confirm()}>
            Continue
          </Button>
        </DialogFooter>
      </div>
    </Dialog>
  );
}
