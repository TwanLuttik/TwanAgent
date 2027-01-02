import { createContext, memo, useContext, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import type { MacroScope } from "../../../lib/macro-store";
import type { StepState } from "../../../lib/captain-progress";
import type { EntryState, EntryView } from "../../../lib/captain-story-view";
import type { Fact } from "../../../lib/captain-summary";
import { cn } from "../../../lib/cn";
import { useCaptainSelect } from "../../../hooks/useCaptainSelect";
import { useBriefs } from "../../../hooks/useTeamSummary";
import type { Fold } from "../../../hooks/useStoryPane";
import { Symbol } from "../../Symbol";
import { ChildFace } from "../ChildBits";
import { Pill as FeedPill } from "../FeedBits";
import { MACRO_ICON } from "../MacroBits";
import { memberFace } from "../MemberBits";
import { StepGlyph } from "../PlanCard";

/** What stays put while the timeline is open. */
export type StoryActions = {
  chatId: string;
  home: string;
  remote: boolean;
  scope: MacroScope | null;
  openMember: (id: string) => void;
  openCaptain: (id: string) => void;
  /** Undefined when the chat isn't beside the pane. */
  jump?: (key: string) => void;
  messageMember?: (id: string, text: string) => Promise<void>;
  send?: (text: string) => void;
  answerShell: (allow: boolean, id: string) => void;
};

export const StoryCtx = createContext<StoryActions | null>(null);
/** A command waiting for approval. Each row reads its own live status from the store. */
export const StoryShellCtx = createContext<{ chatId: string; command: string } | null>(null);

export function useStory(): StoryActions {
  const value = useContext(StoryCtx);
  if (!value) throw new Error("useStory needs a story pane");
  return value;
}

export const DayHead = memo(function DayHead({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn("story-head", className)}>{children}</h3>;
});

export const RoleMark = memo(function RoleMark({ role, name }: { role: string; name: string }) {
  return (
    <span aria-hidden className="story-mark" data-role={role || undefined}>
      {memberFace(role || name).letter}
    </span>
  );
});

const KidMark = ({ id, name }: { id: string; name: string }) => {
  const face = useCaptainSelect((board) => {
    const row = board.captains.find((c) => c.id === id);
    return row ? { color: row.color, seed: row.seed } : undefined;
  });
  return <ChildFace face={face} name={name} className="size-[18px]" />;
};

const UnknownMark = ({ id, name }: { id: string; name: string }) => <RoleMark role={useBriefs((briefs) => briefs.get(id)?.role || "")} name={name} />;

export function EntryMark({ entry }: { entry: EntryView }) {
  if (entry.kind === "child") return <KidMark id={entry.id} name={entry.name} />;
  if (entry.kind === "macro")
    return (
      <span aria-hidden className="story-mark" data-role="macro">
        <Symbol name={MACRO_ICON} className="size-2.5" />
      </span>
    );
  return entry.role ? <RoleMark role={entry.role} name={entry.name} /> : <UnknownMark id={entry.id} name={entry.name} />;
}

export const MarkStack = memo(function MarkStack({ entries }: { entries: EntryView[] }) {
  const seen = new Set<string>();
  const shown = entries.filter((e) => !seen.has(e.id || e.key) && seen.add(e.id || e.key)).slice(0, 4);
  return shown.length ? (
    <span className="story-stack" aria-hidden>
      {shown.map((e) => (
        <EntryMark key={e.key} entry={e} />
      ))}
    </span>
  ) : null;
});

const GLYPH: Record<EntryState, StepState> = { working: "working", queued: "queued", waiting: "waiting", done: "done", failed: "failed", stopped: "stopped", lost: "paused", idle: "todo" };
export const STATE_WORD: Record<EntryState, string> = { working: "Working", queued: "Queued", waiting: "Needs approval", done: "Done", failed: "Failed", stopped: "Stopped", lost: "Interrupted", idle: "Waiting" };

export const Glyph = memo(function Glyph({ state, of }: { state?: StepState; of?: EntryState }) {
  return (
    <span className="flex h-[18px] w-4 shrink-0 items-center justify-center">
      <StepGlyph state={state ?? GLYPH[of ?? "idle"]} className="size-[15px]" />
      {of ? <span className="sr-only">{STATE_WORD[of]}:</span> : null}
    </span>
  );
});

export const toneClass = (tone: Fact["tone"] | "warn" | "live") => (tone === "ok" ? "text-ok" : tone === "err" ? "text-err" : tone === "warn" ? "text-warn" : tone === "live" ? "story-accent" : "");

export const stagger = (i: number) => ({ "--i": Math.min(i, 10) }) as CSSProperties;

export function FoldBox({ fold, children }: { fold: Fold; children: ReactNode }) {
  if (fold === "closed") return null;
  return (
    <div className="story-fold" data-fold={fold} inert={fold === "closing" || undefined}>
      <div>{children}</div>
    </div>
  );
}

export function Empty({ icon, title, text, children }: { icon: string; title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 px-4 py-10 text-center">
      <Symbol name={icon} className="mb-2 size-5 text-muted" />
      <p className="m-0 text-[13px] font-medium text-ink">{title}</p>
      {text ? <p className="m-0 max-w-72 text-[12px] leading-relaxed text-muted">{text}</p> : null}
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

/** The chat's pill, sized for the pane and lifted above a row's click area. */
export function Pill({ className, small, ...props }: ComponentProps<typeof FeedPill> & { small?: boolean }) {
  return <FeedPill {...props} className={cn("story-above", small && "story-pill-sm", className)} />;
}
