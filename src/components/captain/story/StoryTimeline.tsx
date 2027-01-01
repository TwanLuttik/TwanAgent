import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useMore } from "../../../hooks/useStoryPane";
import { useTeamSummary, type SummaryWant } from "../../../hooks/useTeamSummary";
import { calmMotion } from "../../../lib/captain-link";
import { isActive, opensItself, searchStories, storyDays, type StoryView } from "../../../lib/captain-story-view";
import { Quiet } from "../FeedBits";
import { BriefCtx, DayHead, Empty } from "./StoryBits";
import { StoryEvent } from "./StoryEvent";

const PAGE = 20;

/** Arrow keys walk the timeline. */
export function walk(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.metaKey || event.ctrlKey || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const here = event.target as HTMLElement;
  if (!here.hasAttribute("data-nav")) return;
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-nav]")].filter((el) => !el.closest("[inert]"));
  const at = all.indexOf(here);
  const to = event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : at + (event.key === "ArrowDown" ? 1 : -1);
  const next = all[to];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

function wanted(views: readonly StoryView[]): SummaryWant[] {
  const seen = new Map<string, string>();
  // Newest first, so the first mark met is the member's latest run.
  for (const view of views)
    for (let i = view.entries.length - 1; i >= 0; i--) {
      const e = view.entries[i];
      if (e.kind !== "member" || !e.id || seen.has(e.id) || isActive(e.state)) continue;
      seen.set(e.id, `${e.key}:${e.state}`);
    }
  return [...seen].map(([id, mark]) => ({ id, mark }));
}

export type Target = { key: string; n: number } | null;

export const StoryTimeline = memo(function StoryTimeline({ chatId, home, views, query, summaries, target, scroller }: { chatId: string; home: string; views: StoryView[]; query: string; summaries: boolean; target: Target; scroller: RefObject<HTMLElement | null> }) {
  const searching = Boolean(query.trim());
  const found = useMemo(() => (searching ? searchStories(views, query) : views), [views, query, searching]);
  const { count, more, end } = useMore(PAGE, query);
  const shown = useMemo(() => found.slice(0, count), [found, count]);
  const days = useMemo(() => storyDays(shown), [shown]);
  const want = useMemo(() => wanted(shown), [shown]);
  const briefs = useTeamSummary(chatId, home, summaries, want);
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const toggle = useCallback((key: string, open: boolean) => setChosen((c) => ({ ...c, [key]: open })), []);
  const newest = views.find((v) => !v.active)?.key;

  const reached = useRef<Target>(null);
  useEffect(() => {
    // Effects run again when the pane comes back from behind a member's page.
    if (!target || reached.current === target) return;
    const at = found.findIndex((v) => v.key === target.key);
    if (at < 0) return;
    if (at >= count) more(at + PAGE);
    const frame = requestAnimationFrame(() => {
      reached.current = target;
      const el = scroller.current?.querySelector<HTMLElement>(`[data-story="${CSS.escape(target.key)}"]`);
      el?.scrollIntoView({ behavior: calmMotion() ? "auto" : "smooth", block: "start" });
      el?.querySelector<HTMLElement>("[data-nav]")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
    // Only a new pick scrolls.
  }, [target]);

  if (!views.length) return <Empty icon="team.members" title="No one is on the team yet" text="Ask the captain to send a scout, a builder, a tester, or a reviewer." />;
  if (!found.length) return <Empty icon="magnifyingglass" title="No matching work" text="Try a member, a role, or a word from a report." />;
  return (
    <BriefCtx value={briefs}>
      <div onKeyDown={walk}>
        {days.map((day, d) => (
          <section key={day.key} aria-label={day.label || "In progress"}>
            {day.label && !(d === 0 && day.label === "Today") ? <DayHead>{day.label}</DayHead> : null}
            <ol className="m-0 list-none p-0">
              {day.stories.map((view, i) => {
                const pick = chosen[view.key];
                const open = pick ?? (searching ? found.length <= 6 || view.active : opensItself(view, view.key === newest));
                return <StoryEvent key={view.key} view={view} open={open} chosen={pick !== undefined || searching} last={i === day.stories.length - 1} onToggle={toggle} />;
              })}
            </ol>
          </section>
        ))}
        {found.length > count ? (
          <div ref={end} className="flex justify-center py-2">
            <Quiet onClick={() => more()}>Show earlier work</Quiet>
          </div>
        ) : null}
      </div>
    </BriefCtx>
  );
});
