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
import { Symbol } from "../Symbol";
import { filterPicker, PickerMenu, type PickerItem, type PickerSection } from "./PickerMenu";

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
    field.current?.focus({ preventScroll: true });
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
  function stopNaming() {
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

  function pullItem(row: PullRequestChoice): PickerItem {
    const title = row.title || row.branch;
    const loading = checkingOut === row.number;
    return {
      key: `pr:${row.number}`,
      label: loading ? "Checking out…" : title,
      keywords: `#${row.number} ${row.branch}${row.open ? "" : " closed"}`,
      icon: "arrow.triangle.pull",
      iconClass: row.current ? undefined : row.open ? "text-ok" : "text-muted",
      title: loading ? "Fetching this pull request" : row.url || title,
      meta: loading ? undefined : `#${row.number}`,
      current: row.current,
      quiet: !row.open,
      busy: loading,
      disabled: checkingOut > 0 && !loading,
      onPick: () => {
        if (checkingOut) return;
        if (row.path) {
          close();
          const currentPath = current?.path ?? "";
          if (currentPath && projectKey(row.path) !== projectKey(currentPath)) onOpen(row.path);
          return;
        }
        // Keep the menu open so the spinner stays on the row being fetched.
        onOpenPullRequest?.(row.number);
      },
    };
  }

  function sections(query: string): PickerSection[] {
    const out: PickerSection[] = [
      {
        key: "trees",
        label: "Worktrees",
        count: branchRows.length,
        items: branchRows.map((row) => {
          const note = row.main ? "main" : row.name;
          return {
            key: `tree:${row.path}`,
            label: row.branch,
            keywords: `${note} ${row.name}`,
            note: note !== row.branch ? note : undefined,
            icon: "arrow.triangle.branch",
            title: row.path,
            current: row.current,
            onPick: () => {
              close();
              if (!row.current) onOpen(row.path);
            },
          };
        }),
      },
    ];
    if (pullsEnabled && pulls.length) {
      // Search reaches closed requests too.
      const items = (query ? pulls : shownPulls).map(pullItem);
      if (!query && closedPulls.length) {
        items.push({
          key: "closed",
          label: showClosed ? "Hide closed" : "Show closed",
          icon: showClosed ? "chevron.up" : "chevron.right",
          meta: showClosed ? undefined : closedPulls.length,
          quiet: true,
          action: true,
          onPick: () => setShowClosed((value) => !value),
        });
      }
      out.push({ key: "pulls", label: "Pull requests", count: pulls.length - closedPulls.length || undefined, items });
    }
    return filterPicker(out, query).map((section) => (query ? { ...section, count: section.items.length } : section));
  }

  function newWorktree(query: string): PickerItem {
    const typed = query && !sections(query).length ? query.replace(/\s+/g, "-") : "";
    return {
      key: "new",
      label: typed ? `Create “${typed}”` : "New worktree",
      note: typed ? undefined : generated || undefined,
      icon: "plus",
      iconClass: "text-accent",
      meta: "↑↓ move · ↵ select",
      action: true,
      onPick: () => {
        setDraft(typed);
        setNaming(true);
      },
    };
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
        onMouseDown={(event) => event.preventDefault()}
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
      {open ? (
        <PickerMenu
          anchor={button}
          label="Worktrees"
          placeholder={pullsEnabled && pulls.length ? "Search worktrees and pull requests" : "Search worktrees"}
          empty={(query) => `Nothing matches “${query}”`}
          width={340}
          sections={sections}
          action={onCreate ? newWorktree : undefined}
          footer={
            naming
              ? {
                  onBack: stopNaming,
                  node: (
                    <div className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[7px] bg-wash pr-1 pl-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_50%,transparent)]">
                      <Symbol name="arrow.triangle.branch" className="size-3.5 shrink-0 text-accent" />
                      <input
                        ref={field}
                        value={draft}
                        aria-label="New worktree name"
                        placeholder={generated || "Branch name"}
                        spellCheck={false}
                        autoComplete="off"
                        autoCorrect="off"
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            event.stopPropagation();
                            create();
                          }
                        }}
                        className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-muted"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={create}
                        className="h-5 shrink-0 cursor-pointer rounded-[5px] bg-accent px-1.5 text-[11px] font-medium text-on-accent hover:bg-accent-hover"
                      >
                        Create ↵
                      </button>
                    </div>
                  ),
                }
              : null
          }
          onClose={close}
        />
      ) : null}
    </div>
  );
}
