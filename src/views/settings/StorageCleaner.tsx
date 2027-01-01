import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { controlTransition, focusRing, menuSurfaceClass } from "../../components/ui/styles";
import { GitSpinner } from "../../components/workspace/gitBits";
import type { CleanPhase } from "../../hooks/useStorageInventory";
import { cn } from "../../lib/cn";
import { countLabel } from "../../lib/settings-projects";
import { splitTotal, type StorageSplit } from "../../lib/storage-cache";
import { folderBytes, percentOf, type CleanJob } from "../../lib/storage-clean";
import type { CleanableFolder, CleanableKind } from "../../lib/tauri";
import { formatBytes } from "../../lib/usage";

export const REPO_HINT = "Project files, git history, and worktrees";

export function appHint(split: StorageSplit): string {
  return `Chats ${formatBytes(split.chatData)} · Attachments ${formatBytes(split.attachments)}`;
}

function Legend({ color, label, bytes, hint }: { color: string; label: string; bytes: number; hint?: string }) {
  return (
    <span className="flex items-center gap-1.5" title={hint}>
      <span className={cn("size-2 shrink-0 rounded-full", color)} />
      {label} <span className="font-medium text-ink">{formatBytes(bytes)}</span>
    </span>
  );
}

const segment = "h-full transition-[width] duration-300 ease-out motion-reduce:transition-none";

/** Total use, with the part the selection frees marked on the bar. */
export function StorageOverview({
  split,
  freeable,
  picked,
  counts,
}: {
  split: StorageSplit;
  freeable: number;
  picked: number;
  counts: string;
}) {
  const { repo, app, total } = splitTotal(split);
  const free = Math.min(freeable, repo);
  const chosen = Math.min(picked, free);
  const kept = repo - free;
  const width = (bytes: number) => ({ width: `${percentOf(bytes, total)}%` });
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex items-baseline gap-2 tabular-nums">
          <span className="text-[24px] leading-none font-semibold tracking-tight text-ink">{formatBytes(total)}</span>
          <span className="text-[12px] text-muted">used</span>
          {chosen > 0 ? <span className="text-[12px] text-ok">{formatBytes(total - chosen)} after cleaning</span> : null}
        </div>
        <span className="text-[12px] text-muted tabular-nums">{counts}</span>
      </div>
      <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-ink/[0.06]" aria-hidden>
        <div className={cn(segment, "bg-accent")} style={width(kept)} />
        <div className={cn(segment, "bg-ok/40")} style={width(free - chosen)} />
        <div className={cn(segment, "bg-ok")} style={width(chosen)} />
        {/* Keep a visible sliver: chats are often a tiny share of the repos. */}
        {app > 0 ? <div className="min-w-1 flex-1 bg-warn" /> : null}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted tabular-nums">
        <span className="flex items-center gap-1.5">
          <Legend color="bg-accent" label="Repo data" bytes={repo} hint={REPO_HINT} />
          {free > 0 ? (
            <span className="flex items-center gap-1.5" title="Generated folders inside your projects that can be rebuilt">
              including <span className="size-2 shrink-0 rounded-full bg-ok" />
              <span className="font-medium text-ink">{formatBytes(free)}</span> that can be freed
            </span>
          ) : null}
        </span>
        <Legend color="bg-warn" label="TwanAgent data" bytes={app} hint={appHint(split)} />
      </div>
    </div>
  );
}

/** Which kinds of generated folders the cleaner takes. */
export function KindPicker({
  kinds,
  skip,
  disabled,
  onToggle,
}: {
  kinds: { id: CleanableKind; label: string; hint: string; bytes: number }[];
  skip: ReadonlySet<CleanableKind>;
  disabled: boolean;
  onToggle: (id: CleanableKind) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Folders to clean">
      {kinds.map((kind) => {
        const on = !skip.has(kind.id);
        return (
          <button
            key={kind.id}
            type="button"
            role="checkbox"
            aria-checked={on}
            title={kind.hint}
            disabled={disabled}
            onClick={() => onToggle(kind.id)}
            className={cn(
              "flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] disabled:cursor-default disabled:opacity-50",
              controlTransition,
              focusRing,
              on ? "bg-ok/12 text-ink hover:bg-ok/18" : "bg-ink/[0.04] text-muted hover:bg-ink/[0.08] hover:text-ink",
            )}
          >
            <span
              className={cn(
                "flex size-3.5 shrink-0 items-center justify-center rounded-full",
                on ? "bg-ok text-white" : "ring-1 ring-ink/25 ring-inset",
              )}
            >
              {on ? <Symbol name="checkmark" className="size-2.5" /> : null}
            </span>
            {kind.label}
            <span className="text-muted tabular-nums">{formatBytes(kind.bytes)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Stays at the bottom of the page and adds up the selection. */
export function CleanBar({
  phase,
  projects,
  folders,
  bytes,
  available,
  onSelectAll,
  onClear,
  onClean,
  onDismiss,
}: {
  phase: CleanPhase;
  projects: number;
  folders: number;
  bytes: number;
  /** What selecting everything shown would free. */
  available: number;
  onSelectAll?: () => void;
  onClear: () => void;
  onClean: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className={cn(menuSurfaceClass, "sticky -bottom-3 z-10 -mx-3.5 px-3.5 py-2.5")} aria-live="polite">
      {phase.phase === "cleaning" ? (
        <div className="flex min-h-9 items-center gap-3">
          <span className="flex text-muted">
            <GitSpinner />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] text-ink">Cleaning {phase.current}…</div>
            <div className="text-[12px] text-muted tabular-nums">
              Project {phase.done + 1} of {phase.total}
              {phase.freed > 0 ? ` · ${formatBytes(phase.freed)} freed so far` : ""}
            </div>
          </div>
        </div>
      ) : phase.phase === "done" && projects === 0 ? (
        <div>
          <div className="flex min-h-9 items-center gap-3">
            <Symbol
              name={phase.failed.length ? "exclamationmark.triangle.fill" : "checkmark.circle.fill"}
              className={cn("size-4 shrink-0", phase.failed.length ? "text-warn" : "text-ok")}
            />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-ink tabular-nums">Freed {formatBytes(phase.freed)}</div>
              <div className="text-[12px] text-muted">
                Removed {countLabel(phase.removed, "folder")}
                {phase.failed.length ? ` · ${phase.failed.length} could not be cleaned` : ""}
              </div>
            </div>
            <Button size="sm" onClick={onDismiss}>
              Done
            </Button>
          </div>
          {phase.failed.length ? (
            <ul className="m-0 mt-2 grid max-h-28 list-none gap-1 overflow-y-auto p-0 text-[12px] text-muted">
              {phase.failed.map((row) => (
                <li key={row.path} className="break-words">
                  <span className="text-ink">{row.name}</span> · {row.path}: {row.error}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <div className="flex min-h-9 items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-ink tabular-nums">
              {projects ? (
                <>
                  <span className="text-ok">{formatBytes(bytes)}</span> will be freed
                </>
              ) : (
                "Select projects to clean up"
              )}
            </div>
            <div className="truncate text-[12px] text-muted tabular-nums">
              {projects
                ? `${countLabel(folders, "folder")} in ${countLabel(projects, "project")}`
                : `Up to ${formatBytes(available)} available`}
            </div>
          </div>
          {onSelectAll ? (
            <Button size="sm" variant="toolbar" onClick={onSelectAll}>
              Select all
            </Button>
          ) : null}
          {projects ? (
            <Button size="sm" variant="toolbar" onClick={onClear}>
              Clear
            </Button>
          ) : null}
          <Button variant="primary" disabled={!projects} onClick={onClean}>
            <Symbol name="trash" className="size-3.5" />
            Clean up
          </Button>
        </div>
      )}
    </div>
  );
}

const LIST_CAP = 6;

/** The largest folders, then one line for the rest. */
export function FolderList({
  folders,
  treeLabel,
  cap = LIST_CAP,
}: {
  folders: readonly CleanableFolder[];
  treeLabel?: (worktree: string) => string;
  cap?: number;
}) {
  const shown = folders.length > cap + 1 ? folders.slice(0, cap) : folders;
  const rest = folders.slice(shown.length);
  return (
    <ul className="m-0 grid list-none gap-0.5 p-0 text-[12px]">
      {shown.map((folder) => (
        <li key={folder.path} className="flex min-w-0 items-center gap-2 py-0.5" title={folder.path}>
          <Symbol name="folder" className="size-3 shrink-0 text-muted" />
          <span className="min-w-0 truncate font-mono text-[11px] text-ink/85">{folder.rel}</span>
          {folder.worktree ? (
            <span className="flex min-w-0 shrink items-center gap-1 text-[11px] text-muted">
              <Symbol name="arrow.triangle.branch" className="size-2.5 shrink-0" />
              <span className="truncate">{treeLabel ? treeLabel(folder.worktree) : folder.worktree.split(/[/\\]/).pop()}</span>
            </span>
          ) : null}
          <span className="ml-auto shrink-0 pl-2 text-muted tabular-nums">{formatBytes(folder.bytes)}</span>
        </li>
      ))}
      {rest.length ? (
        <li className="flex items-center justify-between gap-2 py-0.5 pl-5 text-muted">
          <span>{countLabel(rest.length, "more folder")}</span>
          <span className="tabular-nums">{formatBytes(folderBytes(rest))}</span>
        </li>
      ) : null}
    </ul>
  );
}

export function ConfirmCleanDialog({
  jobs,
  bytes,
  folders,
  treeLabel,
  onCancel,
  onConfirm,
}: {
  jobs: CleanJob[];
  bytes: number;
  folders: number;
  treeLabel: (project: string, worktree: string) => string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = `Free ${formatBytes(bytes)}?`;
  return (
    <Dialog label={title} onClose={onCancel} width="md">
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>
        This permanently deletes {countLabel(folders, "generated folder")} in {countLabel(jobs.length, "project")}. Source
        code, git history, and chats stay. You will need to reinstall dependencies or rebuild before running these
        projects again.
      </DialogDescription>
      <div className="mt-3 grid max-h-72 gap-3 overflow-y-auto rounded-[10px] bg-ink/[0.04] p-3">
        {jobs.map((job) => (
          <div key={job.path} className="min-w-0">
            <div className="mb-1 flex items-center justify-between gap-2 text-[13px] font-medium text-ink">
              <span className="truncate">{job.name}</span>
              <span className="shrink-0 tabular-nums">{formatBytes(job.bytes)}</span>
            </div>
            <FolderList folders={job.folders} cap={4} treeLabel={(tree) => treeLabel(job.path, tree)} />
          </div>
        ))}
      </div>
      <DialogFooter>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="danger-fill" onClick={onConfirm}>
          Delete folders
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
