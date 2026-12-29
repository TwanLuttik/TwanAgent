import { memo, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ThoughtSource } from "../lib/live-stream";
import { thoughtHead, thoughtTail, thoughtTailStart } from "../lib/thought-preview";
import { Symbol } from "./Symbol";

/**
 * A thought is two lines until it is opened. While it is still arriving, those
 * two lines scroll upward. The full note stays in the page, not its own scroller.
 */
const HOVER_INK =
  "transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover:text-ink";

const NO_SOURCE: ThoughtSource = { get: () => "", subscribe: () => () => {} };

/** With `source`, this row follows the stream itself and only it renders per new piece. */
export const ThinkingTrace = memo(function ThinkingTrace({
  text: given,
  live = false,
  source,
}: {
  text: string;
  live?: boolean;
  source?: ThoughtSource;
}) {
  const from = source ?? NO_SOURCE;
  const streamed = useSyncExternalStore(from.subscribe, from.get, from.get);
  // The store can clear a moment before this row is replaced. Keep the height until then.
  const held = useRef("");
  held.current = source ? streamed || held.current : given;
  const text = held.current;
  const [open, setOpen] = useState(false);
  // The full note mounts on the first open and stays for the closing transition.
  const [mounted, setMounted] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const fresh = useRef(false);

  useLayoutEffect(() => {
    // Flush the closed style so a newly mounted note still eases open.
    if (!fresh.current || !body.current) return;
    fresh.current = false;
    body.current.classList.replace("grid-rows-[1fr]", "grid-rows-[0fr]");
    body.current.classList.replace("opacity-100", "opacity-0");
    void body.current.offsetHeight;
    body.current.classList.replace("grid-rows-[0fr]", "grid-rows-[1fr]");
    body.current.classList.replace("opacity-0", "opacity-100");
  }, [mounted]);

  const toggle = () => {
    if (!mounted) {
      fresh.current = true;
      setMounted(true);
    }
    setOpen((value) => !value);
  };
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="group flex w-full min-w-0 items-start gap-2 text-left"
      >
        <Symbol
          name="brain"
          className={`mt-0.5 size-3 shrink-0 text-muted/80 ${HOVER_INK} ${live ? "thinking-live" : ""}`}
        />
        {open ? (
          <span className={`min-w-0 flex-1 truncate text-[13px] leading-5 text-muted ${HOVER_INK}`}>Thinking</span>
        ) : live ? (
          <LiveThought text={text} />
        ) : (
          <span className={`line-clamp-2 max-h-10 min-w-0 flex-1 text-[13px] leading-5 text-muted/80 ${HOVER_INK}`}>
            {thoughtHead(text)}
          </span>
        )}
      </button>
      {mounted ? (
        <div
          ref={body}
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
            open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="pt-1 pl-5 text-[13px] leading-relaxed whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
              {text}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
});

/** Two lines, pinned to the latest words. New text eases the block upward. */
function LiveThought({ text }: { text: string }) {
  const body = useRef<HTMLSpanElement>(null);
  const win = useRef({ text, start: 0 });
  const placed = useRef(-1);
  const kept = text.startsWith(win.current.text) ? win.current.start : 0;
  const start = thoughtTailStart(text, kept);
  win.current = { text, start };
  const shown = thoughtTail(text, start);

  // Written straight to the node, so moving the text does not render again.
  const place = (jump: boolean) => {
    const content = body.current;
    const box = content?.parentElement;
    if (!content || !box) return;
    const offset = Math.max(0, content.offsetHeight - box.clientHeight);
    const next = offset ? `translateY(-${offset}px)` : "";
    if (content.style.transform === next) return;
    if (jump) {
      content.style.transition = "none";
      content.style.transform = next;
      void getComputedStyle(content).transform;
      content.style.transition = "";
    } else {
      content.style.transform = next;
    }
  };

  // The observer runs after layout and before paint, and only when the line count changes.
  useLayoutEffect(() => {
    if (!body.current || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => place(false));
    ro.observe(body.current);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (placed.current === start) return;
    placed.current = start;
    // Opening mid-thought or dropping text above the window must not slide.
    place(true);
  }, [start]);

  return (
    <span
      className={`thinking-tail relative block h-10 min-w-0 flex-1 overflow-hidden text-[13px] leading-5 text-muted/80 [contain:strict] ${HOVER_INK}`}
    >
      <span ref={body} className="thinking-scroll block">
        {shown}
      </span>
    </span>
  );
}
