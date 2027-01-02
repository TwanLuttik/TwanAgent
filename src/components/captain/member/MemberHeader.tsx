import { memo, useCallback, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useConfirmStop } from "../../../hooks/useMemberPage";
import { useSlidingHighlight } from "../../../hooks/useSlidingHighlight";
import type { TeamMember } from "../../../lib/captain";
import { formatSpan, reportOutcomeLabel } from "../../../lib/captain-member";
import type { MemberTab } from "../../../lib/captain-member-view";
import type { EntryState } from "../../../lib/captain-story-view";
import type { Fact } from "../../../lib/captain-summary";
import { cn } from "../../../lib/cn";
import { tip } from "../../../lib/tooltip";
import { PopChoice, PopMenu } from "../../composer/PopMenu";
import { RiseSwap } from "../../RiseSwap";
import { RunningElapsed } from "../../RunningElapsed";
import { Symbol } from "../../Symbol";
import { LineChangeCounts } from "../../ToolBody";
import { controlTransition, focusRing } from "../../ui/styles";
import { memberFace } from "../MemberBits";
import { Glyph, Pill, toneClass } from "../story/StoryBits";
import { Dot } from "./MemberParts";

export const MemberMarkLarge = memo(function MemberMarkLarge({ role, label, state }: { role: string; label: string; state: EntryState }) {
  const dot = state === "working" ? "live" : state === "waiting" ? "warn" : state === "queued" ? "queued" : "";
  return (
    <span aria-hidden className="relative flex shrink-0">
      <span className="member-mark">{memberFace(role || label).letter}</span>
      {dot ? <span key={dot} className="member-dot" data-tone={dot} /> : null}
    </span>
  );
});

const NAME = "m-0 text-[16px] leading-[21px] font-semibold tracking-[-0.01em] text-ink";

export const MemberSwitch = memo(function MemberSwitch({ member, team, onPick }: { member: TeamMember; team: TeamMember[]; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  if (team.length < 2) return <h2 className={cn(NAME, "truncate")} title={member.name}>{member.name}</h2>;
  return (
    <h2 className={cn(NAME, "flex min-w-0")}>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${member.name}, switch member`}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (open && event.key === "Escape") {
            event.stopPropagation();
            close();
          }
        }}
        {...tip("Switch member", { side: "bottom" })}
        className={cn("group/switch -mx-1.5 flex min-w-0 cursor-pointer items-center gap-1 rounded-[7px] px-1.5 hover:bg-wash", open && "bg-wash", controlTransition, focusRing)}
      >
        <span className="truncate">{member.name}</span>
        <Symbol name="chevron.down" className={cn("size-3 shrink-0 text-ink/55 transition-transform duration-200 group-hover/switch:text-ink", open && "rotate-180 text-ink!")} />
      </button>
      <PopMenu open={open} anchor={anchor} label="Team members" width={260} placement="below" onClose={close}>
        <div className="max-h-80 overflow-y-auto font-normal tracking-normal">
          {[...team].reverse().map((row) => (
            <PopChoice
              key={row.id}
              label={row.name}
              meta={reportOutcomeLabel(null, row.status)}
              selected={row.id === member.id}
              onPick={() => {
                close();
                onPick(row.id);
              }}
            />
          ))}
        </div>
      </PopMenu>
    </h2>
  );
});

export const StopButton = memo(function StopButton({ name, onStop, onError }: { name: string; onStop: () => Promise<void>; onError: (text: string) => void }) {
  const { phase, click, cancel } = useConfirmStop(onStop, onError);
  return (
    <button
      type="button"
      data-phase={phase}
      disabled={phase === "stopping"}
      aria-label={phase === "confirm" ? `Confirm stopping ${name}` : `Stop ${name}`}
      title={phase === "idle" ? `Stop ${name}` : undefined}
      onClick={click}
      onBlur={cancel}
      onKeyDown={(event) => {
        if (event.key === "Escape" && phase === "confirm") {
          event.stopPropagation();
          cancel();
        }
      }}
      className={cn("channel-pill member-stop inline-flex items-center gap-1.5 text-[12px] leading-4 disabled:cursor-default disabled:opacity-60", focusRing)}
    >
      <Symbol name="stop.fill" className="size-2.5 shrink-0" />
      <span className={phase === "idle" ? "@max-[17rem]/story:sr-only" : undefined}>{phase === "confirm" ? "Confirm" : phase === "stopping" ? "Stopping…" : "Stop"}</span>
    </button>
  );
});

const shimmer = (label: string) => <span className="channel-working">{label}</span>;

/** What a running member is doing, for how long, and what it waits on. */
export function LiveStatus({ state, activity, startedMs, startedIso, started, children }: { state: EntryState; activity: string; startedMs: number; startedIso: string; started: string; children?: ReactNode }) {
  const waiting = state === "waiting";
  return (
    <div className="member-status" data-tone={waiting ? "warn" : undefined}>
      <div className="flex items-start gap-2">
        <Glyph state={waiting ? "waiting" : state === "queued" ? "queued" : "working"} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1 text-[12.5px] leading-[18px] font-medium text-ink">
              {waiting ? (
                <p className="m-0 truncate text-warn">Needs your approval</p>
              ) : (
                <div className="grid grid-cols-[minmax(0,1fr)] overflow-hidden" aria-live="polite">
                  <RiseSwap value={activity} title={activity} className="col-start-1 row-start-1 line-clamp-2 [overflow-wrap:anywhere]" render={state === "queued" ? undefined : shimmer} />
                </div>
              )}
            </div>
            {startedMs ? <RunningElapsed startedAt={startedMs} className="shrink-0 text-[11.5px] leading-[18px] text-ink/70 tabular-nums" /> : null}
          </div>
          {started ? (
            <p className="m-0 truncate text-[11.5px] leading-4 text-muted tabular-nums">
              <time dateTime={startedIso}>since {started}</time>
            </p>
          ) : null}
        </div>
      </div>
      {children}
    </div>
  );
}

export function Approval({ what, onAnswer }: { what: string; onAnswer: (allow: boolean) => void }) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
      <pre className="m-0 max-h-32 min-w-0 flex-1 basis-40 overflow-auto rounded-[8px] bg-(--bubble-well) px-2 py-1.5 font-mono text-[11.5px] leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap text-ink/85">
        {what}
      </pre>
      <span className="flex flex-wrap justify-end gap-1">
        <Pill solid onClick={() => onAnswer(true)}>Approve</Pill>
        <Pill onClick={() => onAnswer(false)}>Skip</Pill>
      </span>
    </div>
  );
}

/** How a member's work ended, in one line. */
export const SettledStatus = memo(function SettledStatus({ state, label, span, started, fact, additions, deletions, onFiles }: { state: EntryState; label: string; span: number; started: string; fact: Fact | null; additions: number; deletions: number; onFiles: () => void }) {
  const times = [span >= 0 ? formatSpan(span) : "", started].filter(Boolean);
  const diff = additions > 0 || deletions > 0;
  return (
    <div className="member-status" data-settled="" data-tone={state === "failed" ? "err" : state === "waiting" ? "warn" : undefined}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] leading-[18px] text-muted tabular-nums">
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          <span className="mr-0.5 flex items-center gap-1.5">
            <Glyph of={state} />
            <span aria-hidden className={cn("text-[12.5px] font-medium", state === "failed" ? "text-err" : state === "waiting" ? "text-warn" : "text-ink")}>{label}</span>
          </span>
          {times.map((time, i) => (
            <span key={i} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              {i > 0 ? <Dot /> : null}
              {time}
            </span>
          ))}
        </span>
        {fact || diff ? (
          <span className="ml-auto flex min-w-0 items-center gap-2">
            {fact ? <span className={cn("truncate", toneClass(fact.tone))} title={fact.text}>{fact.text}</span> : null}
            {diff ? (
              <button type="button" aria-label="Show changed files" onClick={onFiles} className={cn("-mx-1 flex h-[18px] cursor-pointer items-center rounded-[5px] px-1 hover:bg-wash", focusRing)} {...tip("Show changed files", { side: "bottom" })}>
                <LineChangeCounts additions={additions} deletions={deletions} />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
    </div>
  );
});

const TABS: { id: MemberTab; label: string; icon: string }[] = [
  { id: "activity", label: "Activity", icon: "list.bullet" },
  { id: "task", label: "Task", icon: "text.lines" },
  { id: "files", label: "Files", icon: "pane.files" },
];

export const MemberTabs = memo(function MemberTabs({ tab, files, onTab }: { tab: MemberTab; files: number; onTab: (tab: MemberTab) => void }) {
  const [ref, box] = useSlidingHighlight(tab, String(files));
  const tabs = files ? TABS : TABS.slice(0, 2);
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = (tabs.findIndex((t) => t.id === tab) + step + tabs.length) % tabs.length;
    onTab(tabs[at].id);
    ref.current?.querySelectorAll<HTMLElement>("[role=tab]")[at]?.focus();
  };
  return (
    <div ref={ref} role="tablist" aria-label="Member details" className="member-tabs" onKeyDown={move}>
      {box ? <span aria-hidden className="story-glide" style={{ width: box.width, transform: `translateX(${box.x}px)` }} /> : null}
      {tabs.map((t) => {
        const on = t.id === tab;
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1} data-on={on ? "" : undefined} onClick={() => onTab(t.id)} className={cn("member-tab", focusRing)}>
            <Symbol name={t.icon} className="size-3 shrink-0" />
            {t.label}
            {t.id === "files" ? <span className="text-[11px] font-normal text-muted tabular-nums">{files}</span> : null}
          </button>
        );
      })}
    </div>
  );
});
