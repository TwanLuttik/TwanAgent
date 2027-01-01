import { useEffect, useRef, useState } from "react";
import { projectKey } from "../../lib/core";
import { keepSameAs } from "../../lib/keep-same";
import {
  pullRequestChoices,
  subscribeWorktreeLists,
  worktreeChoices,
  worktreeListsFor,
  type PullRequestChoice,
} from "../../lib/worktree";
import type { GitPullRequest } from "../../lib/tauri";
import * as api from "../../lib/tauri";
import { MenuItem, MenuLabel, MenuSeparator } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopChoice, PopMenu } from "./PopMenu";

const NO_PULLS: GitPullRequest[] = [];
/** Pull requests per checkout, so switching back between projects does not ask GitHub again. */
const knownPulls = new Map<string, { at: number; rows: GitPullRequest[] }>();
const PULLS_FRESH_MS = 30_000;

export function WorktreeBar({
  workspace,
  suggested,
  onOpen,
  onCreate,
  onOpenPullRequest,
  checkingOut = 0,
  locked = false,
}: {
  workspace: string;
  suggested: string;
  onOpen: (path: string) => void;
  onCreate?: (branch: string) => void;
  onOpenPullRequest?: (number: number) => void;
  checkingOut?: number;
  /** An existing chat stays on this checkout. The name stays, the menu does not. */
  locked?: boolean;
}) {
  const [tick, setTick] = useState(0);
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [requests, setRequests] = useState<GitPullRequest[]>(() => knownPulls.get(workspace)?.rows ?? NO_PULLS);
  const [showClosed, setShowClosed] = useState(false);
  const [seenWorkspace, setSeenWorkspace] = useState(workspace);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const pullsEnabled = onOpenPullRequest != null;
  useEffect(() => subscribeWorktreeLists(() => setTick((n) => n + 1)), []);
  if (seenWorkspace !== workspace) {
    setSeenWorkspace(workspace);
    setRequests(knownPulls.get(workspace)?.rows ?? NO_PULLS);
    setShowClosed(false);
    setOpen(false);
    setNaming(false);
    setDraft("");
  }
  const trees = worktreeListsFor(workspace);
  const { current, rows } = worktreeChoices(workspace, trees);
  const pulls = pullRequestChoices(requests, trees, workspace);
  // A checked-out pull request is one row. The `pr/5` branch would say the same thing again.
  const pullPaths = new Set(pulls.filter((row) => row.path).map((row) => projectKey(row.path)));
  const branchRows = rows.filter((row) => row.main || row.current || !pullPaths.has(projectKey(row.path)));
  const currentPull = pullsEnabled ? (pulls.find((row) => row.current) ?? null) : null;
  const closedPulls = pulls.filter((row) => !row.open);
  // The checkout you are on stays visible even after GitHub closes the request.
  const shownPulls = showClosed ? pulls : pulls.filter((row) => row.open || row.current);
  void tick;
  useEffect(() => {
    if (!workspace || !pullsEnabled) return;
    const known = knownPulls.get(workspace);
    if (known && Date.now() - known.at < PULLS_FRESH_MS) return;
    let cancelled = false;
    let fresh = false;
    if (!known) {
      void api.gitPullRequestsCached(workspace).then(
        (cached) => {
          if (!cancelled && !fresh && cached.length) setRequests(cached);
        },
        () => undefined,
      );
    }
    void api.gitPullRequests(workspace).then(
      (next) => {
        knownPulls.set(workspace, { at: Date.now(), rows: next });
        if (cancelled) return;
        fresh = true;
        setRequests(keepSameAs(next));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [workspace, pullsEnabled]);
  useEffect(() => {
    if (!naming) return;
    field.current?.focus();
  }, [naming]);
  if (!current) return null;
  const label = currentPull
    ? currentPull.title
      ? `#${currentPull.number} ${currentPull.title}`
      : `#${currentPull.number}`
    : current.main
      ? `${current.branch} · main`
      : current.branch;
  const generated = suggested.trim();
  function close() {
    setOpen(false);
    setNaming(false);
    setDraft("");
  }
  function create() {
    if (!onCreate) return;
    // A blank field uses the name already generated for this chat.
    const name = draft.trim() || generated;
    close();
    onCreate(name);
  }
  const mark = (
    <Symbol
      name={currentPull ? "arrow.triangle.pull" : "arrow.triangle.branch"}
      className={`size-3 shrink-0 ${current.main && !currentPull ? "text-muted" : "text-accent"}`}
    />
  );
  if (locked) {
    return (
      <div className="flex min-w-0 items-center">
        <span title={current.path} className="flex h-6 max-w-full items-center gap-1.5 px-2 text-[11px] text-muted">
          {mark}
          <span className="min-w-0 truncate">{label}</span>
        </span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-center">
      <button
        ref={button}
        type="button"
        aria-label="Worktree"
        aria-expanded={open}
        title={current.path}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        className={`flex h-6 max-w-full items-center gap-1.5 rounded-full px-2 text-[11px] transition-colors duration-150 hover:bg-wash motion-reduce:transition-none ${
          open ? "bg-wash text-ink" : "text-muted hover:text-ink"
        }`}
      >
        {checkingOut ? (
          <span className="size-3 shrink-0 animate-spin rounded-full border border-current/40 border-t-transparent" aria-label="Checking out" />
        ) : (
          mark
        )}
        <span className="min-w-0 truncate">{checkingOut ? "Checking out…" : label}</span>
        <Symbol name="chevron.down" className="size-2.5 shrink-0 opacity-70" />
      </button>
      <PopMenu
        open={open}
        anchor={button}
        label="Worktrees"
        align="start"
        width={280}
        placement="below"
        onClose={close}
      >
        <div className="max-h-72 overflow-auto">
          {branchRows.map((row) => (
            <PopChoice
              key={row.path}
              label={row.branch}
              meta={row.main ? "main" : row.name}
              icon="arrow.triangle.branch"
              title={row.path}
              selected={row.current}
              onPick={() => {
                close();
                if (!row.current) onOpen(row.path);
              }}
            />
          ))}
          {pullsEnabled && (shownPulls.length || closedPulls.length) ? (
            <>
              <MenuLabel>Pull requests</MenuLabel>
              {shownPulls.map((row) => (
                <PullRequestChoice
                  key={row.number}
                  row={row}
                  loading={checkingOut === row.number}
                  blocked={checkingOut > 0 && checkingOut !== row.number}
                  onPick={() => {
                    if (checkingOut) return;
                    if (row.path) {
                      close();
                      const currentPath = current?.path ?? "";
                      if (currentPath && projectKey(row.path) !== projectKey(currentPath)) onOpen(row.path);
                      return;
                    }
                    // Keep the menu open so the spinner stays on the row being fetched.
                    onOpenPullRequest?.(row.number);
                  }}
                />
              ))}
              {closedPulls.length ? (
                <MenuItem onClick={() => setShowClosed((value) => !value)}>
                  <Symbol name={showClosed ? "chevron.up" : "chevron.right"} className="size-3 shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 truncate">
                    {showClosed ? "Hide closed" : `Closed · ${closedPulls.length}`}
                  </span>
                </MenuItem>
              ) : null}
            </>
          ) : null}
        </div>
        {onCreate ? (
          <>
            <MenuSeparator />
            {naming ? (
              <input
                ref={field}
                value={draft}
                aria-label="New worktree name"
                placeholder={generated || "Press enter to create"}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    create();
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
              <MenuItem onClick={() => setNaming(true)}>
                <Symbol name="plus" className="size-3.5 shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate">
                  {generated ? `New worktree · ${generated}` : "New worktree"}
                </span>
              </MenuItem>
            )}
          </>
        ) : null}
      </PopMenu>
    </div>
  );
}

function PullRequestChoice({
  row,
  loading = false,
  blocked = false,
  onPick,
}: {
  row: PullRequestChoice;
  loading?: boolean;
  blocked?: boolean;
  onPick: () => void;
}) {
  const title = row.title || row.branch;
  return (
    <PopChoice
      label={loading ? "Checking out…" : title}
      meta={loading ? undefined : `#${row.number}`}
      icon="arrow.triangle.pull"
      title={loading ? "Fetching this pull request" : row.url || title}
      selected={row.current}
      quiet={!row.open}
      busy={loading}
      disabled={blocked}
      onPick={onPick}
    />
  );
}
