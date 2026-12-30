import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSlidingHighlight } from "../../hooks/useSlidingHighlight";
import { cn } from "../../lib/cn";
import { formatDiffCount } from "../../lib/core";
import { parseCommitShow, type CommitFile } from "../../lib/git-pane";
import { gitSectionLabel, gitSectionTabs, type GitSection } from "../../lib/git-sections";
import type { GitBranchPullRequest, GitCommit } from "../../lib/tauri";
import { PlainLinks } from "../ChatMarkdown";
import { GithubComment } from "../GithubComment";
import { Symbol } from "../Symbol";
import { slideTransition } from "../ui/nav";
import { controlTransition, focusRing } from "../ui/styles";
import { GitEmpty, GitIconButton, GitLineStats, GitPathLabel, GitSpinner, GitStatus, relativeCommitTime } from "./gitBits";

const FACE = `flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] ${controlTransition} ${focusRing}`;

export function GitSectionTabs({
  section,
  request,
  onSelect,
  changesCount = 0,
}: {
  section: GitSection;
  /** Number of this branch's pull request. The tab shows only while there is one. */
  request: number | null;
  onSelect: (section: GitSection) => void;
  /** Files in the working tree. Shown on Changes so the count is not a second label. */
  changesCount?: number;
}) {
  const tabs = gitSectionTabs(request != null);
  const [ref, box] = useSlidingHighlight(section, `${tabs.join("|")}:${changesCount}:${request}`);
  return (
    <div className="shrink-0 px-2 pt-1.5 pb-2">
      <div ref={ref} role="tablist" aria-label="Git" className="relative flex min-w-0">
        <span
          aria-hidden
          className={cn("pointer-events-none absolute inset-y-0 left-0 rounded-[8px] bg-wash-strong", slideTransition, !box && "hidden")}
          style={box ? { width: box.width, transform: `translateX(${box.x}px)` } : undefined}
        />
        {tabs.map((id) => {
          const on = section === id;
          const label = gitSectionLabel(id);
          const short = id === "request" ? `#${request}` : label;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={on}
              aria-label={id === "request" ? `${label} ${short}` : id === "changes" && changesCount > 0 ? `${label} ${changesCount}` : label}
              title={id === "request" ? `${label} ${short}` : undefined}
              data-on={on || undefined}
              onClick={() => onSelect(id)}
              className={cn(
                "relative flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] whitespace-nowrap",
                request != null ? "px-2 @max-[260px]:gap-1 @max-[260px]:px-[5px]" : "px-2.5",
                controlTransition,
                focusRing,
                on ? "text-ink" : "text-muted hover:text-ink",
              )}
            >
              <span className={cn("truncate text-[12px]", id === "request" && "@max-[280px]:hidden")}>{label}</span>
              {id === "request" ? (
                <span className="hidden items-center gap-1 text-[12px] tabular-nums @max-[280px]:flex">
                  <Symbol name="arrow.triangle.pull" className="size-3 @max-[250px]:hidden" />
                  {short}
                </span>
              ) : null}
              {id === "changes" && changesCount > 0 ? <span className="text-[11px] text-muted tabular-nums">{changesCount}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

type CommitRow = Pick<GitCommit, "hash" | "short" | "author" | "at" | "subject">;

/** Commits along one line: message, then author, time, and short hash. */
export function CommitList({
  commits,
  openHash,
  detail,
  onOpen,
  scroll = true,
}: {
  commits: CommitRow[];
  openHash: string | null;
  detail: string | null;
  onOpen: (hash: string) => void;
  /** The commits tab scrolls on its own. A pull request page scrolls as one sheet. */
  scroll?: boolean;
}) {
  if (commits.length === 0) return <GitEmpty icon="clock" title="No commits yet" />;
  const rows = commits.map((row, index) => {
    const open = openHash === row.hash;
    const when = relativeCommitTime(row.at);
    const author = row.author.trim() || "Unknown";
    const first = index === 0;
    const last = index === commits.length - 1;
    return (
      <div key={row.hash} className="relative">
        {first && last ? null : (
          <span
            aria-hidden
            className={cn("pointer-events-none absolute left-[13.5px] w-px bg-ink/10", first ? "top-4" : "top-0", last ? "h-4" : "bottom-0")}
          />
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onOpen(row.hash)}
          className={cn(
            "relative flex w-full items-start gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left",
            controlTransition,
            focusRing,
            open ? "bg-wash" : "hover:bg-wash focus-visible:bg-wash",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "relative z-[1] mt-1.5 box-border size-2 shrink-0 rounded-full border-[1.5px] ring-[3px] ring-canvas",
              open ? "border-accent bg-accent ring-transparent" : first ? "border-ink/70 bg-ink/70" : "border-muted bg-canvas",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className={cn("block text-[13px] leading-5 text-ink", open ? "break-words" : "truncate")}>{row.subject || "Commit"}</span>
            <span className="flex min-w-0 items-baseline gap-2 text-[11px] leading-4 text-muted">
              <span className="min-w-0 flex-1 truncate">
                {author}
                {when ? <span title={new Date(row.at).toLocaleString()}> · {when}</span> : null}
              </span>
              <span className="shrink-0 font-mono text-muted/80">{row.short}</span>
            </span>
          </span>
        </button>
        {open ? <CommitDetailView hash={row.hash} detail={detail} /> : null}
      </div>
    );
  });
  if (!scroll) return <div className="px-1.5">{rows}</div>;
  return <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1.5 pb-2">{rows}</div>;
}

const SHOWN_LINES = 300;
const SHOWN_FILES = 40;

function CommitDetailView({ hash, detail }: { hash: string; detail: string | null }) {
  const parsed = useMemo(() => (detail == null ? null : parseCommitShow(detail)), [detail]);
  const body = parsed?.body ?? "";
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const files = parsed?.files ?? [];
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <div className="relative pt-2 pb-3 pl-7">
      {detail == null ? (
        <p className="flex items-center gap-2 text-[12px] text-muted">
          <GitSpinner />
          Loading commit…
        </p>
      ) : !parsed ? (
        <pre className="pr-2.5 font-sans text-[12px] break-words whitespace-pre-wrap text-muted">{detail.trim() || "No details for this commit."}</pre>
      ) : (
        <>
          {body ? (
            <p className="mb-2.5 max-h-48 overflow-auto pr-2.5 text-[12px] leading-[18px] break-words whitespace-pre-wrap text-ink/80">
              <PlainLinks text={body} />
            </p>
          ) : null}
          <div className="flex h-6 items-center gap-2 pr-1">
            <span className="min-w-0 truncate text-[11px] text-muted">
              {files.length === 0 ? (parsed.merge ? "Merge commit" : "No file changes") : files.length === 1 ? "1 file" : `${files.length} files`}
            </span>
            <GitLineStats additions={additions} deletions={deletions} compact />
            <GitIconButton
              label={copied ? "Copied" : "Copy commit hash"}
              icon={copied ? "checkmark" : "copy"}
              small
              className="ml-auto"
              onClick={() =>
                void navigator.clipboard.writeText(hash).then(
                  () => setCopied(true),
                  () => undefined,
                )
              }
            />
          </div>
          {(all ? files : files.slice(0, SHOWN_FILES)).map((file, index) => (
            <CommitFileRow key={`${index}:${file.path}`} file={file} startOpen={files.length === 1} />
          ))}
          {!all && files.length > SHOWN_FILES ? (
            <button type="button" onClick={() => setAll(true)} className="mt-1 cursor-pointer text-muted hover:text-ink">
              <span className="text-[12px]">Show {files.length - SHOWN_FILES} more</span>
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function CommitFileRow({ file, startOpen }: { file: CommitFile; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const canOpen = file.lines.length > 0;
  return (
    <div>
      <button
        type="button"
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        title={file.original ? `${file.original} → ${file.path}` : file.path}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "-ml-1.5 flex h-6 w-[calc(100%+6px)] items-center gap-2 rounded-[6px] pr-2 pl-1.5 text-left",
          controlTransition,
          focusRing,
          open ? "bg-wash" : canOpen && "hover:bg-wash",
        )}
      >
        <GitStatus status={file.status} />
        <GitPathLabel path={file.path} small deleted={file.status === "deleted"} />
        {file.note ? <span className="shrink-0 text-[11px] text-muted">{file.note}</span> : <GitLineStats additions={file.additions} deletions={file.deletions} compact />}
      </button>
      {open && canOpen ? (
        <div className="my-1 max-h-72 overflow-auto rounded-[8px] bg-wash/60 py-1 font-mono text-[11px] leading-[17px]">
          <div className="w-max min-w-full">
            {file.lines.slice(0, SHOWN_LINES).map((line, index) => (
              <div
                key={index}
                className={cn(
                  "px-2 whitespace-pre",
                  line.kind === "add"
                    ? "bg-ok/12 text-ok"
                    : line.kind === "del"
                      ? "bg-err/12 text-err"
                      : line.kind === "context"
                        ? "text-ink/75"
                        : "bg-accent/8 text-muted",
                )}
              >
                {line.kind === "add" ? "+ " : line.kind === "del" ? "− " : line.kind === "context" ? "  " : ""}
                {line.text || (line.kind === "add" || line.kind === "del" ? "" : " ")}
              </div>
            ))}
          </div>
          {file.lines.length > SHOWN_LINES ? (
            <p className="sticky left-0 px-2 pt-1 font-sans text-muted">{formatDiffCount(file.lines.length - SHOWN_LINES)} more lines not shown</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function statePill(state: string): { label: string; className: string } {
  if (state === "merged") return { label: "Merged", className: "bg-accent/15 text-accent" };
  if (state === "closed") return { label: "Closed", className: "bg-err/15 text-err" };
  if (state === "draft") return { label: "Draft", className: "bg-wash text-muted" };
  return { label: "Open", className: "bg-ok/15 text-ok" };
}

type Signal = { text: string; className: string; icon: string };

function checksLabel(checks: GitBranchPullRequest["checks"]): Signal | null {
  if (checks.fail > 0) return { text: `${checks.fail} ${checks.fail === 1 ? "check" : "checks"} failed`, className: "text-err", icon: "xmark" };
  if (checks.pending > 0) return { text: "Checks pending", className: "text-warn", icon: "clock" };
  if (checks.pass > 0) return { text: "All checks passed", className: "text-ok", icon: "checkmark" };
  return null;
}

function reviewLabel(review: string): Signal | null {
  if (review === "approved") return { text: "Approved", className: "text-ok", icon: "checkmark" };
  if (review === "changes") return { text: "Changes requested", className: "text-err", icon: "exclamationmark.triangle" };
  if (review === "review") return { text: "Review required", className: "text-muted", icon: "eye" };
  return null;
}

export function PullRequestView({
  request,
  openHash,
  detail,
  onOpenCommit,
  onOpen,
  onOpenUrl,
}: {
  request: GitBranchPullRequest;
  openHash: string | null;
  detail: string | null;
  onOpenCommit: (hash: string) => void;
  onOpen: (url: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const pill = statePill(request.state);
  const signals = [checksLabel(request.checks), reviewLabel(request.review)].filter((row): row is Signal => row != null);
  const body = request.body.trim();
  return (
    <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-4">
      <div className="px-4 pt-1">
        <div className="flex items-center gap-2">
          <span className={cn("inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium", pill.className)}>{pill.label}</span>
          <span className="min-w-0 truncate text-[12px] text-muted">
            #{request.number}
            {request.author ? ` · ${request.author}` : ""}
          </span>
        </div>
        <h2 className="mt-2 text-[15px] leading-snug font-semibold break-words text-ink">{request.title}</h2>
        {request.head || request.base ? (
          <p className="mt-2 flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
            {request.head ? <BranchChip name={request.head} /> : null}
            <span aria-label="into">→</span>
            {request.base ? <BranchChip name={request.base} /> : null}
          </p>
        ) : null}
        {signals.length ? (
          <div className="mt-3 grid gap-1">
            {signals.map((signal) => (
              <p key={signal.text} className={cn("flex items-center gap-2 text-[12px]", signal.className)}>
                <Symbol name={signal.icon} className="size-3.5" />
                {signal.text}
              </p>
            ))}
          </div>
        ) : null}
        {request.url ? (
          <div className="mt-3 -ml-0.5 flex flex-wrap items-center gap-1">
            <button type="button" onClick={() => onOpen(request.url)} className={cn(FACE, "bg-wash text-ink hover:bg-wash-strong")}>
              <span className="text-[12px]">Open</span>
            </button>
            <button type="button" onClick={() => onOpenUrl(request.url)} className={cn(FACE, "text-muted hover:bg-wash hover:text-ink")}>
              <span className="text-[12px]">View on GitHub</span>
              <Symbol name="arrow.up.forward" className="size-3" />
            </button>
          </div>
        ) : null}
        {body ? <RequestBody key={request.number} body={body} page={request.url} /> : null}
      </div>
      {request.commits.length ? (
        <RequestSection title="Commits" count={request.commits.length}>
          <CommitList commits={request.commits} openHash={openHash} detail={detail} onOpen={onOpenCommit} scroll={false} />
        </RequestSection>
      ) : null}
      {request.files.length || request.changed > 0 ? (
        <RequestSection
          title="Files"
          count={request.changed || request.files.length}
          trailing={<GitLineStats additions={request.additions} deletions={request.deletions} compact />}
        >
          <div className="px-4">
            {request.files.map((file) => (
              <div key={file.path} title={file.path} className="flex h-7 items-center gap-2">
                <GitPathLabel path={file.path} small />
                <GitLineStats additions={file.additions} deletions={file.deletions} compact />
              </div>
            ))}
          </div>
        </RequestSection>
      ) : null}
    </div>
  );
}

function BranchChip({ name }: { name: string }) {
  return (
    <span title={name} className="min-w-0 truncate rounded-[5px] bg-wash px-1.5 py-0.5 font-mono text-ink/80">
      {name}
    </span>
  );
}

function RequestSection({ title, count, trailing, children }: { title: string; count: number; trailing?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className="flex items-center gap-1.5 px-4 pb-1.5 text-[12px] font-medium text-muted">
        {title}
        <span className="font-normal text-muted/80 tabular-nums">{count}</span>
        <span className="ml-auto font-normal">{trailing}</span>
      </h3>
      {children}
    </section>
  );
}

const BODY_FOLD = 160;

/** A long description starts folded so the commits stay in reach. */
function RequestBody({ body, page }: { body: string; page: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setLong(node.scrollHeight > BODY_FOLD + 40);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body]);
  const folded = long && !open;
  return (
    <div className="mt-4">
      <div className={cn("overflow-x-auto overflow-y-hidden", folded && "max-h-40 [mask-image:linear-gradient(to_bottom,black_65%,transparent)]")}>
        <div ref={ref} className="min-w-0 text-[13px] break-words">
          <GithubComment text={body} page={page} />
        </div>
      </div>
      {long ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="mt-1.5 cursor-pointer text-muted hover:text-ink">
          <span className="text-[12px]">{open ? "Show less" : "Show more"}</span>
        </button>
      ) : null}
    </div>
  );
}
