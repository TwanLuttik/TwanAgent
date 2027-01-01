import { memo, useContext, useMemo, useRef, type CSSProperties } from "react";
import { useFold } from "../../../hooks/useStoryPane";
import { plainPreview } from "../../../lib/captain-member";
import { continuePlanText } from "../../../lib/captain-progress";
import type { StorySource } from "../../../lib/captain-story";
import { storyFill, storyMeta, storyRows, type EntryView, type StoryView } from "../../../lib/captain-story-view";
import { briefFor, headline, totals, type MemberBrief } from "../../../lib/captain-summary";
import { cn } from "../../../lib/cn";
import { formatMessageTime } from "../../../lib/relative-time";
import { tip } from "../../../lib/tooltip";
import { Symbol } from "../../Symbol";
import { LineChangeCounts } from "../../ToolBody";
import { focusRing } from "../../ui/styles";
import { Quiet, useLatch } from "../FeedBits";
import { PlanBar } from "../PlanCard";
import { BriefCtx, FoldBox, MarkStack, stagger, toneClass, useStory } from "./StoryBits";
import { ChildRow, MacroRow, MemberRow, StepRow } from "./StoryRows";

const SOURCE: Partial<Record<StorySource, [string, string]>> = {
  routine: ["clock", "Routine"],
  handoff: ["arrow.turn.down.right", "Handoff"],
  brief: ["person", "Job from another captain"],
};

export function storyTotals(entries: readonly EntryView[], briefs: ReadonlyMap<string, MemberBrief>) {
  return totals(entries.map((e) => (e.kind === "member" && briefs.has(e.id) ? briefFor(e.run, briefs.get(e.id)!.runs) : null)));
}

const Summary = memo(function Summary({ view }: { view: StoryView }) {
  const briefs = useContext(BriefCtx);
  const sum = useMemo(() => storyTotals(view.entries, briefs), [view.entries, briefs]);
  const fact = headline(sum);
  const meta = storyMeta(view);
  const only = view.source === "loose" ? view.entries[0] : null;
  const said = only?.kind === "member" ? plainPreview(only.run.report?.text || only.outside?.preview || "", 140) : only?.kind === "child" ? plainPreview(only.summary || only.task, 140) : "";
  const lead = meta || said;
  // Narrow panes keep the duration and give the rest of the room to the result.
  const brief = fact && view.source !== "loose" && meta.includes(" · ") ? meta.slice(meta.lastIndexOf(" · ") + 3) : "";
  return (
    <span className="mt-1 flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-[11.5px] leading-[18px] text-muted @max-[16.25rem]/story:flex-wrap">
      <MarkStack entries={view.entries} />
      <span className="ml-0.5 min-w-0 truncate">
        {view.failed ? <span className="text-err">{only ? "Failed" : `${view.failed} failed`}{lead ? " · " : ""}</span> : view.stopped && only ? `Stopped${lead ? " · " : ""}` : null}
        {brief ? <><span className="@max-[22rem]/story:hidden">{lead}</span><span className="hidden @max-[22rem]/story:inline">{brief}</span></> : lead}
      </span>
      {fact ? <span className={cn("max-w-[70%] shrink-0 truncate", toneClass(fact.tone))}>{lead || view.failed ? "· " : ""}{fact.text}</span> : null}
      {sum.additions || sum.deletions ? (
        <span className={cn("shrink-0", fact && "hidden @[24rem]/story:flex")}>
          <LineChangeCounts additions={sum.additions} deletions={sum.deletions} />
        </span>
      ) : null}
    </span>
  );
});

function Body({ view, verbose }: { view: StoryView; verbose: boolean }) {
  const act = useStory();
  const [sent, latch] = useLatch(6000);
  const { rows, next, ahead } = useMemo(() => storyRows(view), [view]);
  const plan = view.plan;
  const resume = plan && view.current && !plan.moving && !plan.plan.finished && act.send;
  return (
    <>
      {plan ? <div className="mt-1.5"><PlanBar plan={plan.plan} view={plan} /></div> : null}
      <div className="channel-panel story-cluster" data-compact="">
        {rows.map((row, i) =>
          row.kind === "step" ? (
            <StepRow key={row.key} row={row} index={i} />
          ) : row.entry.kind === "member" ? (
            <MemberRow key={row.key} entry={row.entry} step={row.step} index={i} verbose={verbose} />
          ) : row.entry.kind === "child" ? (
            <ChildRow key={row.key} entry={row.entry} index={i} />
          ) : (
            <MacroRow key={row.key} entry={row.entry} index={i} />
          ),
        )}
        {next ? (
          <div className="story-row flex items-center gap-2 py-[5px]! text-[11.5px] text-muted" style={stagger(rows.length)}>
            <span className="flex w-4 shrink-0 justify-center"><Symbol name="team.todo" className="size-[13px] opacity-50" /></span>
            <span className="min-w-0 flex-1 truncate">Next: {next}</span>
            {ahead > 1 ? <span className="shrink-0 tabular-nums">+{ahead - 1}</span> : null}
          </div>
        ) : null}
        {resume ? (
          <div className="story-row flex items-center justify-between py-1! text-[11.5px] text-muted">
            Paused
            <Quiet disabled={sent} className="-mr-1.5 text-ink/85!" onClick={() => { latch(); act.send!(continuePlanText(plan.plan)); }}>
              <Symbol name="team.resume" className="size-3" />
              Continue
            </Quiet>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** One request on the timeline. */
export const StoryEvent = memo(function StoryEvent({ view, open, chosen, last, onToggle }: { view: StoryView; open: boolean; /** The user opened or closed it. */ chosen: boolean; last: boolean; onToggle: (key: string, open: boolean) => void }) {
  const act = useStory();
  // Finished work lingers a moment before folding itself away.
  const fold = useFold(open, chosen ? 0 : 1800);
  const shown = fold !== "closed" && fold !== "closing";
  const held = useRef(view);
  if (open) held.current = view;
  const body = open ? view : held.current;
  const only = view.source === "loose" && view.entries.length === 1 && !view.active && view.entries[0].kind === "member" ? view.entries[0] : null;
  const waiting = view.entries.some((e) => e.state === "waiting");
  const source = SOURCE[view.source];
  const time = view.at ? formatMessageTime(new Date(view.at).toISOString()) : "";
  const plan = view.plan?.plan;
  const jump = act.jump && view.card ? () => act.jump!(view.card) : undefined;

  return (
    <li
      className="story-event story-reveal-host"
      data-story={view.key}
      data-active={view.active ? "" : undefined}
      data-last={last ? "" : undefined}
      data-tone={waiting ? "warn" : !view.active && view.failed ? "err" : undefined}
      style={view.active ? ({ "--story-fill-to": Math.max(0.06, storyFill(view)) } as CSSProperties) : undefined}
    >
      <span className="story-node" aria-hidden />
      <div className={cn("story-top relative -mx-1.5 -my-1 rounded-[8px] px-1.5 py-1", !shown && "hover:bg-wash")}>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-nav=""
            aria-expanded={only ? undefined : open}
            title={view.asked && view.asked !== view.title ? plainPreview(view.asked, 300) : view.title}
            onClick={() => (only ? act.openMember(only.id) : onToggle(view.key, !open))}
            className="story-hit flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
          >
            {source ? <span className="flex shrink-0 text-muted"><Symbol name={source[0]} className="size-3" /><span className="sr-only">{source[1]}:</span></span> : null}
            <span className={cn("min-w-0 text-[13px] leading-5 text-ink", shown ? "line-clamp-2 font-semibold" : "truncate font-medium")}>{view.title}</span>
          </button>
          <span className="flex shrink-0 items-center justify-end">
            <span className={cn("text-[11.5px] whitespace-nowrap text-muted tabular-nums", jump && "story-swap")}>{shown && plan ? `${plan.done}/${plan.steps.length}` : time}</span>
            {jump ? (
              <button
                type="button"
                aria-label={`Show ${view.title} in chat`}
                {...tip("Show in chat", { side: "top" })}
                onClick={jump}
                className={cn("story-above story-jump story-reveal flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-muted hover:bg-wash hover:text-ink", focusRing)}
              >
                <Symbol name="team.jump" className="size-3" />
              </button>
            ) : null}
          </span>
        </div>
        {shown ? null : <Summary view={view} />}
      </div>
      {only ? null : (
        <FoldBox fold={fold}>
          <Body view={body} verbose={chosen || !body.active} />
        </FoldBox>
      )}
    </li>
  );
});
