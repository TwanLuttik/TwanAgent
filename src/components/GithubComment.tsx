import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { githubPieces, type GithubPiece } from "../lib/github-comment";
import { ChatMarkdown, useOpenLink } from "./ChatMarkdown";
import { Symbol } from "./Symbol";

function themeIsDark(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.getAttribute("data-theme-mode") !== "light";
}

function subscribeTheme(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme-mode"] });
  return () => observer.disconnect();
}

function useDarkTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, themeIsDark, () => true);
}

/** GitHub comment or description. Bot HTML, such as a Vercel update, becomes text, tables, and images. */
export function GithubComment({ text, page }: { text: string; page?: string }) {
  const dark = useDarkTheme();
  const base = page || undefined;
  const pieces = useMemo(() => githubPieces(text, dark, base), [text, dark, base]);
  if (pieces.length === 0) return null;
  return (
    <PageContext value={base}>
      <GithubPieces pieces={pieces} />
    </PageContext>
  );
}

/** The GitHub page these pieces come from. Relative links start there. */
const PageContext = createContext<string | undefined>(undefined);

function GithubPieces({ pieces }: { pieces: GithubPiece[] }) {
  return (
    <>
      {pieces.map((piece, index) => (
        <GithubPieceView key={index} piece={piece} />
      ))}
    </>
  );
}

function GithubPieceView({ piece }: { piece: GithubPiece }) {
  const page = useContext(PageContext);
  if (piece.type === "markdown") return <ChatMarkdown text={piece.text} base={page} />;
  if (piece.type === "image") return <CommentImage piece={piece} />;
  return (
    <DetailsBlock open={piece.open} summary={piece.summary}>
      <GithubPieces pieces={piece.pieces} />
    </DetailsBlock>
  );
}

function DetailsBlock({ open, summary, children }: { open: boolean; summary: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open && ref.current) ref.current.open = true;
  }, [open]);
  return (
    <details ref={ref} className="group my-2 overflow-hidden rounded-md border border-line first:mt-0 last:mb-0">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] font-medium text-ink select-none [&::-webkit-details-marker]:hidden">
        <Symbol name="chevron.right" className="size-3 text-muted transition-transform group-open:rotate-90" />
        <span className="min-w-0 truncate">{summary}</span>
      </summary>
      <div className="border-t border-line px-3 py-2">{children}</div>
    </details>
  );
}

function CommentImage({ piece }: { piece: Extract<GithubPiece, { type: "image" }> }) {
  const openLink = useOpenLink();
  const image = (
    <img
      src={piece.src}
      alt={piece.alt}
      className={
        piece.compact
          ? "h-7 w-auto max-w-full"
          : "my-2 max-h-[360px] max-w-full rounded-md"
      }
    />
  );
  if (!piece.href) return image;
  return (
    <a
      href={piece.href}
      title={piece.alt || piece.href}
      rel="noreferrer noopener"
      className="inline-flex"
      onClick={(event) => {
        event.preventDefault();
        openLink(piece.href!);
      }}
    >
      {image}
    </a>
  );
}
