import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type UIEvent } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { useLeaving } from "../hooks/useCornerMotion";
import { CORNER_EASE, CORNER_FADE, CORNER_MOVE } from "../lib/captain-corner-motion";
import { cn } from "../lib/cn";
import { Symbol } from "./Symbol";
import { controlTransition, focusRing } from "./ui/styles";

const EASE = [0.22, 1, 0.36, 1] as const;
const DURATION = 0.42;
const CARD_REM = 26;

type DockProps = {
  summary: string;
  meta: string;
  icon: string;
  hint: string;
  children: ReactNode;
};

/** A card that holds several docks as compact entries and shows one panel at a time. */
export type DockGroup = { open: string; slot: HTMLElement | null; tight: boolean; onOpen: (id: string) => void; moves: () => boolean };
export const DockGroupCtx = createContext<DockGroup | null>(null);

export function DockShell(props: DockProps) {
  const group = useContext(DockGroupCtx);
  return group ? <GroupedDock {...props} group={group} /> : <PillDock {...props} />;
}

function GroupedDock({ summary, meta, icon, hint, children, group }: DockProps & { group: DockGroup }) {
  const split = summary.indexOf(" · ");
  const label = split < 0 ? summary : summary.slice(0, split);
  const count = /^\d+\/\d+/.exec(meta)?.[0] ?? "";
  const open = group.open === label;
  const { onOpen } = group;
  const held = useLeaving(open, group.moves);
  const entry = useRef<HTMLButtonElement>(null);
  const isOpen = useRef(false);
  isOpen.current = open;
  useEffect(
    () => () => {
      if (isOpen.current) onOpen("");
    },
    [onOpen],
  );
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
      onOpen("");
      entry.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, onOpen]);
  return (
    <>
      <button
        ref={entry}
        type="button"
        onClick={() => onOpen(open ? "" : label)}
        aria-expanded={open}
        aria-label={`${label} ${meta}`}
        title={group.tight ? `${label} ${meta}` : undefined}
        className={cn(
          "flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[11.5px] whitespace-nowrap",
          open ? "bg-wash-strong text-ink" : "text-ink/70 hover:bg-wash hover:text-ink",
          controlTransition,
          focusRing,
        )}
      >
        <Symbol name={icon} className="size-3.5 shrink-0 opacity-80" />
        {group.tight && count ? null : (
          <span data-dock-label={count ? "" : undefined} className="font-medium">
            {label}
          </span>
        )}
        {count ? <span className="text-muted tabular-nums">{count}</span> : null}
      </button>
      {held && group.slot
        ? createPortal(
            <motion.div
              role="group"
              aria-label={label}
              data-pane="dock"
              data-leaving={open ? undefined : ""}
              inert={!open}
              initial={group.moves() ? { opacity: 0, y: -4 } : false}
              animate={open ? { opacity: 1, y: 0 } : { opacity: 0, y: 0 }}
              transition={{ duration: open ? CORNER_MOVE : CORNER_FADE, ease: CORNER_EASE }}
              className="corner-pane"
            >
              <div className="flex items-center justify-between border-t border-ink/8 px-4 py-2 text-[12px]">
                <span className="font-medium text-ink">{label}</span>
                <span className="text-[11px] text-muted">{meta}</span>
              </div>
              <DockScroll width={0} hint={hint}>
                {children}
              </DockScroll>
            </motion.div>,
            group.slot,
          )
        : null}
    </>
  );
}

function PillDock({ summary, meta, icon, hint, children }: DockProps) {
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState<number | null>(null);
  const [contentWidth, setContentWidth] = useState(0);
  const shell = useRef<HTMLDivElement>(null);
  const pill = useRef(0);
  const openRef = useRef(false);
  openRef.current = open;

  function toggle() {
    if (openRef.current) {
      openRef.current = false;
      setOpen(false);
      setWidth(pill.current || null);
      return;
    }
    openRef.current = true;
    // Only a settled pill has the width we want to return to. Mid-animation it is wrong.
    const settled = width == null ? Math.round(shell.current?.getBoundingClientRect().width ?? 0) : 0;
    const from = settled || pill.current || Math.round(shell.current?.getBoundingClientRect().width ?? 0);
    if (from) pill.current = from;
    setWidth(from || null);
    setOpen(true);
    const target = cardWidth(shell.current);
    setContentWidth(target);
    requestAnimationFrame(() => {
      if (openRef.current) setWidth(target);
    });
  }

  function settleClosed() {
    if (openRef.current) return;
    setWidth(null);
  }

  const card = open || width != null;
  const split = summary.indexOf(" · ");
  const label = split < 0 ? summary : summary.slice(0, split);
  const detail = split < 0 ? "" : summary.slice(split + 3);

  return (
    <motion.div
      ref={shell}
      initial={false}
      animate={{
        width: width ?? "auto",
        borderRadius: card ? 16 : 14,
      }}
      transition={{
        width: { duration: DURATION, ease: EASE },
        borderRadius: { duration: 0 },
      }}
      onAnimationComplete={settleClosed}
      style={{ maxWidth: "100%" }}
      data-dock-open={card ? "" : undefined}
      className="chat-dock pointer-events-auto shrink-0 origin-top-right overflow-hidden"
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-label={`${summary} ${meta}`}
        className="flex h-7 w-full cursor-pointer items-center gap-1.5 px-2.5 text-left text-[11px] whitespace-nowrap"
      >
        <Symbol name={icon} className="size-3.5 shrink-0 opacity-80" />
        <span className="min-w-0 flex-1 truncate">
          {label}
          {!card && detail ? <span className="ml-1.5 tabular-nums opacity-60">{detail}</span> : null}
        </span>
        {card ? <span className="shrink-0 text-[11px] text-muted">{meta}</span> : null}
        {card ? (
          <motion.span
            animate={{ rotate: open ? 180 : 0 }}
            transition={{ duration: DURATION, ease: EASE }}
            className="flex size-3 shrink-0 items-center justify-center text-muted"
          >
            <Symbol name="chevron.down" className="size-2.5" />
          </motion.span>
        ) : null}
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: DURATION, ease: EASE }}
            className="overflow-hidden"
          >
            <DockScroll width={contentWidth} hint={hint}>
              {children}
            </DockScroll>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );
}

function DockScroll({
  width,
  hint,
  children,
}: {
  width: number;
  hint: string;
  children: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });

  function read(el: HTMLDivElement) {
    const above = el.scrollTop > 2;
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setEdges((prev) => (prev.above === above && prev.below === below ? prev : { above, below }));
  }

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    read(el);
    const ro = new ResizeObserver(() => read(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, [children, width]);

  return (
    <div className="relative border-t border-ink/8">
      <div
        ref={scroller}
        onScroll={(event: UIEvent<HTMLDivElement>) => read(event.currentTarget)}
        className="no-scrollbar max-h-72 overflow-x-hidden overflow-y-auto"
      >
        <div className="px-3 py-2.5" style={width ? { width, boxSizing: "border-box" } : undefined}>
          <div className="mb-2 px-1 text-[12px] leading-relaxed text-muted">{hint}</div>
          {children}
        </div>
      </div>
      <MoreEdge edge="top" on={edges.above} />
      <MoreEdge edge="bottom" on={edges.below} />
    </div>
  );
}

function MoreEdge({ edge, on }: { edge: "top" | "bottom"; on: boolean }) {
  const top = edge === "top";
  return (
    <div
      aria-hidden
      className={`pointer-events-none absolute inset-x-0 flex justify-center transition-opacity duration-200 ${
        top ? "top-0 pt-1" : "bottom-0 pb-1"
      } ${on ? "opacity-100" : "opacity-0"}`}
    >
      <span className="h-1 w-8 rounded-full bg-ink/25" />
    </div>
  );
}

/**
 * Open width. The dock column shrinks to the pill, so its own box is not the room available.
 * Use the chat strip behind it, and never grow past the card.
 */
function cardWidth(node: HTMLElement | null): number {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const card = CARD_REM * rem;
  let room = window.innerWidth - 48;
  let el = node?.parentElement ?? null;
  while (el) {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect().width;
    if ((style.position === "absolute" || style.position === "fixed") && box > 0) {
      room = box - 32;
      break;
    }
    el = el.parentElement;
  }
  if (!(room > 0)) room = card;
  return Math.round(Math.min(card, room));
}
