import { memo, type ReactNode } from "react";
import { cn } from "../lib/cn";

/** Placeholder for content that is on its way. It appears after a short delay. */
export function Skeleton({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div role="status" aria-label={label} aria-busy="true" data-skeleton="" className={cn("skeleton", className)}>
      {children}
    </div>
  );
}

function Bar({ width, className = "h-2.5" }: { width: number | string; className?: string }) {
  return <span aria-hidden className={cn("skeleton-bar", className)} style={{ width }} />;
}

function Block({ width, height, className = "rounded-[12px]" }: { width: number | string; height: number | string; className?: string }) {
  return <span aria-hidden className={cn("skeleton-block", className)} style={{ width, height }} />;
}

function Lines({ widths, className = "gap-3", bar }: { widths: string[]; className?: string; bar?: string }) {
  return (
    <div aria-hidden className={cn("flex flex-col", className)}>
      {widths.map((width, i) => (
        <Bar key={i} width={width} className={bar} />
      ))}
    </div>
  );
}

function Turn({ prompt, reply, code = false }: { prompt: string; reply: string[]; code?: boolean }) {
  return (
    <div aria-hidden className="flex shrink-0 flex-col gap-5">
      <div className="skeleton-block ml-auto rounded-[12px] px-3.5 py-3.5" style={{ width: prompt }}>
        <Lines widths={["100%", "62%"]} className="gap-2.5" />
      </div>
      <Lines widths={reply} />
      {code ? <Block width="100%" height={112} className="rounded-[10px]" /> : null}
      {code ? <Lines widths={["88%", "54%"]} /> : null}
    </div>
  );
}

/**
 * Sits over the empty scroller, anchored above the composer where the newest
 * messages will land. It stays out of the scroller so scroll positions are untouched.
 */
export const TranscriptSkeleton = memo(function TranscriptSkeleton({
  pad,
  tight = false,
  channel = false,
}: {
  pad: number;
  tight?: boolean;
  channel?: boolean;
}) {
  return (
    <Skeleton
      label="Loading conversation"
      className="absolute inset-0 flex flex-col justify-end overflow-hidden"
    >
      <div
        className={cn(
          "skeleton-fade-up mx-auto flex min-h-0 w-full max-w-[720px] flex-1 flex-col justify-end gap-9 overflow-hidden",
          tight ? "px-4" : "px-6",
        )}
        style={{ marginBottom: Math.max(pad, 96) }}
      >
        {channel ? (
          <div aria-hidden className="flex shrink-0 flex-col gap-3">
            <Block width="52%" height={64} className="rounded-[18px]" />
            <Block width="38%" height={40} className="ml-auto rounded-[18px]" />
            <Block width="64%" height={96} className="rounded-[18px]" />
            <Block width="30%" height={40} className="rounded-[18px]" />
            <Block width="44%" height={60} className="ml-auto rounded-[18px]" />
            <Block width="58%" height={76} className="rounded-[18px]" />
          </div>
        ) : (
          <>
            <Turn prompt="46%" reply={["94%", "82%", "90%", "48%"]} />
            <Turn prompt="58%" reply={["96%", "88%", "70%"]} code />
          </>
        )}
      </div>
    </Skeleton>
  );
});

const THREAD_WIDTHS = ["72%", "54%", "84%", "62%", "48%", "76%", "58%", "68%"];

export const ThreadListSkeleton = memo(function ThreadListSkeleton() {
  return (
    <Skeleton label="Loading chats">
      <div aria-hidden className="skeleton-fade flex flex-col">
        {THREAD_WIDTHS.map((width, i) => (
          <div key={i} className="flex flex-col gap-2 px-2 py-2">
            <div className="flex items-center gap-2.5">
              <Block width={16} height={16} className="rounded-[5px]" />
              <div className="min-w-0 flex-1">
                <Bar width={width} />
              </div>
              <Bar width={20} className="h-2" />
            </div>
            <div className="pl-[26px]">
              <Bar width="34%" className="h-2" />
            </div>
          </div>
        ))}
      </div>
    </Skeleton>
  );
});

export const RailSkeleton = memo(function RailSkeleton() {
  return (
    <Skeleton label="Loading projects">
      <div aria-hidden className="skeleton-fade flex flex-col items-center gap-1.5 py-1">
        {[0, 1, 2, 3, 4].map((i) => (
          <Block key={i} width={32} height={32} className="rounded-[10px]" />
        ))}
      </div>
    </Skeleton>
  );
});

const TREE_ROWS: [number, string][] = [
  [0, "46%"], [1, "52%"], [1, "38%"], [2, "44%"], [2, "34%"], [1, "48%"],
  [0, "40%"], [0, "56%"], [0, "36%"], [0, "50%"], [0, "42%"], [0, "30%"],
];

export const TreeSkeleton = memo(function TreeSkeleton({ label = "Loading files" }: { label?: string }) {
  return (
    <Skeleton label={label} className="min-h-0 flex-1 overflow-hidden">
      <div aria-hidden className="skeleton-fade flex flex-col gap-3.5 px-3.5 py-4">
        {TREE_ROWS.map(([depth, width], i) => (
          <div key={i} className="flex items-center gap-2.5" style={{ paddingLeft: depth * 14 }}>
            <Block width={14} height={14} className="rounded-[4px]" />
            <Bar width={width} className="h-2" />
          </div>
        ))}
      </div>
    </Skeleton>
  );
});

const CODE_ROWS: [number, string][] = [
  [0, "34%"], [0, "42%"], [0, "0"], [0, "48%"], [1, "38%"], [1, "56%"], [2, "30%"], [2, "44%"],
  [1, "12%"], [1, "0"], [1, "50%"], [1, "26%"], [0, "8%"], [0, "0"], [0, "40%"], [1, "52%"],
  [1, "36%"], [2, "28%"], [1, "46%"], [0, "8%"],
];

export const CodeSkeleton = memo(function CodeSkeleton({ label = "Loading file" }: { label?: string }) {
  return (
    <Skeleton label={label} className="min-h-0 flex-1 overflow-hidden">
      <div aria-hidden className="skeleton-fade flex flex-col gap-3 px-4 py-4">
        {CODE_ROWS.map(([depth, width], i) => (
          <div key={i} className="flex items-center gap-5">
            <Bar width={14} className="h-2 opacity-60" />
            <div className="min-w-0 flex-1" style={{ paddingLeft: depth * 20 }}>
              <Bar width={width} className="h-2" />
            </div>
          </div>
        ))}
      </div>
    </Skeleton>
  );
});

export const DocumentSkeleton = memo(function DocumentSkeleton({ label, centered = false }: { label: string; centered?: boolean }) {
  return (
    <Skeleton label={label} className="min-h-0 flex-1 overflow-hidden px-6 py-6">
      <div aria-hidden className={cn("skeleton-fade flex w-full max-w-[720px] flex-col gap-6", centered && "mx-auto")}>
        <Bar width="55%" className="h-5" />
        <Bar width="32%" />
        <Lines widths={["100%", "94%", "97%", "60%"]} />
        <Block width="100%" height={140} />
        <Lines widths={["92%", "100%", "78%"]} />
      </div>
    </Skeleton>
  );
});

export const MediaSkeleton = memo(function MediaSkeleton() {
  return (
    <Skeleton label="Loading preview" className="flex min-h-0 flex-1 items-center justify-center p-10">
      <Block width="min(100%, 520px)" height="min(100%, 360px)" />
    </Skeleton>
  );
});

const LIST_WIDTHS = ["70%", "52%", "82%", "60%", "44%", "66%"];

/** A few rows of text, for lists and small panels. */
export const ListSkeleton = memo(function ListSkeleton({
  label,
  rows = 4,
  className,
}: {
  label: string;
  rows?: number;
  className?: string;
}) {
  return (
    <Skeleton label={label} className={className}>
      <Lines widths={LIST_WIDTHS.slice(0, rows)} />
    </Skeleton>
  );
});
