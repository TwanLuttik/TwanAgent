import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { useMacroSelect } from "../../../hooks/useMacros";
import { useShared } from "../../../hooks/useCaptainSelect";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { useFold, useNow } from "../../../hooks/useStoryPane";
import { cadence, routineAgenda, routineFinished, routineState, untilLabel } from "../../../lib/captain-agenda";
import { isLive, runFocus, runProgress, type MacroRun } from "../../../lib/captain-macros";
import type { CaptainProfile } from "../../../lib/captain-profile";
import { isEventTrigger, isOnceTrigger, triggerLabel, type CaptainRoutine } from "../../../lib/captain-settings";
import { shareRows } from "../../../lib/captain-share";
import { matches, searchWords } from "../../../lib/captain-story-view";
import { count } from "../../../lib/captain-summary";
import { deleteCaptainRoutine, runCaptainRoutine, saveCaptainRoutine } from "../../../lib/captain-store";
import { cn } from "../../../lib/cn";
import { formatMessageTime } from "../../../lib/relative-time";
import { draftOf, RoutineEditor, type RoutineDraft } from "../../CaptainSettingsPanels";
import { RunningElapsed } from "../../RunningElapsed";
import { Symbol } from "../../Symbol";
import { Spinner } from "../../ui/spinner";
import { focusRing } from "../../ui/styles";
import { Switch } from "../../ui/switch";
import { Chevron, FeedError, Quiet, useFeedAction } from "../FeedBits";
import { MacroGlyph, MacroTrack } from "../MacroBits";
import { MemberIcon } from "../MemberBits";
import { DayHead, Empty, FoldBox, Pill, toneClass, useStory } from "./StoryBits";
import { SlimHero } from "./StoryHero";
import { walk } from "./StoryTimeline";

export type Head = { profile: CaptainProfile; working: boolean; onSettings: () => void };

const clock = (ms: number) => (ms ? formatMessageTime(new Date(ms).toISOString()) : "");
const shareRuns = (a: MacroRun[], b: MacroRun[]) => shareRows(a, b, (r) => r.id);

export function useLiveMacros(): MacroRun[] {
  const { scope, chatId } = useStory();
  const runs = useMacroSelect(scope, (board) => board.runs);
  return useShared(useMemo(() => runs.filter((r) => r.captain_id === chatId && isLive(r)), [runs, chatId]), shareRuns);
}

function Slot({ time, children }: { time: ReactNode; children: ReactNode }) {
  return (
    <li className="story-slot">
      <div className="story-time" data-icon={typeof time === "string" ? undefined : ""}>{time}</div>
      {children}
    </li>
  );
}

type CardProps = { row: CaptainRoutine; now: number; next?: boolean; busy: boolean; onToggle: (row: CaptainRoutine) => void; onRun: (row: CaptainRoutine) => void; onEdit: (row: CaptainRoutine) => void; onDelete: (row: CaptainRoutine) => void };

const Card = memo(function Card({ row, now, next, busy, onToggle, onRun, onEdit, onDelete }: CardProps) {
  const [open, setOpen] = useState(false);
  const fold = useFold(open);
  const finished = routineFinished(row);
  const state = routineState(row, now);
  const soon = next ? untilLabel(row.next_run, now) : "";
  const event = isEventTrigger(row.trigger);
  const when = row.enabled ? cadence(row.trigger) : isOnceTrigger(row.trigger) && !event ? "One-time follow-up" : triggerLabel(row.trigger);
  const tone = state?.tone === "err" ? "err" : state?.tone === "warn" ? "warn" : next || state?.tone === "live" ? "next" : undefined;
  const facts: ReactNode[] = [<span key="w">{when}</span>];
  if (soon) facts.push(<span key="s" className="story-accent">{soon}</span>);
  if (state && !(soon && state.tone !== "err" && state.tone !== "live" && state.tone !== "warn")) {
    const fact = <span key="t" className={toneClass(state.tone)}>{state.text}</span>;
    // Trouble leads, so a narrow pane doesn't cut it off.
    if (state.tone === "err" || state.tone === "warn") facts.unshift(fact);
    else facts.push(fact);
  }
  else if (finished && !state) facts.push(<span key="d">Done</span>);
  return (
    <div className="story-card" data-tone={tone}>
      <div className="flex items-center gap-2.5">
        <button type="button" data-nav="" aria-expanded={open} onClick={() => setOpen(!open)} className="story-hit min-w-0 flex-1 cursor-pointer text-left">
          <span className={cn("block truncate text-[13px] leading-[18px] font-medium", row.enabled ? "text-ink" : "text-ink/70")}>{row.title}</span>
          <span className={cn("block text-[12px] leading-[17px] text-muted", open ? "" : "line-clamp-2 @[22.5rem]/story:line-clamp-1")}>
            {facts.map((f, i) => <span key={i}>{i ? " · " : ""}{f}</span>)}
          </span>
        </button>
        {finished ? null : (
          <button type="button" role="switch" aria-checked={row.enabled} aria-label={row.title} disabled={busy} onClick={() => onToggle(row)} className={cn("story-above flex shrink-0 cursor-pointer rounded-full", focusRing)}>
            <Switch on={row.enabled} />
          </button>
        )}
      </div>
      <FoldBox fold={fold}>
        <div className="story-above pt-2">
          {row.prompt ? <p className="m-0 max-h-48 overflow-auto text-[12px] leading-relaxed break-words whitespace-pre-wrap text-ink/75">{row.prompt}</p> : null}
          <p className="m-0 mt-1.5 text-[11.5px] text-muted">
            {[triggerLabel(row.trigger), state?.text, row.quiet ? "Speaks up only when needed" : ""].filter(Boolean).join(" · ")}
          </p>
          <div className="mt-2 -mr-1.5 flex items-center gap-0.5">
            <Pill icon="play" disabled={busy} onClick={() => onRun(row)}>Run now</Pill>
            <span className="flex-1" />
            <MemberIcon icon="pencil" label="Edit routine" side="top" onClick={() => onEdit(row)} />
            <MemberIcon icon="trash" label="Delete routine" side="top" disabled={busy} className="hover:text-err!" onClick={() => onDelete(row)} />
          </div>
        </div>
      </FoldBox>
    </div>
  );
});

function Group({ label, rows, forced, children }: { label: string; rows: number; forced: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const shown = open || forced;
  const fold = useFold(shown);
  if (!rows) return null;
  return (
    <div className="mt-1 mb-2">
      <Quiet expanded={shown} onClick={() => setOpen(!shown)} className="-ml-1.5 font-normal! @[22.5rem]/story:ml-[58px]">
        <Chevron open={shown} />
        {label}
      </Quiet>
      <FoldBox fold={fold}><ul className="m-0 list-none p-0 pt-2">{children}</ul></FoldBox>
    </div>
  );
}

function LiveMacro({ run }: { run: MacroRun }) {
  const { jump } = useStory();
  const { at, total } = runProgress(run);
  const waiting = run.status === "waiting";
  return (
    <Slot time={waiting ? <MacroGlyph status="waiting" /> : <Spinner className="size-3.5 text-accent" />}>
      <div className="story-card" data-tone={waiting ? "warn" : undefined}>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <button type="button" data-nav="" disabled={!jump} title="Show in chat" onClick={() => jump?.(`m:${run.id}`)} className="story-hit min-w-0 flex-1 cursor-pointer truncate text-left text-[13px] font-medium text-ink disabled:cursor-default">
            {run.name}
          </button>
          <span className={cn("shrink-0 text-[11.5px] tabular-nums", waiting ? "text-warn" : "text-muted")}>
            {waiting ? "Needs approval" : <>Step {Math.min(at + 1, total)} of {total} · <RunningElapsed startedAt={run.started_at} className="" /></>}
          </span>
        </div>
        <div className="truncate text-[12px] text-muted">{runFocus(run).title}</div>
        <div className="mt-2"><MacroTrack steps={run.steps} status={run.status} label={run.name} /></div>
      </div>
    </Slot>
  );
}

const LIST = "m-0 list-none p-0";

/** Routines in the order they come up. */
export function AgendaList({ id, routines, query = "", onEdit, macros }: { id: string; routines: CaptainRoutine[]; query?: string; onEdit: (row: CaptainRoutine) => void; macros: MacroRun[] }) {
  const now = useNow(30_000);
  const agenda = useMemo(() => routineAgenda(routines, query, now), [routines, query, now]);
  const { busy, error, run } = useFeedAction();
  const words = searchWords(query);
  const live = macros.filter((m) => matches(words, m.name, "macro"));
  const act = {
    onToggle: useStableCallback((row: CaptainRoutine) => void run(() => saveCaptainRoutine(id, { ...row, enabled: !row.enabled }))),
    onRun: useStableCallback((row: CaptainRoutine) => void run(() => runCaptainRoutine(id, row.id))),
    onDelete: useStableCallback((row: CaptainRoutine) => void run(() => deleteCaptainRoutine(id, row.id))),
  };
  const card = (row: CaptainRoutine) => <Card row={row} now={now} next={row.id === agenda.next} busy={busy} onEdit={onEdit} {...act} />;
  const icon = (row: CaptainRoutine) => <Symbol name={isEventTrigger(row.trigger) ? "bolt" : "clock"} className={cn("size-3.5", routineState(row, now)?.tone === "err" && "text-err")} />;
  const rest = (rows: CaptainRoutine[]) => rows.map((row) => <Slot key={row.id} time={icon(row)}>{card(row)}</Slot>);
  const forced = words.length > 0 || (!agenda.days.length && !agenda.watching.length);
  return (
    <div onKeyDown={walk}>
      <FeedError text={error} className="mb-2" />
      {agenda.days.map((day) => (
        <section key={day.key} className="mb-3.5">
          <DayHead>{day.label}</DayHead>
          <ul className={LIST}>
            {day.rows.map((r) => (
              <Slot key={r.key} time={clock(r.at) || icon(r.routine)}>
                {r.repeat ? (
                  <div className="story-card" data-tone="ghost">
                    <div className="truncate text-[13px] text-ink/60">{r.routine.title}</div>
                    <div className="truncate text-[12px] text-muted">Repeats {cadence(r.routine.trigger).toLowerCase()}</div>
                  </div>
                ) : card(r.routine)}
              </Slot>
            ))}
          </ul>
        </section>
      ))}
      {agenda.watching.length ? (
        <section className="mb-3">
          <DayHead>Watching for</DayHead>
          <ul className={LIST}>{rest(agenda.watching)}</ul>
        </section>
      ) : null}
      <Group label={count(agenda.paused.length, "paused routine")} rows={agenda.paused.length} forced={forced}>{rest(agenda.paused)}</Group>
      <Group label={count(agenda.finished.length, "finished follow-up")} rows={agenda.finished.length} forced={words.length > 0}>{rest(agenda.finished)}</Group>
      {live.length ? (
        <section className="mt-3.5">
          <DayHead>{live.length === 1 ? "Macro running" : "Macros running"}</DayHead>
          <ul className={LIST}>{live.map((m) => <LiveMacro key={m.id} run={m} />)}</ul>
        </section>
      ) : null}
    </div>
  );
}

export const RoutineAgenda = memo(function RoutineAgenda({ id, routines, remote, head, dock }: { id: string; routines: CaptainRoutine[]; remote: boolean; head: Head; dock: ReactNode }) {
  const [draft, setDraft] = useState<RoutineDraft | null>(null);
  const macros = useLiveMacros();
  const edit = useCallback((row: CaptainRoutine) => setDraft(draftOf(row)), []);
  const create = <Pill solid icon="plus" title="New routine" onClick={() => setDraft(draftOf())}><span>New<span className="@max-[16rem]/story:hidden"> routine</span></span></Pill>;
  const note = remote ? "Routines keep running on the server while this app is closed." : "Routines run while TwanAgent is open.";
  if (draft)
    return (
      <>
        <div className="story-view min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-20">
          <div className="story-body pt-3"><RoutineEditor id={id} initial={draft} onClose={() => setDraft(null)} /></div>
        </div>
        {dock}
      </>
    );
  return (
    <>
      <div role="tabpanel" aria-label="Routines" className="story-view min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-20">
        <div className="story-glow"><SlimHero {...head}>{routines.length ? create : null}</SlimHero></div>
        <div className="story-body pt-1">
          {routines.length ? null : <Empty icon="clock" title="No routines yet" text={`Schedule regular work or react to events. You can also ask for a routine in chat. ${note}`}>{create}</Empty>}
          <AgendaList id={id} routines={routines} onEdit={edit} macros={macros} />
          {routines.length ? <p className="m-0 mt-4 text-[11.5px] leading-relaxed text-muted">{note}</p> : null}
        </div>
      </div>
      {dock}
    </>
  );
});
