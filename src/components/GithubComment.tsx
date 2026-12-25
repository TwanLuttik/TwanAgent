import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { githubPieces, type GithubPiece } from "../lib/github-comment";
import * as api from "../lib/tauri";
import { ChatMarkdown } from "./ChatMarkdown";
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
export function GithubComment({ text }: { text: string }) {
  const dark = useDarkTheme();
  const pieces = useMemo(() => githubPieces(text, dark), [text, dark]);
  if (pieces.length === 0) return null;
  return <GithubPieces pieces={pieces} />;
}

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
  if (piece.type === "markdown") return <ChatMarkdown text={piece.text} />;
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
        void api.openUrl(piece.href!);
      }}
    >
      {image}
    </a>
  );
}
