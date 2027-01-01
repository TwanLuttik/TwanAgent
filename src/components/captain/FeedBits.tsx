import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { splitPathLine } from "../../lib/captain-cards";
import { projectPath } from "../../lib/captain-member";
import type { CaptainDetail, CaptainApproval, LiveCaptainMember } from "../../lib/captain-settings";
import { useCaptainSelect } from "../../hooks/useCaptainSelect";
import { captainError } from "../../lib/captain-store";
import type { Quote } from "../../lib/captain-timeline";
import { cn } from "../../lib/cn";
import { fileBaseName } from "../../lib/file-icon";
import { FileIcon } from "../FileIcon";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";

export const FEED_TEXT = "text-[13px] leading-[1.5]";

/** What changes while the team works. Kept apart, so settled rows skip those updates. */
export type FeedLive = {
  /** The captain is mid-turn. */
  busy: boolean;
  live: LiveCaptainMember[];
  approvals: CaptainApproval[];
  shell: { chatId: string; command: string } | null;
  detail: CaptainDetail | null;
  /** Changes per member whenever that member's cards moved. */
  signals: Map<string, string>;
  memberNamed: (name: string) => string;
  /** Feed key of the card holding this member's latest work. */
  cardOf: (id: string) => string;
};

export type FeedContext = {
  chatId: string;
  home: string;
  captain: string;
  remote: boolean;
  /** Reports are the final word, because the captain doesn't follow up. */
  reportsStand: boolean;
  /** Undefined while a message can't be sent, such as during an open question. */
  send?: (text: string) => void;
  reply?: (quote: Quote) => void;
  compose?: (text: string) => void;
  messageMember?: (id: string, text: string) => Promise<void>;
  openMember: (id: string) => void;
  openFile?: (path: string) => void;
  openPanel?: (view: "routines" | "memory") => void;
  openSettings: () => void;
  openMacros?: () => void;
  openCaptain?: (id: string, name: string) => (() => void) | undefined;
  answerShell: (approved: boolean, chatId: string) => void;
};

export const FeedCtx = createContext<FeedContext | null>(null);

export function useFeed(): FeedContext {
  const feed = useContext(FeedCtx);
  if (!feed) throw new Error("useFeed needs a captain feed");
  return feed;
}

export const FeedLiveCtx = createContext<FeedLive | null>(null);

export function useFeedLive(): FeedLive {
  const feed = useContext(FeedLiveCtx);
  if (!feed) throw new Error("useFeedLive needs a captain feed");
  return feed;
}

/** Opens another captain, by id or else by name. Undefined when there is nowhere to go. */
export function useOpenCaptain(id: string, name: string, wanted = true): (() => void) | undefined {
  const { openCaptain } = useFeed();
  const target = useCaptainSelect((view) => {
    if (!wanted || !openCaptain) return "";
    const row = view.captains.find((c) => (id ? c.id === id : c.name.trim().toLowerCase() === name.trim().toLowerCase()));
    return row?.home ? `${row.home}\0${row.id}` : "";
  });
  return target ? openCaptain?.(id, name) : undefined;
}

/** The entrance a row mounted with. Later renders neither replay nor cut it. `delay` < 0 means none. */
export function useEntrance(delay: number, name: string): { className: string; style?: CSSProperties } {
  const [held] = useState(delay);
  return held < 0 ? { className: "" } : { className: name, style: held ? { animationDelay: `${held}ms` } : undefined };
}

/** A full-width block in the feed. */
export function FeedBlock({ id, delay, children, className, label }: { id?: string; delay: number; children: ReactNode; className?: string; label?: string }) {
  const entrance = useEntrance(delay, "channel-pop");
  return (
    <div role={label ? "group" : undefined} aria-label={label} data-feed={id} data-tall="" style={entrance.style} className={cn(className ?? "mt-3", "min-w-0 first:mt-0", entrance.className)}>
      {children}
    </div>
  );
}

/** `compact` is the smaller card for team work and plans. */
export function Panel({ children, className, tone, compact = false }: { children: ReactNode; className?: string; tone?: "warn" | "err"; compact?: boolean }) {
  return (
    <div data-tone={tone} data-compact={compact ? "" : undefined} className={cn("channel-panel min-w-0", compact ? "text-[12.5px] leading-[1.5]" : FEED_TEXT, className)}>
      {children}
    </div>
  );
}

export function PanelHead({ icon, title, children, className }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-10 items-center gap-2", className ?? "px-3.5 py-2")}>
      {typeof icon === "string" ? <Symbol name={icon} className="size-3.5 shrink-0 text-muted" /> : icon}
      <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{title}</div>
      {children}
    </div>
  );
}

export function Pill({
  children,
  icon,
  solid,
  onClick,
  disabled,
  className,
  title,
}: {
  children: ReactNode;
  icon?: string;
  solid?: boolean;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      data-solid={solid ? "" : undefined}
      onClick={onClick}
      className={cn("channel-pill inline-flex items-center gap-1.5 text-[12px] leading-4 disabled:cursor-default disabled:opacity-50", focusRing, className)}
    >
      {icon ? <Symbol name={icon} className="size-3 shrink-0" /> : null}
      {children}
    </button>
  );
}

/** Small text control inside cards and event rows. */
export function Quiet({ children, onClick, disabled, className, expanded, label }: { children: ReactNode; onClick: () => void; disabled?: boolean; className?: string; expanded?: boolean; label?: string }) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn("inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[12px] font-medium text-muted hover:bg-wash hover:text-ink disabled:cursor-default disabled:opacity-50", controlTransition, focusRing, className)}
    >
      {children}
    </button>
  );
}

export function Chevron({ open, className }: { open: boolean; className?: string }) {
  return <Symbol name="chevron.right" className={cn("size-2.5 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90", className)} />;
}

export function Tick({ on, round = false }: { on: boolean; round?: boolean }) {
  return (
    <span aria-hidden className={cn("flex size-4 shrink-0 items-center justify-center transition-colors", round ? "rounded-full" : "rounded-[5px]", on ? "bg-ink text-canvas" : "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-ink)_28%,transparent)]")}>
      {on ? <Symbol name="checkmark" className="size-2.5" weight="semibold" /> : null}
    </span>
  );
}

/** A file name that opens in the editor when it can. */
export function FileChip({ path, className }: { path: string; className?: string }) {
  const { home, openFile } = useFeed();
  const { path: file, line } = splitPathLine(path);
  const target = projectPath(file, home);
  const body = (
    <>
      <FileIcon name={fileBaseName(file)} className="size-3 shrink-0" />
      <span className="truncate">{fileBaseName(file)}</span>
      {line ? <span className="shrink-0 text-muted tabular-nums">:{line}</span> : null}
    </>
  );
  const look = cn("inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-[5px] bg-ink/[0.06] px-1.5 font-mono text-[11px] text-ink/80", className);
  return openFile && target ? (
    <button type="button" title={`Open ${path}`} onClick={() => openFile(target)} className={cn(look, "cursor-pointer hover:bg-ink/[0.12] hover:text-ink", focusRing)}>
      {body}
    </button>
  ) : (
    <span title={path} className={look}>
      {body}
    </span>
  );
}

export function useFeedAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (task: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await task();
      return true;
    } catch (e) {
      setError(captainError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

export function FeedError({ text, className }: { text: string; className?: string }) {
  return text ? (
    <p role="alert" className={cn("m-0 text-[12px] leading-snug text-err", className)}>
      {text}
    </p>
  ) : null;
}

/** True for a moment after `fire`, so a double click sends once. */
export function useLatch(ms = 4000): [boolean, () => void] {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const id = window.setTimeout(() => setOn(false), ms);
    return () => window.clearTimeout(id);
  }, [on, ms]);
  return [on, () => setOn(true)];
}

/** Choices already sent from a card, kept while the app is open. */
const sentChoices = new Map<string, string[]>();
export function useSent(key: string): [string[] | null, (value: string[] | null) => void] {
  const [sent, setSent] = useState(() => sentChoices.get(key) ?? null);
  return [
    sent,
    (value) => {
      if (value) sentChoices.set(key, value);
      else sentChoices.delete(key);
      setSent(value);
    },
  ];
}
