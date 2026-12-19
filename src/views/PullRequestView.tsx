import { useEffect, useState, type ReactNode } from "react";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { Symbol } from "../components/Symbol";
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
}: {
  owner: string;
  repo: string;
  number: number;
  onClose?: () => void;
}) {
  const [page, setPage] = useState<GitPullRequestPage | null>(null);
  const [error, setError] = useState("");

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
  }, [owner, repo, number]);

  const title = page?.title || `${owner}/${repo} #${number}`;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
        {onClose ? (
          <button
            type="button"
            aria-label="Back to chat"
            title="Back"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-[6px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="chevron.left" className="size-4" />
          </button>
        ) : null}
        <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{title}</div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {error ? <p className="text-[13px] text-err">{error}</p> : null}
        {!error && !page ? <p className="text-[13px] text-muted">Loading pull request…</p> : null}
        {page ? <PullRequestBody page={page} /> : null}
      </div>
    </div>
  );
}

function PullRequestBody({ page }: { page: GitPullRequestPage }) {
  const state = STATE_LABEL[page.state] ?? page.state;
  const review = REVIEW_LABEL[page.review] ?? "";
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatePill state={page.state} label={state} />
          <span className="text-[13px] text-muted">
            {page.author || "Someone"} wants to merge into {page.base || "the base branch"}
          </span>
        </div>
        <h1 className="text-[22px] font-semibold tracking-tight text-ink">
          {page.title} <span className="font-normal text-muted">#{page.number}</span>
        </h1>
        <p className="text-[13px] text-muted">
          {page.head || "head"} → {page.base || "base"}
          <span className="mx-2 text-line">·</span>
          <span className="text-ok">+{page.additions}</span> <span className="text-err">−{page.deletions}</span>
          <span className="mx-2 text-line">·</span>
          {page.changed} {page.changed === 1 ? "file" : "files"}
          {review ? (
            <>
              <span className="mx-2 text-line">·</span>
              {review}
            </>
          ) : null}
        </p>
      </header>

      <Section title="Description">
        {page.body ? <ChatMarkdown text={page.body} /> : <Empty>No description.</Empty>}
      </Section>

      <Section title="Checks">
        {page.checks.length === 0 ? (
          <Empty>No checks.</Empty>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {page.checks.map((check) => (
              <li key={check.name} className="flex items-center gap-2 text-[13px] text-ink">
                <CheckMark state={check.state} />
                <span className="min-w-0 truncate">{check.name}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Conversation">
        {page.conversation.length === 0 ? (
          <Empty>No comments yet.</Empty>
        ) : (
          <ol className="flex flex-col gap-4">
            {page.conversation.map((note, index) => (
              <li key={`${note.at}-${index}`} className="rounded-md border border-line px-3 py-2.5">
                <div className="mb-1 flex items-baseline gap-2 text-[12px] text-muted">
                  <span className="font-medium text-ink">{note.author || "Someone"}</span>
                  <span>{note.kind === "review" ? "reviewed" : "commented"}</span>
                  {note.at ? <span>{when(note.at)}</span> : null}
                </div>
                <ChatMarkdown text={note.body} />
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Commits">
        {page.commits.length === 0 ? (
          <Empty>No commits.</Empty>
        ) : (
          <ol className="flex flex-col">
            {page.commits.map((commit) => (
              <li key={commit.hash} className="flex items-baseline gap-3 border-b border-line py-2 last:border-b-0">
                <span className="w-16 shrink-0 font-mono text-[12px] text-muted">{commit.short}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{commit.subject || "Commit"}</span>
                <span className="shrink-0 text-[12px] text-muted">{commit.author}</span>
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Diff">
        {page.files.length > 0 ? (
          <ul className="mb-3 flex flex-col">
            {page.files.map((file) => (
              <li key={file.path} className="flex items-baseline gap-3 py-1 font-mono text-[12px]">
                <span className="min-w-0 flex-1 truncate text-ink">{file.path}</span>
                <span className="text-ok">+{file.additions}</span>
                <span className="text-err">−{file.deletions}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {page.diff ? <DiffText text={page.diff} /> : <Empty>No diff.</Empty>}
        {page.diff_clipped ? <p className="mt-2 text-[12px] text-muted">The rest of the diff is not shown.</p> : null}
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold tracking-tight text-ink">{title}</h2>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-[13px] text-muted">{children}</p>;
}

function StatePill({ state, label }: { state: string; label: string }) {
  const tone =
    state === "merged" ? "text-accent" : state === "closed" ? "text-err" : state === "open" ? "text-ok" : "text-muted";
  return <span className={`text-[12px] font-medium ${tone}`}>{label}</span>;
}

function CheckMark({ state }: { state: string }) {
  const tone = state === "fail" ? "text-err" : state === "pending" ? "text-warn" : "text-ok";
  const mark = state === "fail" ? "×" : state === "pending" ? "•" : "✓";
  return <span className={`w-3 text-center text-[12px] ${tone}`}>{mark}</span>;
}

function DiffText({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <pre className="overflow-x-auto rounded-md bg-panel px-3 py-2 font-mono text-[12px] leading-relaxed">
      {lines.map((line, index) => {
        const tone =
          line.startsWith("+") && !line.startsWith("+++")
            ? "text-ok"
            : line.startsWith("-") && !line.startsWith("---")
              ? "text-err"
              : line.startsWith("@@") || line.startsWith("diff ")
                ? "text-muted"
                : "text-ink";
        return (
          <div key={index} className={tone}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

function when(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
