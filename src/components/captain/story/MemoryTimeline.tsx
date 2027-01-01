import { memo, useMemo, useState, type ReactNode } from "react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { useMore, useNow } from "../../../hooks/useStoryPane";
import { agoLabel, memoryGroups, memorySources } from "../../../lib/captain-agenda";
import type { CaptainMemory } from "../../../lib/captain-settings";
import { count } from "../../../lib/captain-summary";
import { deleteCaptainMemory, saveCaptainMemory } from "../../../lib/captain-store";
import type { FeedItem } from "../../../lib/captain-timeline";
import { cn } from "../../../lib/cn";
import { Symbol } from "../../Symbol";
import { Button } from "../../ui/button";
import { focusRing } from "../../ui/styles";
import { FeedError, Quiet, useFeedAction } from "../FeedBits";
import { MemberIcon } from "../MemberBits";
import type { Head } from "./RoutineAgenda";
import { DayHead, Empty, useStory } from "./StoryBits";
import { SlimHero } from "./StoryHero";

const MAX = 1000;

const Note = memo(function Note({ row, fresh, now, source, busy, onEdit, onForget }: { row: CaptainMemory; fresh: boolean; now: number; source: string; busy: boolean; onEdit: (row: CaptainMemory) => void; onForget: (row: CaptainMemory) => void }) {
  const { jump } = useStory();
  return (
    <li className="story-note story-reveal-host" data-fresh={fresh ? "" : undefined}>
      <p className="m-0 break-words whitespace-pre-wrap text-ink/80">{row.text}</p>
      <div className="mt-0.5 -mr-1.5 flex min-h-6 flex-wrap items-center gap-x-2.5 text-[11.5px] text-muted">
        {row.updated_at ? <span>{agoLabel(row.updated_at, now)}</span> : null}
        {source && jump ? (
          <button type="button" data-nav="" onClick={() => jump(source)} title="Show in chat" className={cn("story-accent flex cursor-pointer items-center gap-1 rounded-[4px] hover:underline", focusRing)}>
            <Symbol name="team.jump" className="size-3" />
            Learned in chat
          </button>
        ) : null}
        <span className="flex-1" />
        <span className="story-reveal -my-0.5 flex">
          <MemberIcon icon="pencil" label="Edit memory" side="top" className="size-6!" iconClass="size-3" onClick={() => onEdit(row)} />
          <MemberIcon icon="trash" label="Forget" side="top" disabled={busy} className="size-6! hover:text-err!" iconClass="size-3" onClick={() => onForget(row)} />
        </span>
      </div>
    </li>
  );
});

export function MemoryList({ id, memories, sources, query = "" }: { id: string; memories: CaptainMemory[]; sources: ReadonlyMap<string, string>; query?: string }) {
  const now = useNow();
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const { busy, error, run } = useFeedAction();
  const groups = useMemo(() => memoryGroups(memories, query, editing?.id, now), [memories, query, editing?.id, now]);
  const { count: limit, more, end } = useMore(40, query);
  const edit = useStableCallback((row: CaptainMemory) => setEditing({ id: row.id, text: row.text }));
  const forget = useStableCallback((row: CaptainMemory) => void run(() => deleteCaptainMemory(id, row.id)));
  const keep = async () => {
    if (!editing?.text.trim() || busy) return;
    if (await run(() => saveCaptainMemory(id, editing.text, editing.id))) setEditing(null);
  };
  let left = limit;
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  return (
    <div>
      {editing ? null : <FeedError text={error} className="mb-2" />}
      {groups.map((g) => {
        const rows = g.rows.slice(0, Math.max(0, left));
        left -= rows.length;
        if (!rows.length) return null;
        return (
          <section key={g.key} className="mb-2">
            <DayHead>{g.label}</DayHead>
            <ol className="m-0 list-none p-0">
              {rows.map((row) =>
                editing?.id === row.id ? (
                  <li key={row.id} className="story-note" data-fresh="">
                    <textarea
                      aria-label="Edit memory"
                      autoFocus
                      rows={3}
                      maxLength={MAX}
                      value={editing.text}
                      className="block w-full resize-y rounded-[10px] bg-ink/[0.05] px-3 py-2 text-[13px] leading-relaxed text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
                      onChange={(e) => setEditing({ id: row.id, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void keep();
                        else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditing(null);
                        }
                      }}
                    />
                    <FeedError text={error} className="mt-1.5" />
                    <div className="mt-2 flex justify-end gap-2">
                      <Button size="sm" variant="toolbar" onClick={() => setEditing(null)}>Cancel</Button>
                      <Button size="sm" variant="primary" disabled={busy || !editing.text.trim()} onClick={() => void keep()}>Save</Button>
                    </div>
                  </li>
                ) : (
                  <Note key={row.id} row={row} fresh={g.fresh} now={now} source={sources.get(row.id) ?? ""} busy={busy} onEdit={edit} onForget={forget} />
                ),
              )}
            </ol>
          </section>
        );
      })}
      {total > limit ? <div ref={end} className="flex justify-center"><Quiet onClick={() => more()}>Show earlier memories</Quiet></div> : null}
    </div>
  );
}

function Composer({ id, name }: { id: string; name: string }) {
  const [draft, setDraft] = useState("");
  const { busy, error, run } = useFeedAction();
  const ready = Boolean(draft.trim()) && !busy;
  const add = async () => {
    if (ready && (await run(() => saveCaptainMemory(id, draft)))) setDraft("");
  };
  return (
    <div className="w-full max-w-[520px]">
      <FeedError text={error} className="mb-1.5 px-3" />
      <div className="story-glass flex items-end gap-2 rounded-[20px] py-1.5 pr-1.5 pl-4 focus-within:ring-2 focus-within:ring-accent/30">
        <textarea
          aria-label="New memory"
          rows={Math.min(5, Math.max(draft.split("\n").length, Math.ceil(draft.length / 48)))}
          maxLength={MAX}
          value={draft}
          placeholder={`Tell ${name} something to remember…`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void add();
            }
          }}
          className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-ink outline-none placeholder:truncate placeholder:text-ink/55"
        />
        <button type="button" aria-label="Remember" title="Remember" disabled={!ready} onClick={() => void add()} className={cn("flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-canvas transition-opacity hover:opacity-85 disabled:cursor-default disabled:opacity-35", focusRing)}>
          <Symbol name="arrow.up" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

export const MemoryTimeline = memo(function MemoryTimeline({ id, memories, items, head, dock }: { id: string; memories: CaptainMemory[]; items: FeedItem[]; head: Head; dock: (extra: ReactNode) => ReactNode }) {
  const sources = useMemo(() => memorySources(items), [items]);
  const name = head.profile.name.trim() || "this captain";
  return (
    <>
      <div role="tabpanel" aria-label="Memory" className="story-view min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-32">
        <div className="story-glow">
          <SlimHero {...head}>
            {memories.length ? <span className="shrink-0 text-[12px] text-ink/60 tabular-nums">{count(memories.length, "thing")}<span className="@max-[17rem]/story:hidden"> remembered</span></span> : null}
          </SlimHero>
        </div>
        <div className="story-body pt-1">
          {memories.length ? <MemoryList id={id} memories={memories} sources={sources} /> : <Empty icon="brain" title="No memories yet" text="This captain saves lasting notes on its own as it works. You can add your own below." />}
        </div>
      </div>
      {dock(<Composer id={id} name={name} />)}
    </>
  );
});
