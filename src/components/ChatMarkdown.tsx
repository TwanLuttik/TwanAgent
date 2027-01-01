import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPathBatcher, createTextCache } from "../lib/markdown-cache";
import Markdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  fileExistsSnapshot,
  publishFileExists,
  refreshFileExists,
  subscribeFileExists,
  uncachedFileExists,
  watchFileRefresh,
} from "../lib/file-exists";
import { subscribeFileRefresh } from "../lib/file-structure";
import { bareUrlLabel, linkifyBareUrls, plainTextLinks } from "../lib/bare-link";
import { githubLink } from "../lib/github-link";
import { remarkLinks } from "../lib/markdown-links";
import * as api from "../lib/tauri";
import {
  inlineCodeValues,
  looksLikeWorkspacePath,
  normalizeWorkspacePath,
} from "../lib/workspace-path";
import { FileHoverCard } from "./FileHoverCard";
import { FileIcon } from "./FileIcon";
import { Symbol } from "./Symbol";

type FileLinkCtx = {
  workspace: string | null;
  onOpenFile?: (path: string) => void;
};

const FileLinkContext = createContext<FileLinkCtx>({ workspace: null });
const InPreContext = createContext(false);
type OpenLink = (href: string, flip?: boolean) => void;

const OpenLinkContext = createContext<OpenLink>((href) => {
  void api.openUrl(href);
});

/** ⌘-click opens a link in the other browser. */
export const flipsLink = (event: { metaKey: boolean; ctrlKey: boolean }) => event.metaKey || event.ctrlKey;

/** Chat links open here. Without a provider they still go to the system browser. */
export function OpenLinks({ open, children }: { open: OpenLink; children: ReactNode }) {
  // A new identity rebuilds every parsed reply, so keep one for the life of the provider.
  const latest = useRef(open);
  useLayoutEffect(() => {
    latest.current = open;
  });
  const [stable] = useState(() => (href: string, flip?: boolean) => latest.current(href, flip));
  return <OpenLinkContext.Provider value={stable}>{children}</OpenLinkContext.Provider>;
}

/** Opens a link the way a link in a reply opens. */
export function useOpenLink(): OpenLink {
  return useContext(OpenLinkContext);
}

const LINK_CLASS =
  "cursor-pointer text-accent underline decoration-accent/35 underline-offset-[0.15em] hover:decoration-accent [&_strong]:text-accent [&_code]:text-accent";

/** Unformatted text whose web addresses can still be clicked. */
export function PlainLinks({ text }: { text: string }) {
  const openLink = useOpenLink();
  const parts = useMemo(() => plainTextLinks(text), [text]);
  return (
    <>
      {parts.map(({ text: shown, href }, index) =>
        href ? (
          <a
            key={index}
            href={href}
            title={href}
            rel="noreferrer noopener"
            className={LINK_CLASS}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openLink(href, flipsLink(event));
            }}
          >
            {githubLink(href) ? <GithubMark /> : null}
            {shown}
          </a>
        ) : (
          shown
        ),
      )}
    </>
  );
}

export function useWorkspaceFileLinks(): FileLinkCtx {
  return useContext(FileLinkContext);
}

export function WorkspaceFileLinks({
  workspace,
  onOpenFile,
  children,
}: {
  workspace: string | null;
  onOpenFile?: (path: string) => void;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ workspace, onOpenFile }), [workspace, onOpenFile]);
  useEffect(() => {
    refreshFileExists();
    return subscribeFileRefresh(refreshFileExists);
  }, []);
  return <FileLinkContext.Provider value={value}>{children}</FileLinkContext.Provider>;
}

const STREAM_PARSE_MS = 80;
const EMPTY_PATHS: string[] = [];
const REMARK = pluginsFor();

function pluginsFor(base?: string): Options["remarkPlugins"] {
  return [remarkGfm, remarkLinks(base) as never];
}

/**
 * While `live` is set, tokens arrive faster than markdown can be parsed.
 * Keep the last parsed snapshot on screen and refresh it on a short interval,
 * so bold and lists stay formatted instead of flashing raw asterisks.
 */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  live = false,
  className = "",
  base,
}: {
  text: string;
  live?: boolean;
  className?: string;
  /** The GitHub page this text comes from, for its relative links. */
  base?: string;
}) {
  const shown = useSettledStream(text, live);
  if (!shown) return null;
  // `text` changes on every token. The parsed tree follows `shown`, which moves
  // on the throttle, so a token does not run remark again.
  return <ParsedMarkdown shown={shown} className={className} base={base} />;
});

const ParsedMarkdown = memo(function ParsedMarkdown({
  shown,
  className,
  base,
}: {
  shown: string;
  className: string;
  base?: string;
}) {
  const { workspace } = useContext(FileLinkContext);
  const parsed = useMemo(() => parsedMarkdown(shown, base), [shown, base]);
  const existing = useExistingFiles(workspace, parsed.paths);
  return (
    <div
      className={`[overflow-wrap:break-word] [&_li:has(input[type=checkbox])]:list-none ${
        className || "text-[13px] leading-[1.65] text-ink/80"
      }`}
    >
      <ExistingFiles.Provider value={existing}>{parsed.tree}</ExistingFiles.Provider>
    </div>
  );
});

const ExistingFiles = createContext<Set<string>>(new Set());
const parsedCache = createTextCache<{ tree: ReactElement; paths: string[] }>();

/**
 * `Markdown` is a plain function, so its tree can outlive the component. What
 * differs per chat reaches the links through context, and one shared set of
 * components keeps the DOM in place when that changes.
 */
function parsedMarkdown(text: string, base?: string) {
  return parsedCache.get(base ? `${base}\0${text}` : text, () => {
    const paths = fileCandidates(text);
    return {
      tree: Markdown({
        remarkPlugins: base ? pluginsFor(base) : REMARK,
        components: COMPONENTS,
        children: linkifyBareUrls(closeOpenFence(text)),
      }),
      paths: paths.length ? paths : EMPTY_PATHS,
    };
  });
}

const lookUpFiles = createPathBatcher(async (workspace, paths) =>
  (await api.existingFiles(workspace, paths)).map(normalizeWorkspacePath),
);

function useSettledStream(text: string, live: boolean): string {
  const [shown, setShown] = useState(text);
  const timer = useRef(0);
  const [wasLive, setWasLive] = useState(live);
  const latest = useRef(text);
  latest.current = text;
  if (live !== wasLive) {
    setWasLive(live);
    setShown(text);
  }
  useEffect(() => {
    if (!live) {
      window.clearTimeout(timer.current);
      timer.current = 0;
      return;
    }
    if (timer.current || text === shown) return;
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setShown(latest.current);
    }, STREAM_PARSE_MS);
  }, [text, shown, live]);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      timer.current = 0;
    },
    [],
  );
  return live ? shown : text;
}

const FILE_CANDIDATE_CAP = 40;

function fileCandidates(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of inlineCodeValues(text)) {
    if (!looksLikeWorkspacePath(raw)) continue;
    const path = normalizeWorkspacePath(raw);
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length >= FILE_CANDIDATE_CAP) break;
  }
  return out;
}

function useExistingFiles(workspace: string | null, paths: string[]): Set<string> {
  const key = paths.join("\0");
  const existing = useSyncExternalStore(
    subscribeFileExists,
    () => fileExistsSnapshot(workspace, key),
    () => fileExistsSnapshot(workspace, key),
  );
  useEffect(() => {
    if (!workspace || paths.length === 0) {
      if (workspace) publishFileExists(workspace, key, paths, new Set());
      return;
    }
    const run = () => {
      const missing = uncachedFileExists(workspace, paths);
      const known = new Set(paths.filter((path) => fileExistsSnapshot(workspace, path).has(path)));
      if (missing.length === 0) {
        publishFileExists(workspace, key, paths, known);
        return;
      }
      void lookUpFiles(workspace, missing)
        .then((rows) => {
          // Kept even when this reply is gone, so the next visit has it.
          for (const row of rows) known.add(row);
          publishFileExists(workspace, key, paths, known);
        })
        .catch(() => undefined);
    };
    run();
    return watchFileRefresh(run);
  }, [workspace, key, paths]);
  return existing;
}

/** The main webview cannot navigate, so only http(s) links open in the in-app browser. */
export function browserLink(href: string): boolean {
  const value = href.trim();
  return value.startsWith("https://") || value.startsWith("http://");
}

function closeOpenFence(text: string): string {
  const fences = text.match(/^```/gm)?.length ?? 0;
  return fences % 2 === 1 ? `${text}\n\`\`\`` : text;
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return "";
}

/** Break a URL after punctuation so a long link wraps by segment, not mid-word. */
function GithubMark() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="mr-1 inline-block size-3.5 translate-y-px"
    >
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

function UrlText({ value }: { value: string }) {
  const parts = value.split(/([/?&=#.-])/);
  return parts.map((part, index) =>
    part.length === 1 && "/?&=#.-".includes(part) ? (
      <span key={index}>
        {part}
        <wbr />
      </span>
    ) : (
      part
    ),
  );
}

const COMPONENTS: Components = {
    p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
    h1: ({ children }) => (
      <h1 className="mt-4 mb-2 text-[16px] font-semibold tracking-tight text-ink first:mt-0">{children}</h1>
    ),
    h2: ({ children }) => (
      <h2 className="mt-3.5 mb-1.5 text-[15px] font-semibold tracking-tight text-ink first:mt-0">{children}</h2>
    ),
    h3: ({ children }) => (
      <h3 className="mt-3 mb-1 text-[14px] font-semibold text-ink first:mt-0">{children}</h3>
    ),
    h4: ({ children }) => (
      <h4 className="mt-2.5 mb-1 text-[13px] font-semibold text-ink first:mt-0">{children}</h4>
    ),
    h5: ({ children }) => (
      <h5 className="mt-2 mb-1 text-[13px] font-semibold text-ink first:mt-0">{children}</h5>
    ),
    h6: ({ children }) => (
      <h6 className="mt-2 mb-1 text-[13px] font-semibold text-ink first:mt-0">{children}</h6>
    ),
    ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>,
    ol: ({ children }) => (
      <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>
    ),
    li: ({ children }) => <li className="pl-0.5 [&>p]:my-1">{children}</li>,
    strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
    em: ({ children }) => <em>{children}</em>,
    a: ({ href, children }) => {
      const openLink = useContext(OpenLinkContext);
      const label = bareUrlLabel(href ?? "", nodeText(children));
      const github = href ? githubLink(href) : null;
      return (
        <a
          href={href}
          title={href}
          rel="noreferrer noopener"
          className={LINK_CLASS}
          onClick={(event) => {
            if (!href || !browserLink(href)) return;
            event.preventDefault();
            openLink(href, flipsLink(event));
          }}
        >
          {github ? <GithubMark /> : null}
          {label ? <UrlText value={label} /> : children}
        </a>
      );
    },
    code: ({ children }) => <MarkdownCode>{children}</MarkdownCode>,
    pre: ({ children }) => (
      <InPreContext.Provider value={true}>
        <CodeBlock>{children}</CodeBlock>
      </InPreContext.Provider>
    ),
    blockquote: ({ children }) => (
      <blockquote className="my-2 border-l-2 border-line pl-3 text-muted first:mt-0 last:mb-0">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="my-4 border-line" />,
    table: ({ children }) => (
      <div className="my-3 overflow-x-auto overflow-y-hidden rounded-md border border-line first:mt-0 last:mb-0">
        <table className="w-max min-w-full border-collapse text-[13px] leading-snug">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }) => <thead className="bg-panel">{children}</thead>,
    tr: ({ children }) => <tr className="border-b border-line last:border-b-0">{children}</tr>,
    th: ({ children }) => (
      <th className="px-3 py-2 text-left align-top font-medium text-ink">
        <div className="w-max max-w-[20rem] min-w-[8rem] whitespace-normal [overflow-wrap:anywhere]">{children}</div>
      </th>
    ),
    td: ({ children }) => (
      <td className="px-3 py-2 align-top text-ink/85">
        <div className="w-max max-w-[20rem] min-w-[8rem] whitespace-normal [overflow-wrap:anywhere]">{children}</div>
      </td>
    ),
    img: ({ src, alt }) => (
      <img src={src} alt={alt ?? ""} className="my-2 max-h-[360px] max-w-full rounded-md" />
    ),
    del: ({ children }) => <del className="text-muted">{children}</del>,
    input: ({ type, checked }) =>
      type === "checkbox" ? (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          disabled
          tabIndex={-1}
          className="pointer-events-none mr-2 size-3.5 translate-y-px appearance-none rounded-[4px] border border-muted/70 bg-transparent align-[-0.125em] disabled:opacity-100 checked:border-ok checked:bg-ok"
        />
      ) : null,
};

function CodeBlock({ children }: { children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="group relative my-2.5 first:mt-0 last:mb-0">
      <button
        type="button"
        aria-label={copied ? "Copied" : "Copy code"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => {
          const text = nodeText(children).replace(/\n$/, "");
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          });
        }}
        className="absolute top-1.5 right-1.5 z-[1] flex size-6 items-center justify-center rounded-md bg-canvas/80 text-muted opacity-0 transition-opacity hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} className="size-3.5" />
      </button>
      <pre className="overflow-x-hidden rounded-md bg-panel px-3 py-2.5 pr-9 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-ink first:mt-0 last:mb-0 [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0">
        {children}
      </pre>
    </div>
  );
}

function MarkdownCode({ children }: { children?: ReactNode }) {
  const inPre = useContext(InPreContext);
  const existing = useContext(ExistingFiles);
  const { workspace, onOpenFile } = useContext(FileLinkContext);
  if (inPre) return <code>{children}</code>;
  const raw = nodeText(children);
  const path = normalizeWorkspacePath(raw);
  if (!looksLikeWorkspacePath(raw) || !existing.has(path)) {
    return <code className="rounded-[4px] bg-inset px-[5px] py-px font-mono text-[12px] text-ink">{children}</code>;
  }
  const chipClass = "inline align-baseline font-mono text-[12px] text-accent [overflow-wrap:anywhere]";
  const chip = (
    <code
      title={workspace ? undefined : onOpenFile ? `Open ${path}` : path}
      role={onOpenFile ? "link" : undefined}
      tabIndex={onOpenFile ? 0 : undefined}
      onClick={onOpenFile ? () => onOpenFile(path) : undefined}
      onKeyDown={
        onOpenFile
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpenFile(path);
              }
            }
          : undefined
      }
      className={onOpenFile ? `${chipClass} cursor-pointer hover:underline` : chipClass}
    >
      <FileIcon name={path} className="mr-1 inline-block size-3 align-[-0.125em]" />
      {raw}
    </code>
  );
  if (!workspace) return chip;
  return (
    <FileHoverCard workspace={workspace} path={path} enabled onOpen={onOpenFile}>
      {chip}
    </FileHoverCard>
  );
}
