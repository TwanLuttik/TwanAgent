import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DocumentSkeleton } from "../components/Skeleton";
import { FileIcon } from "../components/FileIcon";
import { GithubComment } from "../components/GithubComment";
import { Symbol } from "../components/Symbol";
import { buildDiffRows, type DiffToken, type DiffViewRow } from "../lib/diff-view";
import { checkHeadline, collapseChecks } from "../lib/github-comment";
import { pullRequestFiles, type PullRequestFile } from "../lib/pull-request-files";
import type { GitPullRequestPage } from "../lib/tauri";
import * as api from "../lib/tauri";

const STATE_LABEL: Record<string, string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

const REVIEW_LABEL: Record<string, string> = {
  approved: "Approved",
  changes: "Changes requested",
  review: "Review required",
};

export function PullRequestView({
  owner,
  repo,
  number,
  onClose,
  onTitle,
}: {
  owner: string;
  repo: string;
  number: number;
  /** Leave this tab selected and show the chat again. */
  onClose?: () => void;
  onTitle?: (title: string) => void;
}) {
  const [page, setPage] = useState<GitPullRequestPage | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!onClose) return;
    const close = onClose;
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let gone = false;
    setPage(null);
    setError("");
    void api
      .gitPullRequestPage(owner, repo, number)
      .then((next) => {
        if (!gone) setPage(next);
      })
      .catch((err: unknown) => {
        if (!gone) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      gone = true;
    };
  }, [owner, repo, number, attempt]);

  useEffect(() => {
    const title = page?.title.trim();
    if (title) onTitle?.(title);
  }, [page?.title, onTitle]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {error ? (
        <div className="px-6 py-5">
          <p className="text-[13px] text-err">{error}</p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="inline-flex items-center rounded-md border border-line px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-wash"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => void api.openUrl(`https://github.com/${owner}/${repo}/pull/${number}`)}
              className="inline-flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-wash"
            >
              <Symbol name="arrow.up.forward" className="size-3.5" />
              Open on GitHub
            </button>
          </div>
        </div>
      ) : null}
      {!error && !page ? <DocumentSkeleton label="Loading pull request" /> : null}
      {page ? <PullRequestBody page={page} /> : null}
    </div>
  );
}

type Pane = "conversation" | "commits" | "checks" | "files";

function PullRequestBody({ page }: { page: GitPullRequestPage }) {
  const [pane, setPane] = useState<Pane>("conversation");
  const state = STATE_LABEL[page.state] ?? page.state;
  const review = REVIEW_LABEL[page.review] ?? "";
  const checks = collapseChecks(page.checks);
  const headline = checkHeadline(checks);
  const changed = page.changed || page.files.length;
  const commits = page.commits.length;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-line px-6 pt-5">
        <div className="flex flex-wrap items-center gap-2">
          <StatePill state={page.state} label={state} />
          <span className="text-[13px] text-muted">
            {page.author || "Someone"} wants to merge {commits === 1 ? "1 commit" : `${commits} commits`} into{" "}
            {page.base || "the base branch"}
            {page.head ? ` from ${page.head}` : ""}
          </span>
        </div>
        <div className="mt-2 flex items-start justify-between gap-4">
          <h1 className="min-w-0 text-[22px] font-semibold tracking-tight text-ink">
            {page.title} <span className="font-normal text-muted">#{page.number}</span>
          </h1>
          {page.url ? (
            <button
              type="button"
              onClick={() => void api.openUrl(page.url)}
              className="mt-1 inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-wash"
            >
              <Symbol name="arrow.up.forward" className="size-3.5" />
              Open on GitHub
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
          <span className="max-w-full truncate rounded-md bg-wash px-1.5 py-0.5 font-mono text-[11px] text-ink">
            {page.head || "head"}
          </span>
          <span aria-hidden>→</span>
          <span className="max-w-full truncate rounded-md bg-wash px-1.5 py-0.5 font-mono text-[11px] text-ink">
            {page.base || "base"}
          </span>
          <span className="text-line">·</span>
          <span className="text-ok">+{page.additions}</span>
          <span className="text-err">−{page.deletions}</span>
          {review ? (
            <>
              <span className="text-line">·</span>
              <span>{review}</span>
            </>
          ) : null}
        </div>
        <nav className="mt-4 flex gap-1" aria-label="Pull request">
          <PaneTab selected={pane === "conversation"} onClick={() => setPane("conversation")}>
            Conversation
            <PaneCount>{page.conversation.length + (page.body ? 1 : 0)}</PaneCount>
          </PaneTab>
          <PaneTab selected={pane === "commits"} onClick={() => setPane("commits")}>
            Commits
            <PaneCount>{commits}</PaneCount>
          </PaneTab>
          <PaneTab selected={pane === "checks"} onClick={() => setPane("checks")}>
            Checks
            <PaneCount>{checks.length}</PaneCount>
          </PaneTab>
          <PaneTab selected={pane === "files"} onClick={() => setPane("files")}>
            Files changed
            <PaneCount>{changed}</PaneCount>
          </PaneTab>
        </nav>
      </header>

      <div className="@container min-h-0 flex-1 overflow-y-auto">
        {pane === "conversation" ? (
          <div className="grid items-start gap-6 px-6 py-5 @min-[920px]:grid-cols-[minmax(0,1fr)_300px]">
            <div className="flex min-w-0 flex-col gap-3">
              {page.body ? (
                <Note author={page.author || "Someone"} action="opened this pull request">
                  <GithubComment text={page.body} page={page.url} />
                </Note>
              ) : null}
              {page.conversation.length === 0 && !page.body ? <Empty>No comments yet.</Empty> : null}
              {page.conversation.map((note, index) => (
                <Note
                  key={`${note.at}-${index}`}
                  author={note.author || "Someone"}
                  action={note.kind === "review" ? "reviewed" : "commented"}
                  at={note.at}
                >
                  <GithubComment text={note.body} page={page.url} />
                </Note>
              ))}
            </div>
            <aside className="flex min-w-0 flex-col gap-3 @min-[920px]:sticky @min-[920px]:top-5">
              <SideCard title="Review" meta={review || "No reviews"} />
              <SideCard title="Checks" meta={checks.length ? headline.label : "None"} metaTone={headline.tone}>
                {checks.length === 0 ? (
                  <Empty>No checks.</Empty>
                ) : (
                  <CheckList checks={checks.slice(0, 8)} pageUrl={page.url} />
                )}
                {checks.length > 8 ? (
                  <button type="button" onClick={() => setPane("checks")} className="mt-2 text-[12px] text-muted hover:text-ink">
                    View all checks
                  </button>
                ) : null}
              </SideCard>
              <button
                type="button"
                onClick={() => setPane("files")}
                className="rounded-md border border-line px-3 py-2 text-left hover:bg-wash"
              >
                <span className="block text-[12px] font-semibold text-ink">
                  {changed} {changed === 1 ? "file" : "files"} changed
                </span>
                <span className="mt-0.5 block text-[12px]">
                  <span className="text-ok">+{page.additions}</span>{" "}
                  <span className="text-err">−{page.deletions}</span>
                </span>
              </button>
            </aside>
          </div>
        ) : null}

        {pane === "commits" ? (
          <div className="px-6 py-5">
            {page.commits.length === 0 ? (
              <Empty>No commits.</Empty>
            ) : (
              <ol className="overflow-hidden rounded-md border border-line">
                {page.commits.map((commit) => (
                  <li
                    key={commit.hash}
                    className="flex items-baseline gap-3 border-b border-line px-3 py-2 last:border-b-0"
                  >
                    <span className="w-14 shrink-0 font-mono text-[11px] text-muted">{commit.short}</span>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{commit.subject || "Commit"}</span>
                    <span className="shrink-0 text-[12px] text-muted">{commit.author}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        ) : null}

        {pane === "checks" ? (
          <div className="px-6 py-5">
            {checks.length === 0 ? (
              <Empty>No checks.</Empty>
            ) : (
              <>
                <p className={`mb-2 text-[13px] font-medium ${toneClass(headline.tone)}`}>{headline.label}</p>
                <CheckList checks={checks} pageUrl={page.url} boxed />
              </>
            )}
          </div>
        ) : null}

        {pane === "files" ? (
          <div className="px-6 py-5">
            <FileChanges files={page.files} diff={page.diff} clipped={page.diff_clipped} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PaneTab({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] ${
        selected ? "border-accent font-medium text-ink" : "border-transparent text-muted hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

function PaneCount({ children }: { children: ReactNode }) {
  return <span className="rounded-full bg-wash px-1.5 text-[11px] font-medium tabular-nums text-muted">{children}</span>;
}

function Note({
  author,
  action,
  at,
  children,
}: {
  author: string;
  action: string;
  at?: string;
  children: ReactNode;
}) {
  return (
    <article className="overflow-hidden rounded-md border border-line">
      <div className="flex items-baseline gap-2 border-b border-line bg-panel/50 px-3 py-2 text-[12px]">
        <span className="font-medium text-ink">{author}</span>
        <span className="text-muted">{action}</span>
        {at ? <span className="ml-auto text-muted">{when(at)}</span> : null}
      </div>
      <div className="px-4 py-3">{children}</div>
    </article>
  );
}

function SideCard({
  title,
  meta,
  metaTone = "muted",
  children,
}: {
  title: string;
  meta?: string;
  metaTone?: "ok" | "err" | "warn" | "muted";
  children?: ReactNode;
}) {
  return (
    <section className="rounded-md border border-line px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[12px] font-semibold text-ink">{title}</h2>
        {meta ? <span className={`text-[12px] ${toneClass(metaTone)}`}>{meta}</span> : null}
      </div>
      {children ? <div className="mt-2">{children}</div> : null}
    </section>
  );
}

function CheckList({
  checks,
  pageUrl,
  boxed = false,
}: {
  checks: { name: string; state: string; url: string }[];
  pageUrl: string;
  boxed?: boolean;
}) {
  return (
    <ul className={boxed ? "overflow-hidden rounded-md border border-line" : "flex flex-col"}>
      {checks.map((check) => {
        const href = checkHref(check.url, pageUrl);
        const row = boxed ? "px-3 py-1.5" : "rounded-md px-1 py-0.5";
        return (
          <li key={check.name} className={boxed ? "border-b border-line last:border-b-0" : ""}>
            {href ? (
              <button
                type="button"
                onClick={() => void api.openUrl(href)}
                className={`group flex w-full items-center gap-2 text-left text-[13px] text-ink hover:bg-wash ${row}`}
              >
                <CheckMark state={check.state} />
                <span className="min-w-0 flex-1 truncate">{check.name}</span>
                <Symbol
                  name="arrow.up.forward"
                  className={`size-3 text-muted ${boxed ? "" : "opacity-0 group-hover:opacity-100"}`}
                />
              </button>
            ) : (
              <div className={`flex items-center gap-2 text-[13px] text-ink ${row}`}>
                <CheckMark state={check.state} />
                <span className="min-w-0 truncate">{check.name}</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The check's own page, or the pull request's checks tab when GitHub gave no link. */
function checkHref(url: string, pageUrl: string): string {
  const own = url.trim();
  if (own.startsWith("https://") || own.startsWith("http://")) return own;
  const page = pageUrl.trim().replace(/\/+$/, "");
  if (!page.startsWith("https://") && !page.startsWith("http://")) return "";
  return page.endsWith("/checks") ? page : `${page}/checks`;
}

function toneClass(tone: "ok" | "err" | "warn" | "muted"): string {
  if (tone === "ok") return "text-ok";
  if (tone === "err") return "text-err";
  if (tone === "warn") return "text-warn";
  return "text-muted";
}

function FileChanges({
  files,
  diff,
  clipped,
}: {
  files: GitPullRequestPage["files"];
  diff: string;
  clipped: boolean;
}) {
  const rows = useMemo(() => pullRequestFiles(files, diff), [files, diff]);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  return (
    <>
      {rows.length === 0 ? (
        <Empty>No file changes.</Empty>
      ) : (
        <ul className="overflow-hidden rounded-md border border-line">
          {rows.map((file, index) => {
            const key = `${file.path}\0${index}`;
            const expanded = open.has(key);
            return (
              <li key={key} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => {
                    setOpen((current) => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    });
                  }}
                  className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-wash ${expanded ? "bg-wash" : ""}`}
                >
                  <Symbol
                    name={expanded ? "chevron.down" : "chevron.right"}
                    className="size-3 text-muted"
                  />
                  <FileIcon name={file.path} className="size-3.5 shrink-0" />
                  <FilePath path={file.path} />
                  <span className="w-12 shrink-0 text-right text-[11px] text-ok tabular-nums">+{file.additions}</span>
                  <span className="w-12 shrink-0 text-right text-[11px] text-err tabular-nums">−{file.deletions}</span>
                </button>
                {expanded ? <DiffCode file={file} /> : null}
              </li>
            );
          })}
        </ul>
      )}
      {clipped ? <p className="mt-2 text-[12px] text-muted">The rest of the diff is not shown.</p> : null}
    </>
  );
}

function FilePath({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  return (
    <span title={path} className="flex min-w-0 flex-1 font-mono text-[12px]">
      {dir ? <span className="min-w-0 shrink-[100] truncate text-muted">{dir}</span> : null}
      <span className="min-w-0 shrink truncate text-ink">{name}</span>
    </span>
  );
}

function DiffCode({ file }: { file: PullRequestFile }) {
  const rows = useMemo(() => buildDiffRows(file.lines), [file.lines]);
  if (rows.length === 0) {
    return <p className="border-t border-line px-3 py-2 text-[12px] text-muted">No code preview for this file.</p>;
  }
  return (
    <div className="@container max-h-[480px] overflow-auto border-t border-line bg-canvas font-mono text-[12px] leading-5">
      <div className="w-max min-w-full">
        {rows.map((row, index) =>
          row.kind === "hunk" ? <HunkBar key={index} row={row} /> : <CodeRow key={index} row={row} />,
        )}
      </div>
    </div>
  );
}

function HunkBar({ row }: { row: Extract<DiffViewRow, { kind: "hunk" }> }) {
  return (
    <div className="sticky top-0 z-20 border-y border-line bg-panel first:border-t-0">
      <div className="sticky left-0 flex w-[100cqw] max-w-full items-baseline gap-3 px-3 py-1">
        <span className="min-w-0 truncate text-[11px] text-ink/75">{row.title}</span>
        {row.range ? (
          <span className="ml-auto shrink-0 font-mono text-[10px] text-muted tabular-nums">{row.range}</span>
        ) : null}
      </div>
    </div>
  );
}

function CodeRow({ row }: { row: Exclude<DiffViewRow, { kind: "hunk" }> }) {
  const added = row.kind === "add";
  const removed = row.kind === "del";
  const gutter = added ? "bg-[color-mix(in_srgb,var(--color-ok)_14%,var(--color-canvas))]" : removed ? "bg-[color-mix(in_srgb,var(--color-err)_13%,var(--color-canvas))]" : "bg-canvas";
  const fill = added ? "bg-ok/14" : removed ? "bg-err/13" : "";
  const rail = added ? "shadow-[inset_2px_0_0_var(--color-ok)]" : removed ? "shadow-[inset_2px_0_0_var(--color-err)]" : "";
  const mark = added ? "+" : removed ? "−" : "";
  const markTone = added ? "text-ok" : "text-err";
  return (
    <div className={`flex w-full ${fill}`}>
      <div className={`sticky left-0 z-10 flex shrink-0 border-r border-line ${gutter}`}>
        <span className="w-9 pr-1.5 text-right text-[11px] text-muted/55 tabular-nums">{row.oldNo ?? ""}</span>
        <span className="w-9 pr-1.5 text-right text-[11px] text-muted/55 tabular-nums">{row.newNo ?? ""}</span>
        <span className={`w-4 text-center text-[12px] ${mark ? markTone : ""}`}>{mark}</span>
      </div>
      <div className={`min-w-0 flex-1 px-3 whitespace-pre ${rail} ${added || removed ? "text-ink" : "text-ink/75"}`}>
        <CodeText kind={row.kind} parts={row.parts} />
      </div>
    </div>
  );
}

function CodeText({ kind, parts }: { kind: "add" | "del" | "context"; parts: DiffToken[] }) {
  const text = parts.map((part) => part.text).join("");
  if (!text) return <span> </span>;
  const mark = kind === "add" ? "bg-ok/40" : kind === "del" ? "bg-err/35" : "";
  return parts.map((part, index) =>
    part.changed ? (
      <span key={index} className={`rounded-[2px] ${mark}`}>
        {part.text}
      </span>
    ) : (
      <span key={index}>{part.text}</span>
    ),
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-[13px] text-muted">{children}</p>;
}

function StatePill({ state, label }: { state: string; label: string }) {
  const tone =
    state === "merged"
      ? "bg-accent/15 text-accent"
      : state === "closed"
        ? "bg-err/15 text-err"
        : state === "open"
          ? "bg-ok/15 text-ok"
          : "bg-wash text-muted";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}>
      <span className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}

function CheckMark({ state }: { state: string }) {
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {state === "fail" ? (
        <Symbol name="xmark" className="size-3.5 text-err" />
      ) : state === "pending" ? (
        <span className="size-1.5 rounded-full bg-warn" />
      ) : (
        <Symbol name="checkmark" className="size-3.5 text-ok" />
      )}
    </span>
  );
}

function when(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
