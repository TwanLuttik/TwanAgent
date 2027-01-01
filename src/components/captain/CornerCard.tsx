import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cornerOpen, useCorner, useCornerPlacement, type CornerLink, type CornerState } from "../../hooks/useCornerCard";
import { CORNER_EDGE, CORNER_TOP } from "../../lib/captain-corner";
import { cn } from "../../lib/cn";
import { DockGroupCtx, type DockGroup } from "../DockShell";
import "./corner-card.css";

const fitOf = (s: CornerState) => s.fit;
const dockOf = (s: CornerState) => s.dock;
const activeOf = (s: CornerState) => s.active;

/**
 * One floating card in the top-right corner of a captain chat. The docks passed in
 * share its first row, and `ProgressWidget` fills in the work under way.
 * Sits beside the `.chat-scroll` it makes room in.
 */
export function CornerCard({ link, children }: { link: CornerLink; children?: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const tight = useCornerPlacement(link, host, bar);
  const fit = useCorner(link, fitOf);
  const dock = useCorner(link, dockOf);
  const open = useCorner(link, cornerOpen);
  const active = useCorner(link, activeOf);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);

  const onOpen = useCallback((id: string) => link.set({ dock: id, peek: false }), [link]);
  const toggleRef = useCallback((el: HTMLDivElement | null) => link.set({ toggle: el }), [link]);
  const bodyRef = useCallback((el: HTMLDivElement | null) => link.set({ body: el }), [link]);
  const group = useMemo<DockGroup>(() => ({ open: dock, slot: panel, tight, onOpen }), [dock, panel, tight, onOpen]);

  const floating = fit === "compact" && open;
  const passing = Boolean(dock) || floating;
  useEffect(() => {
    if (!passing) return;
    const close = () => link.set({ dock: "", peek: false });
    const away = (event: PointerEvent) => {
      // A dialog opened from a panel lives outside the card.
      if (host.current?.contains(event.target as Node) || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !link.read().peek) return;
      close();
      link.read().toggle?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key);
    };
  }, [passing, link]);

  const full = fit === "full" && open;
  return (
    <div ref={host} className="corner-host pointer-events-none absolute z-20" style={{ top: CORNER_TOP, right: CORNER_EDGE }}>
      <section aria-label="Tools and progress" data-shape={dock ? "panel" : full ? "full" : "bar"} className="corner-card pointer-events-auto relative flex max-w-full flex-col">
        <div ref={bar} data-tight={tight ? "" : undefined} className="flex h-8 shrink-0 items-center gap-0.5 p-1">
          {children ? (
            <DockGroupCtx.Provider value={group}>
              <div className="flex shrink-0 items-center gap-0.5">{children}</div>
            </DockGroupCtx.Provider>
          ) : null}
          {children && active ? <span aria-hidden className={cn("mx-1 h-3.5 w-px shrink-0 bg-ink/10", full && "invisible")} /> : null}
          <div ref={toggleRef} className={cn("flex min-w-0 items-center", !children && full ? "flex-1 *:flex-1 *:justify-between" : "ml-auto")} />
        </div>
        <div ref={setPanel} className="overflow-hidden rounded-b-[12px] empty:hidden" />
        <div
          ref={bodyRef}
          hidden={!open || Boolean(dock)}
          data-float={floating ? "" : undefined}
          role={floating ? "dialog" : "group"}
          aria-label="Progress"
          className={cn("corner-body flex flex-col overflow-hidden", floating ? "corner-card channel-enter" : "border-t border-ink/[0.08]")}
        />
      </section>
    </div>
  );
}
