import { useEffect, useRef, useState } from "react";
import type { GitWorktree } from "../../lib/tauri";
import { MenuItem, MenuLabel, MenuSeparator } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopChoice, PopMenu } from "../composer/PopMenu";
import { controlTransition, focusRing } from "../ui/styles";
import { gitFieldClass } from "./gitBits";

export function BranchSwitch({
  current,
  names,
  switching,
  onSwitch,
  upstream,
  workspace,
  worktrees,
  busy,
  onOpenWorktree,
  onCreateWorktree,
  onRemoveWorktree,
  onNewBranch,
}: {
  current: string | null;
  names: string[];
  switching: boolean;
  onSwitch: (name: string) => void;
  upstream: string | null;
  workspace: string;
  worktrees: GitWorktree[];
  busy: boolean;
  onOpenWorktree: (path: string) => void;
  onCreateWorktree: (branch: string) => void;
  onRemoveWorktree: (path: string) => void;
  /** Left out where a branch cannot be made. */
  onNewBranch?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [draft, setDraft] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const here = worktrees.find((row) => sameGitPath(row.path, workspace)) ?? null;
  const label = here
    ? here.detached
      ? "detached"
      : here.branch || current || folderName(here.path)
    : current || (names.length ? "Detached HEAD" : "No git repo");
  const canOpen = (names.length > 0 || worktrees.length > 0) && !switching;
  const checkedOut = new Set(
    worktrees.map((row) => (row.detached ? "" : row.branch || "")).filter(Boolean),
  );
  const otherBranches = names.filter((name) => name !== current && !checkedOut.has(name));
  const hint = here?.path || (current ? `Branch ${current}` : label);

  useEffect(() => {
    if (naming) field.current?.focus();
  }, [naming]);

  function close() {
    setOpen(false);
    setNaming(false);
    setDraft("");
  }

  function createWorktree() {
    const name = draft.trim();
    if (!name || busy) return;
    close();
    onCreateWorktree(name);
  }

  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        disabled={!canOpen}
        aria-haspopup="menu"
        aria-expanded={open}
        title={upstream ? `${hint}\nTracks ${upstream}` : hint}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        className={`flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 text-left text-ink hover:bg-wash disabled:cursor-default disabled:text-muted disabled:hover:bg-transparent ${controlTransition} ${focusRing} ${
          open ? "bg-wash" : ""
        }`}
      >
        <Symbol name="arrow.triangle.branch" className="size-3.5 text-muted" />
        <span className="min-w-0 truncate text-[13px] font-medium">{switching ? "Switching…" : label}</span>
        {canOpen ? <Symbol name="chevron.down" className={`size-3 text-muted transition-transform duration-150 ${open ? "rotate-180" : ""}`} /> : null}
      </button>
      <PopMenu open={open} anchor={button} label="Branches and worktrees" placement="below" width={240} onClose={close}>
        <div className="max-h-72 overflow-auto">
          {worktrees.length ? (
            <>
              <MenuLabel>Worktrees</MenuLabel>
              {worktrees.map((row) => {
                const selected = sameGitPath(row.path, workspace);
                const name = row.detached ? "detached" : row.branch || folderName(row.path);
                const note = row.main ? "main" : folderName(row.path);
                const removable = !row.main && !selected;
                return (
                  <div key={row.path} className="group/wt relative">
                    {/* The remove button takes the place of the note on the right. */}
                    <div className={removable ? "group-hover/wt:[&_span.shrink-0]:invisible" : ""}>
                      <PopChoice
                        label={name}
                        meta={note === name ? undefined : note}
                        icon="arrow.triangle.branch"
                        title={row.path}
                        selected={selected}
                        onPick={() => {
                          close();
                          if (!selected) onOpenWorktree(row.path);
                        }}
                      />
                    </div>
                    {removable ? (
                      <button
                        type="button"
                        aria-label={`Remove worktree ${name}`}
                        title="Remove worktree"
                        disabled={busy}
                        onClick={() => onRemoveWorktree(row.path)}
                        className="absolute top-0.5 right-1 z-10 flex size-6 items-center justify-center rounded-[6px] text-muted opacity-0 hover:bg-wash-strong hover:text-err group-hover/wt:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                      >
                        <Symbol name="xmark" className="size-3" />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </>
          ) : null}
          {otherBranches.length ? (
            <>
              <MenuLabel>Branches</MenuLabel>
              {otherBranches.map((name) => (
                <MenuItem
                  key={name}
                  onClick={() => {
                    close();
                    onSwitch(name);
                  }}
                >
                  <Symbol name="arrow.triangle.branch" className="size-3.5 shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 truncate text-[12px]" title={name}>
                    {name}
                  </span>
                </MenuItem>
              ))}
            </>
          ) : null}
          {!worktrees.length && !otherBranches.length ? (
            <p className="px-2 py-2 text-[12px] text-muted">No other branches</p>
          ) : null}
        </div>
        <MenuSeparator />
        {naming ? (
          <div className="text-[12px]">
            <input
              ref={field}
              value={draft}
              aria-label="New worktree name"
              placeholder="feat/name"
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  createWorktree();
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setNaming(false);
                  setDraft("");
                }
              }}
              className={gitFieldClass}
            />
          </div>
        ) : (
          <>
            {onNewBranch ? (
              <MenuItem
                disabled={busy}
                onClick={() => {
                  close();
                  onNewBranch();
                }}
              >
                <Symbol name="plus" className="size-3.5 shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-[12px]">New branch</span>
              </MenuItem>
            ) : null}
            <MenuItem disabled={busy} onClick={() => setNaming(true)}>
              <Symbol name="plus" className="size-3.5 shrink-0 text-muted" />
              <span className="min-w-0 flex-1 truncate text-[12px]">New worktree</span>
            </MenuItem>
          </>
        )}
      </PopMenu>
    </div>
  );
}

function sameGitPath(a: string, b: string): boolean {
  return a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function folderName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}
