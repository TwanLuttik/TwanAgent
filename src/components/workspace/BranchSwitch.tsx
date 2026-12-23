import { useEffect, useRef, useState } from "react";
import type { GitWorktree } from "../../lib/tauri";
import { MenuItem, MenuLabel, MenuSeparator } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopChoice, PopMenu } from "../composer/PopMenu";

export function BranchSwitch({
  current,
  names,
  switching,
  onSwitch,
  upstream,
  ahead,
  behind,
  workspace,
  worktrees,
  busy,
  onOpenWorktree,
  onCreateWorktree,
  onRemoveWorktree,
}: {
  current: string | null;
  names: string[];
  switching: boolean;
  onSwitch: (name: string) => void;
  upstream: string | null;
  ahead: number;
  behind: number;
  workspace: string;
  worktrees: GitWorktree[];
  busy: boolean;
  onOpenWorktree: (path: string) => void;
  onCreateWorktree: (branch: string) => void;
  onRemoveWorktree: (path: string) => void;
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
        title={here?.path || (current ? `Branch ${current}` : label)}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        className={`flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[12px] hover:bg-wash disabled:opacity-50 ${
          open ? "bg-wash text-ink" : "text-ink"
        }`}
      >
        <Symbol name="arrow.triangle.branch" className="size-3.5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate">{switching ? "Switching…" : label}</span>
        {ahead > 0 ? <span className="shrink-0 text-[10px] font-medium text-ok">↑{ahead}</span> : null}
        {behind > 0 ? <span className="shrink-0 text-[10px] font-medium text-warn">↓{behind}</span> : null}
        {canOpen ? <Symbol name="chevron.down" className={`size-2.5 shrink-0 text-muted transition-transform duration-150 ${open ? "rotate-180" : ""}`} /> : null}
      </button>
      <PopMenu open={open} anchor={button} label="Branches and worktrees" width="anchor" onClose={close}>
        <div className="max-h-72 overflow-auto">
          {worktrees.length ? (
            <>
              <MenuLabel>Worktrees</MenuLabel>
              {worktrees.map((row) => {
                const selected = sameGitPath(row.path, workspace);
                const name = row.detached ? "detached" : row.branch || folderName(row.path);
                return (
                  <div key={row.path} className="group/wt relative">
                    <PopChoice
                      label={name}
                      meta={row.main ? "main" : folderName(row.path)}
                      icon="arrow.triangle.branch"
                      title={row.path}
                      selected={selected}
                      onPick={() => {
                        if (selected) return;
                        close();
                        onOpenWorktree(row.path);
                      }}
                    />
                    {!row.main && !selected ? (
                      <button
                        type="button"
                        aria-label={`Remove worktree ${name}`}
                        title="Remove worktree"
                        disabled={busy}
                        onClick={() => onRemoveWorktree(row.path)}
                        className="absolute top-1 right-1 z-10 flex size-5 items-center justify-center rounded text-muted opacity-0 hover:bg-wash-strong hover:text-err group-hover/wt:opacity-100 disabled:opacity-40"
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
                  <span className="min-w-0 flex-1 truncate" title={upstream && name === current ? upstream : undefined}>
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
          <input
            ref={field}
            value={draft}
            aria-label="New worktree name"
            placeholder="feat/name"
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
            className="h-7 w-full rounded-[5px] bg-transparent px-2 text-[13px] text-ink outline-none placeholder:text-muted"
          />
        ) : (
          <MenuItem disabled={busy} onClick={() => setNaming(true)}>
            <Symbol name="plus" className="size-3.5 shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate">New worktree</span>
          </MenuItem>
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
