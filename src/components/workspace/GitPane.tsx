import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOpenPullRequest } from "../../hooks/useOpenPullRequest";
import { gitChangeTotals, gitChangesTree } from "../../lib/core";
import { ALL_DIFF_PATH } from "../../lib/editor";
import { compactGitTree, hasUnstagedWork, primarySync, stageState, type SyncAction } from "../../lib/git-pane";
import { gitSectionAfterLoad, type GitSection } from "../../lib/git-sections";
import { pullRequestIsOpen } from "../../lib/pull-request-offer";
import { loadGitChangesView, saveGitChangesView, type GitChangesView } from "../../lib/prefs";
import * as api from "../../lib/tauri";
import type { GitBranchPullRequest, GitBranches, GitChange, GitCommit, GitIdentity, GitRepoSummary, GitWorktree } from "../../lib/tauri";
import { useMainSlice } from "../../views/main/context";
import { MenuItem, MenuSeparator } from "../ContextMenu";
import { Symbol } from "../Symbol";
import { PopMenu } from "../composer/PopMenu";
import { controlTransition, focusRing } from "../ui/styles";
import { ActionsRow } from "./ActionsRow";
import { BranchSwitch } from "./BranchSwitch";
import { ChangeFileRow, ChangeTree, useSteadyActions } from "./GitChanges";
import { CommitList, GitSectionTabs, PullRequestView } from "./GitSections";
import { OpenPullRequest } from "./OpenPullRequest";
import { gitFieldClass, GitButton, GitEmpty, GitIconButton, GitLineStats, GitSpinner, StageCheck } from "./gitBits";

const SYNC_ICON: Record<SyncAction, string> = {
  fetch: "arrow.2.circlepath",
  pull: "git.pull",
  push: "git.push",
  publish: "git.push",
};

const SYNC_DOING: Record<SyncAction, string> = {
  fetch: "Fetching…",
  pull: "Pulling…",
  push: "Pushing…",
  publish: "Publishing…",
};

const COMMIT_KEYS = typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘↩" : "Ctrl+Enter";

function commitCount(ahead: number): string {
  return ahead === 1 ? "1 commit" : `${ahead} commits`;
}

export function GitPane({
  branches,
  summary,
  identity,
  history,
  branchError,
  switching,
  busy,
  onSwitch,
  onCreate,
  onStage,
  onUnstage,
  onDiscard,
  onCommit,
  onIdentity,
  onSync,
  onRefresh,
  onStash,
  onShow,
  workspacePath,
  worktrees,
  onOpenWorkspace,
  onCreateWorktree,
  onRemoveWorktree,
  changes,
  selected,
  onOpen,
  onOpenAll,
  grouped = false,
}: {
  branches: GitBranches;
  summary: GitRepoSummary | null;
  identity: GitIdentity | null;
  history: GitCommit[];
  branchError: string | null;
  switching: boolean;
  busy: boolean;
  onSwitch: (name: string) => void;
  onCreate: (name: string) => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  onDiscard: (paths: string[]) => void;
  /** Resolving false means the commit failed, so the message comes back. */
  onCommit: (message: string) => void | Promise<boolean>;
  onIdentity: (name: string, email: string) => void;
  onSync: (action: SyncAction) => void;
  onRefresh: () => void;
  onStash: (action: "push" | "pop" | "list") => void;
  onShow: (hash: string) => Promise<string>;
  workspacePath: string;
  worktrees: GitWorktree[];
  onOpenWorkspace?: (path: string) => void;
  onCreateWorktree: (branch: string) => void;
  onRemoveWorktree: (path: string) => void;
  changes: GitChange[];
  selected: string | null;
  onOpen: (row: GitChange, mode?: "preview" | "pin") => void;
  onOpenAll: () => void;
  grouped?: boolean;
}) {
  const [view, setView] = useState<GitChangesView>(loadGitChangesView);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [message, setMessage] = useState("");
  const messageField = useRef<HTMLTextAreaElement>(null);
  const [newBranch, setNewBranch] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [changesMenu, setChangesMenu] = useState(false);
  const changesRef = useRef<HTMLDivElement>(null);
  const [commitHash, setCommitHash] = useState<string | null>(null);
  const [commitText, setCommitText] = useState<string | null>(null);
  const shownHash = useRef<string | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [section, setSection] = useState<GitSection>("changes");
  const [request, setRequest] = useState<GitBranchPullRequest | null>(null);
  const [actionsRefresh, setActionsRefresh] = useState(0);
  const [doing, setDoing] = useState<SyncAction | "commit" | null>(null);
  const tree = view === "tree" ? compactGitTree(gitChangesTree(changes)) : [];
  const totals = gitChangeTotals(changes);
  const staged = changes.filter((row) => row.staged);
  const unstaged = changes.filter(hasUnstagedWork);
  const repo = branches.repo !== false && (summary?.repo !== false);
  const branch = summary?.detached ? "" : branches.current ?? "";
  const showing = gitSectionAfterLoad(section, Boolean(request));
  const requestFor = useRef("");

  useEffect(() => {
    if (!identity) return;
    setName(identity.name);
    setEmail(identity.email);
  }, [identity]);

  useEffect(() => {
    if (!busy) setDoing(null);
  }, [busy]);

  useEffect(() => {
    const key = `${workspacePath}\n${branch}`;
    if (requestFor.current !== key) {
      requestFor.current = key;
      setRequest(null);
    }
    if (!workspacePath || !repo || grouped || busy) {
      if (!workspacePath || !repo || grouped) setRequest(null);
      return;
    }
    let cancel = false;
    void api.gitBranchPullRequest(workspacePath).then(
      (row) => {
        if (!cancel) setRequest(row && row.number > 0 ? row : null);
      },
      () => {
        if (!cancel) setRequest(null);
      },
    );
    return () => {
      cancel = true;
    };
  }, [workspacePath, branch, repo, grouped, busy]);

  useEffect(() => {
    if (section === "request" && !request) setSection("changes");
  }, [section, request]);

  function openCommit(hash: string) {
    if (commitHash === hash) {
      shownHash.current = null;
      setCommitHash(null);
      setCommitText(null);
      return;
    }
    shownHash.current = hash;
    setCommitHash(hash);
    setCommitText(null);
    const land = (text: string) => {
      if (shownHash.current === hash) setCommitText(text);
    };
    void onShow(hash).then(land, (e) => land(String(e)));
  }

  const { openBrowserLink } = useMainSlice([], ["openBrowserLink"]);
  const pull = useOpenPullRequest({
    workspace: workspacePath,
    branch,
    upstream: Boolean(summary?.upstream),
    onRefresh,
    onOpen: (url) => openBrowserLink(url),
  });
  const shipping = pull.offer.phase === "loading" || pull.offer.phase === "sending";
  const drafting = pull.offer.phase === "edit" || pull.offer.phase === "failed" || pull.offer.phase === "sending";
  const locked = busy || shipping;
  const openRequest = request && pullRequestIsOpen(request.state) ? request : null;
  const sync = primarySync(summary);
  const syncing = busy && doing && doing !== "commit" ? doing : null;
  const conflicts = changes.some((row) => row.status === "conflict");
  const canCommit = !locked && Boolean(message.trim()) && staged.length > 0;
  const offerStageAll = staged.length === 0 && !conflicts;
  const composing = showing === "changes" && changes.length > 0 && !drafting;

  // The message grows with its text, up to the field's max height.
  useLayoutEffect(() => {
    const field = messageField.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [message, composing]);

  function setChangesView(next: GitChangesView) {
    setView(next);
    saveGitChangesView(next);
  }

  function runSync(action: SyncAction) {
    setMoreOpen(false);
    setDoing(action);
    onSync(action);
    if (action === "push" || action === "publish") setActionsRefresh((n) => n + 1);
  }

  function openPullRequest() {
    setMoreOpen(false);
    if (openRequest?.url) {
      openBrowserLink(openRequest.url);
      return;
    }
    // Whatever was typed for the commit carries over to the request.
    void pull.open(message);
  }

  function pick(action: () => void) {
    return () => {
      setMoreOpen(false);
      setChangesMenu(false);
      action();
    };
  }

  function closeNew() {
    setShowNew(false);
    setNewBranch("");
  }

  const stageAll = () => onStage(unstaged.map((row) => row.path));
  const unstageAll = () => onUnstage(staged.map((row) => row.path));
  const actions = useSteadyActions({ busy, onOpen, onStage, onUnstage, onDiscard });
  const overall = stageState(changes);

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div className="max-h-[70%] shrink-0 overflow-y-auto px-2 pt-2">
        {grouped ? null : (
          <div className="flex items-center gap-0.5">
            <div className="min-w-0 flex-1">
              <BranchSwitch
                current={summary?.detached ? summary.commit : branches.current}
                names={branches.branches}
                switching={switching}
                onSwitch={onSwitch}
                upstream={summary?.upstream ?? null}
                workspace={workspacePath}
                worktrees={repo ? worktrees : []}
                busy={busy}
                onOpenWorktree={(path) => onOpenWorkspace?.(path)}
                onCreateWorktree={onCreateWorktree}
                onRemoveWorktree={onRemoveWorktree}
                onNewBranch={repo ? () => setShowNew(true) : undefined}
              />
            </div>
            {repo ? (
              <div className="flex shrink-0 items-center gap-0.5">
                {sync.action === "fetch" ? (
                  <GitIconButton label={syncing ? SYNC_DOING[syncing] : sync.title} icon={SYNC_ICON.fetch} busy={Boolean(syncing)} disabled={locked} onClick={() => runSync("fetch")} />
                ) : (
                  <button
                    type="button"
                    aria-label={syncing ? SYNC_DOING[syncing] : sync.title}
                    title={syncing ? SYNC_DOING[syncing] : sync.title}
                    disabled={locked}
                    onClick={() => runSync(sync.action)}
                    className={`flex h-7 cursor-pointer items-center gap-1 rounded-[8px] bg-accent/15 pr-2.5 pl-2 text-accent hover:bg-accent/25 disabled:cursor-default disabled:opacity-50 ${controlTransition} ${focusRing}`}
                  >
                    {syncing ? <GitSpinner /> : <Symbol name={SYNC_ICON[sync.action]} className="size-3.5" />}
                    <span className="text-[12px] font-medium tabular-nums">
                      {sync.count ? (
                        <>
                          <span className="@max-[240px]:hidden">{sync.label} </span>
                          {sync.count}
                        </>
                      ) : (
                        sync.label
                      )}
                    </span>
                  </button>
                )}
                <div ref={moreRef} className="flex">
                  <GitIconButton label="More git actions" icon="ellipsis" on={moreOpen} aria-haspopup="menu" aria-expanded={moreOpen} disabled={locked} onClick={() => setMoreOpen((open) => !open)} />
                  <PopMenu open={moreOpen} anchor={moreRef} label="Git actions" align="end" placement="below" width={196} onClose={() => setMoreOpen(false)}>
                    <Action icon={SYNC_ICON.fetch} onClick={() => runSync("fetch")}>Fetch</Action>
                    <Action icon={SYNC_ICON.pull} count={summary?.behind} onClick={() => runSync("pull")}>Pull</Action>
                    {summary?.upstream ? (
                      <Action icon={SYNC_ICON.push} count={summary.ahead} onClick={() => runSync("push")}>Push</Action>
                    ) : (
                      <Action icon={SYNC_ICON.publish} onClick={() => runSync("publish")}>Publish branch</Action>
                    )}
                    <MenuSeparator />
                    <Action icon="arrow.triangle.pull" onClick={openPullRequest}>
                      {openRequest ? "View pull request" : "New pull request"}
                    </Action>
                    <Action icon="plus" onClick={pick(() => setShowNew(true))}>New branch</Action>
                    <MenuSeparator />
                    <Action icon="archivebox" disabled={changes.length === 0} onClick={pick(() => onStash("push"))}>Stash changes</Action>
                    <Action icon="square.stack" onClick={pick(() => onStash("pop"))}>Pop stash</Action>
                  </PopMenu>
                </div>
              </div>
            ) : null}
          </div>
        )}
        {showNew ? (
          <form
            className="flex items-center gap-1 py-1.5"
            onSubmit={(ev) => {
              ev.preventDefault();
              const next = newBranch.trim();
              if (!next || busy) return;
              onCreate(next);
              closeNew();
            }}
          >
            <input
              value={newBranch}
              onChange={(ev) => setNewBranch(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key !== "Escape") return;
                ev.preventDefault();
                ev.stopPropagation();
                closeNew();
              }}
              autoFocus
              spellCheck={false}
              aria-label="New branch name"
              placeholder="feature/name"
              className={`${gitFieldClass} flex-1`}
            />
            <GitButton primary type="submit" disabled={busy || !newBranch.trim()}>Create</GitButton>
            <GitIconButton label="Cancel" icon="xmark" onClick={closeNew} />
          </form>
        ) : null}
        {repo && !grouped && workspacePath ? (
          <ActionsRow workspace={workspacePath} branch={branch} refreshToken={actionsRefresh} />
        ) : null}
        {branchError ? (
          <p role="alert" className="my-1 max-h-32 overflow-auto rounded-[8px] bg-err/10 px-2.5 py-2 text-[12px] leading-[1.4] break-words whitespace-pre-wrap text-err">
            {branchError}
          </p>
        ) : null}
        {repo && !grouped ? (
          <OpenPullRequest
            offer={pull.offer}
            onDismiss={pull.dismiss}
            onChange={pull.edit}
            onSubmit={() => void pull.send()}
            onOpen={(url) => {
              openBrowserLink(url);
              pull.dismiss();
            }}
          />
        ) : null}
        {repo && identity && !identity.configured ? (
          <form
            className="grid gap-1.5 py-2"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (name.trim() && email.trim()) onIdentity(name.trim(), email.trim());
            }}
          >
            <p className="px-2 pb-0.5 text-[12px] leading-[1.4] text-muted">Set a name and email for this repo before committing.</p>
            <input value={name} onChange={(ev) => setName(ev.target.value)} aria-label="Name" placeholder="Name" className={gitFieldClass} />
            <input value={email} onChange={(ev) => setEmail(ev.target.value)} aria-label="Email" placeholder="Email" className={gitFieldClass} />
            <GitButton primary className="justify-self-end" disabled={busy || !name.trim() || !email.trim()} type="submit">Save identity</GitButton>
          </form>
        ) : null}
      </div>
      {repo ? (
        <GitSectionTabs section={showing} request={request?.number ?? null} onSelect={setSection} changesCount={changes.length} />
      ) : null}
      {showing === "commits" ? (
        <CommitList commits={history} openHash={commitHash} detail={commitText} onOpen={openCommit} />
      ) : null}
      {showing === "request" && request ? (
        <PullRequestView
          request={request}
          openHash={commitHash}
          detail={commitText}
          onOpenCommit={openCommit}
          onOpenUrl={(url) => void api.openUrl(url)}
          onOpen={(url) => openBrowserLink(url)}
        />
      ) : null}
      {showing === "changes" && changes.length > 0 ? (
        <div className="mx-2 mb-0.5 flex h-8 shrink-0 items-center pl-1">
          <StageCheck
            state={overall}
            label="Stage all"
            title={overall === "all" ? "Unstage all" : "Stage all"}
            disabled={busy}
            onToggle={overall === "all" ? unstageAll : stageAll}
          />
          <button
            type="button"
            aria-label="View all changes"
            title="View all changes"
            onClick={onOpenAll}
            className={`flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden rounded-[6px] px-1.5 text-left ${controlTransition} ${focusRing} ${
              selected === ALL_DIFF_PATH ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
            }`}
          >
            <span className={`min-w-0 truncate text-[12px] font-medium ${totals.additions > 0 || totals.deletions > 0 ? "@max-[260px]:hidden" : ""}`}>
              All changes
            </span>
            <GitLineStats {...totals} compact />
          </button>
          <GitIconButton
            label={view === "tree" ? "View as list" : "View as tree"}
            icon={view === "tree" ? "list.bullet" : "list.tree"}
            onClick={() => setChangesView(view === "tree" ? "list" : "tree")}
          />
          <div ref={changesRef} className="flex">
            <GitIconButton label="Change actions" icon="ellipsis" on={changesMenu} aria-haspopup="menu" aria-expanded={changesMenu} disabled={locked} onClick={() => setChangesMenu((open) => !open)} />
            <PopMenu open={changesMenu} anchor={changesRef} label="Change actions" align="end" placement="below" width={196} onClose={() => setChangesMenu(false)}>
              <Action icon="plus" count={unstaged.length} disabled={unstaged.length === 0} onClick={pick(stageAll)}>Stage all</Action>
              <Action icon="minus" count={staged.length} disabled={staged.length === 0} onClick={pick(unstageAll)}>Unstage all</Action>
              <MenuSeparator />
              <Action
                icon="trash"
                danger
                onClick={pick(() => {
                  if (window.confirm("Discard all local changes? This cannot be undone.")) onDiscard(changes.map((row) => row.path));
                })}
              >
                Discard all changes
              </Action>
            </PopMenu>
          </div>
        </div>
      ) : null}
      {showing === "changes" ? (
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
          {changes.length === 0 ? (
            repo ? (
              <GitEmpty icon="checkmark" title="No changes">
                {sync.action === "push"
                  ? `${commitCount(sync.count)} ready to push.`
                  : sync.action === "pull"
                    ? `${commitCount(sync.count)} ready to pull.`
                    : "Your working tree is clean."}
              </GitEmpty>
            ) : (
              <GitEmpty icon="arrow.triangle.branch" title="No git repository">This folder isn't tracked by Git.</GitEmpty>
            )
          ) : view === "tree" ? (
            tree.map((node) => (
              <ChangeTree
                key={node.kind === "dir" ? node.path : node.change.path}
                node={node}
                depth={0}
                selected={selected}
                collapsed={collapsed}
                onToggle={(path) => setCollapsed((prev) => ({ ...prev, [path]: !prev[path] }))}
                actions={actions}
              />
            ))
          ) : (
            changes.map((row) => (
              <ChangeFileRow key={`${row.path}-${row.staged}`} row={row} selected={selected === row.path} actions={actions} />
            ))
          )}
        </div>
      ) : null}
      {composing ? (
        <form
          className={`m-2 mt-0 shrink-0 rounded-[12px] bg-wash has-[textarea:focus]:bg-wash-strong ${controlTransition}`}
          onSubmit={(ev) => {
            ev.preventDefault();
            const text = message.trim();
            if (!canCommit) return;
            setDoing("commit");
            void onCommit(text)?.then((done) => {
              if (!done) setMessage((now) => now || text);
            });
            setMessage("");
          }}
        >
          <textarea
            ref={messageField}
            value={message}
            onChange={(ev) => setMessage(ev.target.value)}
            aria-label="Commit message"
            placeholder={`Message (${COMMIT_KEYS} to commit)`}
            rows={2}
            onKeyDown={(ev) => {
              if (ev.key !== "Enter" || (!ev.metaKey && !ev.ctrlKey) || ev.nativeEvent.isComposing) return;
              ev.preventDefault();
              ev.currentTarget.form?.requestSubmit();
            }}
            className="block max-h-40 min-h-[3.25rem] w-full resize-none overflow-y-auto bg-transparent px-3 pt-2.5 pb-1 text-[13px] leading-5 text-ink outline-none placeholder:text-muted"
          />
          <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
            {repo && !grouped ? (
              <GitIconButton
                label={openRequest ? "View pull request" : "New pull request"}
                icon="arrow.triangle.pull"
                disabled={locked}
                onClick={openPullRequest}
              />
            ) : null}
            {offerStageAll ? (
              <button
                type="button"
                disabled={locked}
                title="Stage every file so they can be committed"
                onClick={() => {
                  stageAll();
                  messageField.current?.focus();
                }}
                className={`min-w-0 flex-1 h-7 cursor-pointer rounded-[8px] px-3 disabled:cursor-default disabled:text-muted ${controlTransition} ${focusRing} ${
                  message.trim() ? "bg-accent text-on-accent hover:bg-accent-hover" : "bg-wash-strong text-ink hover:bg-ink/15"
                }`}
              >
                <span className="block truncate text-[12px] font-medium">
                  {busy ? "Working…" : <>Stage all<span className="@max-[230px]:hidden"> to commit</span></>}
                </span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!canCommit}
                title={branch ? `Commit to ${branch} (${COMMIT_KEYS})` : `Commit (${COMMIT_KEYS})`}
                className={`h-7 min-w-0 flex-1 cursor-pointer rounded-[8px] bg-accent px-3 text-on-accent hover:bg-accent-hover disabled:cursor-default disabled:bg-wash disabled:text-muted ${controlTransition} ${focusRing}`}
              >
                <span className="block truncate text-[12px] font-medium">
                  {busy && doing === "commit"
                    ? "Committing…"
                    : shipping
                      ? "Working…"
                      : staged.length === 0
                        ? "Commit"
                        : <>Commit {staged.length}<span className="@max-[230px]:hidden"> {staged.length === 1 ? "file" : "files"}</span></>}
                </span>
              </button>
            )}
          </div>
        </form>
      ) : null}
    </div>
  );
}

function Action({
  icon,
  count,
  danger,
  disabled,
  onClick,
  children,
}: {
  icon: string;
  count?: number;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <MenuItem danger={danger} disabled={disabled} onClick={onClick}>
      <Symbol name={icon} className={`size-3.5 ${danger ? "" : "text-muted"}`} />
      <span className="min-w-0 flex-1 truncate text-[12px]">{children}</span>
      {count ? <span className="text-[11px] text-muted tabular-nums">{count}</span> : null}
    </MenuItem>
  );
}
