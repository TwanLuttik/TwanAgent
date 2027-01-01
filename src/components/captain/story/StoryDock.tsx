import { memo, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useSlidingHighlight } from "../../../hooks/useSlidingHighlight";
import { cn } from "../../../lib/cn";
import { tip } from "../../../lib/tooltip";
import { Symbol } from "../../Symbol";
import { focusRing } from "../../ui/styles";

export type PaneView = "team" | "routines" | "memory";

export const PANE_VIEWS: { id: PaneView; label: string; icon: string }[] = [
  { id: "team", label: "Team", icon: "team.members" },
  { id: "routines", label: "Routines", icon: "clock" },
  { id: "memory", label: "Memory", icon: "brain" },
];

/** `null` is closed. */
export type Search = string | null;

export const StoryDock = memo(function StoryDock({ view, tabs, alert, search, onView, onSearch, children }: { view: PaneView; tabs: boolean; /** Something on the team needs the user. */ alert: "" | "warn" | "live"; search: Search; onView: (view: PaneView) => void; onSearch: (next: Search) => void; children?: ReactNode }) {
  const [back, setBack] = useState(false);
  return (
    <div className="story-dockwrap">
      {children}
      {search === null ? (
        <Tabs view={view} tabs={tabs} alert={alert} back={back} onView={onView} onSearch={() => onSearch("")} />
      ) : (
        <Field value={search} tabs={tabs} onChange={onSearch} onClose={() => { setBack(true); onSearch(null); }} />
      )}
    </div>
  );
});

function Tabs({ view, tabs, alert, back, onView, onSearch }: { view: PaneView; tabs: boolean; alert: "" | "warn" | "live"; back: boolean; onView: (view: PaneView) => void; onSearch: () => void }) {
  const [ref, box] = useSlidingHighlight(view, String(tabs));
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (back) opener.current?.focus();
  }, [back]);
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = (PANE_VIEWS.findIndex((v) => v.id === view) + step + PANE_VIEWS.length) % PANE_VIEWS.length;
    onView(PANE_VIEWS[at].id);
    ref.current?.querySelectorAll<HTMLElement>("[role=tab]")[at]?.focus();
  };
  return (
    <div className="story-dock story-glass" data-back={back ? "" : undefined}>
      {tabs ? (
        <>
          <div ref={ref} role="tablist" aria-label="Captain panel" className="relative flex min-w-0 items-center gap-0.5" onKeyDown={move}>
            {box ? <span aria-hidden className="story-glide top-0!" style={{ width: box.width, transform: `translateX(${box.x}px)` }} /> : null}
            {PANE_VIEWS.map((v) => {
              const on = v.id === view;
              const dot = v.id === "team" && !on ? alert : "";
              return (
                <button key={v.id} type="button" role="tab" aria-selected={on} aria-label={dot === "warn" ? `${v.label}, needs you` : v.label} tabIndex={on ? 0 : -1} data-on={on ? "" : undefined} onClick={() => onView(v.id)} className={cn("story-tab", focusRing)} {...tip(on ? undefined : v.label, { side: "top" })}>
                  <Symbol name={v.icon} className="size-3.5 shrink-0" />
                  <span className="story-tab-label">{v.label}</span>
                  {dot ? <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot === "warn" ? "bg-warn" : "bg-accent")} /> : null}
                </button>
              );
            })}
          </div>
          <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-ink/12" />
        </>
      ) : null}
      <button ref={opener} type="button" aria-label="Search" onClick={onSearch} className={cn("story-tab", focusRing)} {...tip("Search", { keys: "/", side: "top" })}>
        <Symbol name="magnifyingglass" className="size-3.5 shrink-0" />
        {tabs ? null : "Search"}
      </button>
    </div>
  );
}

function Field({ value, tabs, onChange, onClose: close }: { value: string; tabs: boolean; onChange: (next: Search) => void; onClose: () => void }) {
  const label = tabs ? "Search team, routines, and memory" : "Search the team";
  return (
    <div role="search" className="story-dock story-glass overflow-hidden pl-3" data-search="">
      <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-muted" />
      <input
        autoFocus
        type="search"
        aria-label={label}
        placeholder={tabs ? "Search everything…" : "Search the team…"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          } else if (e.key === "ArrowDown" || e.key === "Enter") {
            const first = e.currentTarget.closest(".story-pane")?.querySelector<HTMLElement>("[data-nav]");
            if (first) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
        className="h-[30px] min-w-0 flex-1 bg-transparent px-1.5 text-[13px] text-ink outline-none placeholder:text-muted"
      />
      <button type="button" aria-label="Close search" onClick={close} className={cn("story-tab shrink-0", focusRing)} {...tip("Close search", { keys: "Esc", side: "top" })}>
        <Symbol name="xmark" className="size-3 shrink-0" />
      </button>
    </div>
  );
}
