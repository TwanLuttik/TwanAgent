import { Fragment, useMemo, useState, type ReactNode } from "react";
import { memoryGroups, memorySources, routineAgenda } from "../../../lib/captain-agenda";
import type { CaptainDetail, CaptainRoutine } from "../../../lib/captain-settings";
import { matches, searchStories, searchWords, type StoryView } from "../../../lib/captain-story-view";
import type { FeedItem } from "../../../lib/captain-timeline";
import { draftOf, RoutineEditor, type RoutineDraft } from "../../CaptainSettingsPanels";
import { MemoryList } from "./MemoryTimeline";
import { AgendaList, useLiveMacros } from "./RoutineAgenda";
import { Empty } from "./StoryBits";
import { PANE_VIEWS, type PaneView } from "./StoryDock";

/** Results from every tab, the open one first. */
export function StorySearch({ chatId, query, detail, first, views, items, team }: { chatId: string; query: string; detail: CaptainDetail | null; first: PaneView; views: StoryView[]; items: FeedItem[]; team: ReactNode }) {
  const [draft, setDraft] = useState<RoutineDraft | null>(null);
  const macros = useLiveMacros();
  const sources = useMemo(() => memorySources(items), [items]);
  const edit = useMemo(() => (row: CaptainRoutine) => setDraft(draftOf(row)), []);
  const found = useMemo<Record<PaneView, number>>(() => {
    const a = routineAgenda(detail?.routines ?? [], query);
    const words = searchWords(query);
    return {
      team: searchStories(views, query).length,
      routines: detail ? a.days.reduce((n, d) => n + d.rows.length, 0) + a.watching.length + a.paused.length + a.finished.length + macros.filter((m) => matches(words, m.name, "macro")).length : 0,
      memory: memoryGroups(detail?.memories ?? [], query).reduce((n, g) => n + g.rows.length, 0),
    };
  }, [views, detail, query, macros]);

  if (draft) return <div className="story-body"><RoutineEditor id={chatId} initial={draft} onClose={() => setDraft(null)} /></div>;
  const order = [first, ...PANE_VIEWS.map((v) => v.id).filter((v) => v !== first)].filter((v) => found[v]);
  if (!order.length) return <div role="status"><Empty icon="magnifyingglass" title="Nothing found" text={`No results for “${query}”.`} /></div>;
  return (
    <div className="story-body">
      <p role="status" className="sr-only">{order.map((v) => `${found[v]} in ${v}`).join(", ")}</p>
      {order.map((v) => (
        <Fragment key={v}>
          <section className="mb-5" aria-label={v}>
            {detail ? (
              <h2 className="m-0 mb-2.5 flex items-baseline gap-1.5 text-[13px] font-semibold text-ink">
                {PANE_VIEWS.find((p) => p.id === v)!.label}
                <span className="text-[12px] font-normal text-muted tabular-nums">{found[v]}</span>
              </h2>
            ) : null}
            {v === "team" ? team : v === "routines" ? <AgendaList id={chatId} routines={detail!.routines} query={query} onEdit={edit} macros={macros} /> : <MemoryList id={chatId} memories={detail!.memories} sources={sources} query={query} />}
          </section>
        </Fragment>
      ))}
    </div>
  );
}
