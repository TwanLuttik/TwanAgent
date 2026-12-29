import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Symbol } from "./Symbol";
import { TabIcon } from "./TabIcon";

const ROW_TOP = 8;
const ROW_HEIGHT = 28;
const PAD_Y = 5;
const FADE_TAIL = 24;
const MIN_BESIDE = 240;
const LEAVE_MS = 180;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

type Report = (pinned: boolean) => void;
type Stage = {
  host: HTMLElement | null;
  col: HTMLElement | null;
  listeners: Map<HTMLElement, Report>;
  schedule: () => void;
};

const stages = new WeakMap<Element, Stage>();

/** Height reserved above the row. The subagent breadcrumb sits there. */
function baseTop(scroller: Element): number {
  return scroller.classList.contains("chat-fade-top") ? 48 : ROW_TOP;
}

function stageFor(parent: Element, scroller: HTMLElement): Stage {
  const known = stages.get(parent);
  if (known) return known;
  const listeners = new Map<HTMLElement, Report>();
  let frame = 0;
  const stage: Stage = {
    host: null,
    col: null,
    listeners,
    schedule: () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const view = scroller.getBoundingClientRect().top;
        const edge = view + baseTop(scroller);
        let active: HTMLElement | null = null;
        for (const marker of listeners.keys()) {
          const turn = marker.parentElement?.getBoundingClientRect();
          if (!turn || turn.top > edge || turn.bottom < edge + ROW_HEIGHT + FADE_TAIL + 24) continue;
          if (marker.getBoundingClientRect().top < edge) active = marker;
        }
        for (const [marker, report] of listeners) report(marker === active);
        if (stage.host && active) {
          const box = scroller.getBoundingClientRect();
          const col = active.parentElement!.getBoundingClientRect();
          layout(stage, parent, scroller, col.left - box.left, col.width);
        }
      });
    },
  };
  scroller.addEventListener("scroll", stage.schedule, { passive: true });
  const ro = new ResizeObserver(stage.schedule);
  ro.observe(scroller);
  const docks = parent.querySelector("[data-conversation-docks]");
  if (docks) ro.observe(docks);
  stages.set(parent, stage);
  return stage;
}

const restingDocks = new WeakMap<Element, number>();

function layout(stage: Stage, parent: Element, scroller: HTMLElement, left: number, width: number) {
  const col = stage.col;
  if (!col) return;
  let top = baseTop(scroller);
  let room = width;
  const docks = parent.querySelector<HTMLElement>("[data-conversation-docks]");
  if (docks && docks.childElementCount) {
    const box = docks.getBoundingClientRect();
    const origin = scroller.getBoundingClientRect().left;
    // An open dock card overlays the row, so measure docks only at rest.
    if (!docks.querySelector("[data-dock-open]") || !restingDocks.has(docks)) {
      restingDocks.set(docks, box.right - box.left);
    }
    const start = box.right - origin - (restingDocks.get(docks) ?? 0);
    const beside = start - left - 12;
    if (beside < width) {
      if (beside >= MIN_BESIDE) room = beside;
      else top = Math.max(top, ROW_TOP + ROW_HEIGHT + 8);
    }
  }
  col.style.left = `${left}px`;
  col.style.width = `${room}px`;
  col.style.top = `${top}px`;
  scroller.style.setProperty("--pin-clear", `${top + ROW_HEIGHT / 2}px`);
  scroller.style.setProperty("--pin-solid", `${top + ROW_HEIGHT + FADE_TAIL}px`);
}

/** Sits next to a `.chat-scroll` and holds the pinned prompt outside its mask. */
export function PinnedPromptHost() {
  const host = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const parent = host.current?.parentElement;
    const scroller = parent?.querySelector<HTMLElement>(":scope > .chat-scroll");
    if (!parent || !scroller) return;
    const stage = stageFor(parent, scroller);
    stage.host = host.current;
    stage.col = col.current;
    stage.schedule();
    return () => {
      stage.host = null;
      stage.col = null;
    };
  }, []);
  return (
    <div ref={host} className="pointer-events-none absolute inset-x-0 top-0 z-[5] h-0">
      <div ref={col} className="absolute" />
    </div>
  );
}

/** Marks the end of a message. While its turn is being read, renders `children` in the host. */
export function PinnedPromptSlot({ children }: { children: (shown: boolean, leave: () => void) => ReactNode }) {
  const marker = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const stageRef = useRef<Stage | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const node = marker.current;
    const scroller = node?.closest<HTMLElement>(".chat-scroll");
    if (!node || !scroller?.parentElement) return;
    const stage = stageFor(scroller.parentElement, scroller);
    stageRef.current = stage;
    scrollerRef.current = scroller;
    stage.listeners.set(node, setPinned);
    stage.schedule();
    return () => {
      stage.listeners.delete(node);
    };
  }, []);
  useLayoutEffect(() => {
    if (pinned) {
      setTarget(stageRef.current?.col ?? null);
      return;
    }
    const timer = window.setTimeout(() => setTarget(null), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [pinned]);
  // Stacked prompts share one fade, so count them.
  const active = pinned && target !== null;
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!active || !scroller) return;
    scroller.setAttribute("data-pin-fade", "");
    return () => scroller.removeAttribute("data-pin-fade");
  }, [active]);

  const leave = () => {
    const scroller = scrollerRef.current;
    const turn = marker.current?.parentElement;
    if (!scroller || !turn) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const offset = turn.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTo({ top: scroller.scrollTop + offset - (baseTop(scroller) - ROW_TOP) - 44, behavior: reduce ? "auto" : "smooth" });
  };

  return (
    <>
      <div ref={marker} className="h-0" aria-hidden />
      {target ? createPortal(<Enter shown={pinned}>{children(pinned, leave)}</Enter>, target) : null}
    </>
  );
}

function Enter({ shown, children }: { shown: boolean; children: ReactNode }) {
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const on = shown && entered;
  return (
    <div
      className="absolute top-0 left-0 w-full transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
      style={{ opacity: on ? 1 : 0, transform: on ? "none" : "translateY(-6px)" }}
    >
      {children}
    </div>
  );
}

/** One line at rest. Resting the pointer on it opens the whole message. */
export function PinnedPromptCard({
  shown,
  preview,
  images,
  onJump,
  children,
}: {
  shown: boolean;
  preview: string;
  images: number;
  onJump: () => void;
  children: ReactNode;
}) {
  const view = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  const timer = useRef(0);
  const [open, setOpen] = useState(false);
  const [size, setSize] = useState({ line: ROW_HEIGHT - 2 * PAD_Y, full: ROW_HEIGHT - 2 * PAD_Y, max: 320, more: false });

  useLayoutEffect(() => {
    const el = body.current;
    const text = line.current;
    if (!el || !text) return;
    const measure = () => {
      const room = el.closest(".absolute.pointer-events-none")?.parentElement?.clientHeight || window.innerHeight;
      const full = Math.ceil(el.getBoundingClientRect().height);
      const row = Math.ceil(text.getBoundingClientRect().height) || ROW_HEIGHT - 2 * PAD_Y;
      const next = {
        line: row,
        full,
        max: Math.max(120, Math.round(room * 0.5)),
        more: full > row + 4 || text.scrollWidth > text.clientWidth + 1,
      };
      setSize((prev) =>
        prev.line === next.line && prev.full === next.full && prev.max === next.max && prev.more === next.more ? prev : next,
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(text);
    return () => ro.disconnect();
  }, [preview, images]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function hover(next: boolean) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(
      () => {
        setOpen(next);
        if (!next && view.current) view.current.scrollTop = 0;
      },
      next ? 220 : 140,
    );
  }

  const closed = size.line;
  const expanded = open && shown && size.more;
  return (
    <div
      onMouseEnter={() => hover(true)}
      onMouseLeave={() => hover(false)}
      onFocus={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) setOpen(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) hover(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          window.clearTimeout(timer.current);
          setOpen(false);
        }
      }}
      role="group"
      aria-label="Your message"
      tabIndex={shown && size.more ? 0 : undefined}
      className={`flex w-max max-w-full items-start gap-1.5 rounded-[14px] bg-[color-mix(in_srgb,var(--color-ink)_7%,var(--color-panel))] py-[5px] pr-3 pl-1 text-[12px] leading-[18px] outline-none ring-1 ring-ink/10 transition-[color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-accent/40 ${
        shown ? "pointer-events-auto" : "pointer-events-none"
      } ${expanded ? "text-ink shadow-[0_16px_40px_-12px_rgb(0_0_0/0.6)]" : `text-ink/65 shadow-[0_4px_14px_-6px_rgb(0_0_0/0.45)] ${size.more ? "" : "hover:text-ink"}`}`}
    >
      <button
        type="button"
        title="Jump to message"
        aria-label="Jump to message"
        tabIndex={shown ? 0 : -1}
        onClick={onJump}
        className="group/jump my-[-1px] flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-ink/55 transition-colors hover:bg-wash-strong hover:text-ink"
      >
        <span className="group-hover/jump:hidden group-focus-visible/jump:hidden">
          <TabIcon name="chat" className="size-3" />
        </span>
        <span className="hidden group-hover/jump:block group-focus-visible/jump:block">
          <Symbol name="arrow.up" className="size-3" />
        </span>
      </button>
      <div
        ref={view}
        className={`relative min-w-0 transition-[height] motion-reduce:transition-none ${
          expanded && size.full > size.max ? "overflow-y-auto overscroll-contain pr-1" : "overflow-hidden"
        }`}
        style={{
          height: expanded ? Math.min(size.full, size.max) : closed,
          maxWidth: "30rem",
          transitionDuration: "300ms",
          transitionTimingFunction: EASE,
        }}
      >
        <div className="grid grid-cols-[minmax(0,1fr)] items-start">
        <span
          ref={line}
          aria-hidden
          className={`col-start-1 row-start-1 min-w-0 truncate transition-opacity duration-150 ${expanded ? "pointer-events-none opacity-0" : "opacity-100"}`}
        >
          {preview}
        </span>
        <div
          ref={body}
          inert={!expanded}
          className={`col-start-1 row-start-1 min-w-0 transition-opacity duration-200 ${expanded ? "opacity-100 delay-75" : "pointer-events-none opacity-0"}`}
        >
          {children}
        </div>
        </div>
      </div>
      {images > 0 ? (
        <span className={`flex shrink-0 items-center gap-1 text-muted transition-opacity ${expanded ? "opacity-0" : ""}`}>
          <Symbol name="photo" className="size-3" />
          <span className="tabular-nums">{images}</span>
        </span>
      ) : null}
      {size.more ? (
        <span className="flex h-[18px] shrink-0 items-center text-muted">
          <Symbol
            name="chevron.down"
            className={`size-2.5 transition-transform duration-300 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
          />
        </span>
      ) : null}
    </div>
  );
}
