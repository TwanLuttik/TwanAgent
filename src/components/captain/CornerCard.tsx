import { motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cornerOpen, useCorner, useCornerPlacement, type CornerLink, type CornerState } from "../../hooks/useCornerCard";
import { useCornerSize, useLeaving } from "../../hooks/useCornerMotion";
import { CORNER_EDGE, CORNER_TOP } from "../../lib/captain-corner";
import { CORNER_EASE, CORNER_FADE, CORNER_MOVE, type CornerShape } from "../../lib/captain-corner-motion";
import { cn } from "../../lib/cn";
import { DockGroupCtx, type DockGroup } from "../DockShell";
import "./corner-card.css";

const fitOf = (s: CornerState) => s.fit;
const dockOf = (s: CornerState) => s.dock;
const activeOf = (s: CornerState) => s.active;

const MOVE = { duration: CORNER_MOVE, ease: CORNER_EASE };
const FADE = { duration: CORNER_FADE, ease: CORNER_EASE };
const AT_ONCE = { duration: 0 };

/**
 * One floating card in the top-right corner of a captain chat. The docks passed in
 * share its first row, and `ProgressWidget` fills in the work under way.
 * Sits beside the `.chat-scroll` it makes room in.
 */
export function CornerCard({ link, children, chat = "" }: { link: CornerLink; children?: ReactNode; chat?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const lower = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const seen = useRef(chat);
  if (seen.current !== chat) {
    seen.current = chat;
    // A new chat gets its id a frame late. Hold still through both.
    link.settle();
  }
  const tight = useCornerPlacement(link, host, bar);
  const fit = useCorner(link, fitOf);
  const dock = useCorner(link, dockOf);
  const open = useCorner(link, cornerOpen);
  const active = useCorner(link, activeOf);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);

  const onOpen = useCallback(
    (id: string) => {
      link.wake();
      link.set({ dock: id, peek: false });
    },
    [link],
  );
  const toggleRef = useCallback((el: HTMLDivElement | null) => link.set({ toggle: el }), [link]);
  const bodyRef = useCallback((el: HTMLDivElement | null) => link.set({ body: el }), [link]);
  const popRef = useCallback((el: HTMLDivElement | null) => link.set({ pop: el }), [link]);
  const group = useMemo<DockGroup>(() => ({ open: dock, slot: panel, tight, onOpen, moves: link.moves }), [dock, panel, tight, onOpen, link]);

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
  const shape: CornerShape = dock ? "panel" : full ? "full" : "bar";
  const inline = full && !dock;
  const inlineHeld = useLeaving(inline, link.moves);
  const floatHeld = useLeaving(floating, link.moves);
  useCornerSize(link, shape, { host, shell, bar, lower, content });
  const moves = link.moves();

  return (
    <div ref={host} className="corner-host pointer-events-none absolute z-20" style={{ top: CORNER_TOP, right: CORNER_EDGE }}>
      <section ref={shell} aria-label="Tools and progress" data-shape={shape} className="corner-card pointer-events-auto relative flex flex-col">
        <div ref={bar} data-tight={tight ? "" : undefined} className="flex h-8 shrink-0 items-center gap-0.5 p-1">
          {children ? (
            <DockGroupCtx.Provider value={group}>
              <div className="flex shrink-0 items-center gap-0.5">{children}</div>
            </DockGroupCtx.Provider>
          ) : null}
          {children && active ? (
            <motion.span
              aria-hidden
              data-corner-gap=""
              initial={moves ? { opacity: 0 } : false}
              animate={{ opacity: full ? 0 : 1 }}
              transition={moves ? FADE : AT_ONCE}
              className="mx-1 h-3.5 w-px shrink-0 bg-ink/10"
            />
          ) : null}
          <div ref={toggleRef} className={cn("flex items-center", !children && full ? "min-w-0 flex-1 *:flex-1 *:justify-between" : "ml-auto shrink-0")} />
        </div>
        <div ref={lower} className="corner-lower">
          <div ref={content} className="relative flow-root">
            <div ref={setPanel} />
            <motion.div
              ref={bodyRef}
              hidden={!inlineHeld}
              inert={!inline}
              data-leaving={inlineHeld && !inline ? "" : undefined}
              data-pane="body"
              role="group"
              aria-label="Progress"
              initial={false}
              animate={{ opacity: inline ? 1 : 0 }}
              transition={moves ? (inline ? MOVE : FADE) : AT_ONCE}
              className="corner-pane corner-body flex flex-col overflow-hidden border-t border-ink/[0.08]"
            />
          </div>
        </div>
      </section>
      <motion.div
        ref={popRef}
        hidden={!floatHeld}
        inert={!floating}
        data-float=""
        role="dialog"
        aria-label="Progress"
        initial={false}
        animate={floating ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: -6, scale: 0.97 }}
        transition={moves ? (floating ? MOVE : FADE) : AT_ONCE}
        style={{ originX: 1, originY: 0 }}
        className="corner-card corner-body pointer-events-auto flex flex-col overflow-hidden"
      />
    </div>
  );
}
