import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { asTipSide, placeTip, tipKeys, type TipSide } from "../lib/tooltip";
import { MODEL_MENU_EASE } from "./composer/menuEase";
import { isMacOS } from "./WindowButtons";

const OPEN_DELAY = 350;
const CLOSE_DELAY = 70;
/** After one tooltip, the next opens at once. */
const WARM_MS = 400;

type Shown = { label: string; detail: string; keys: string; side: TipSide; box: DOMRect };

function read(node: HTMLElement): Shown | null {
  const label = node.dataset.tip;
  if (!label || !node.isConnected || node.getAttribute("aria-expanded") === "true") return null;
  const group = node.closest<HTMLElement>("[data-tip-group]");
  return {
    label,
    detail: node.dataset.tipDetail ?? "",
    keys: node.dataset.tipKeys ?? "",
    side: asTipSide(node.dataset.tipSide) ?? asTipSide(group?.dataset.tipGroup) ?? "top",
    box: node.getBoundingClientRect(),
  };
}

const targetOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null);

/** One tooltip for the whole app. Elements opt in with `tip()` from lib/tooltip. */
export function TooltipLayer() {
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    let active: HTMLElement | null = null;
    let visible = false;
    let timer = 0;
    let closedAt = 0;
    const watch = new MutationObserver(() => {
      if (visible && active) {
        const next = read(active);
        if (next) setShown(next);
        else hide();
      }
    });
    // An element removed under the pointer sends no leave event.
    let alive = 0;
    function hide() {
      window.clearTimeout(timer);
      window.clearInterval(alive);
      watch.disconnect();
      if (visible) closedAt = Date.now();
      visible = false;
      setShown(null);
    }
    function open(node: HTMLElement, now = false) {
      window.clearTimeout(timer);
      active = node;
      const show = () => {
        const next = read(node);
        if (!next) return hide();
        watch.disconnect();
        watch.observe(node, { attributes: true, attributeFilter: ["data-tip", "data-tip-detail", "data-tip-keys", "aria-expanded"] });
        window.clearInterval(alive);
        alive = window.setInterval(() => {
          if (!node.isConnected || !node.getClientRects().length) drop();
        }, 300);
        visible = true;
        setShown(next);
      };
      if (now || visible || Date.now() - closedAt < WARM_MS) show();
      else timer = window.setTimeout(show, OPEN_DELAY);
    }
    function drop() {
      hide();
      active = null;
    }
    function dismiss() {
      if (!active) return;
      hide();
      closedAt = 0;
    }
    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const node = targetOf(event.target);
      if (node === active) return;
      if (node) return open(node);
      active = null;
      window.clearTimeout(timer);
      if (visible) timer = window.setTimeout(hide, CLOSE_DELAY);
    };
    const out = (event: PointerEvent) => {
      if (!event.relatedTarget) drop();
    };
    const focus = (event: FocusEvent) => {
      const node = targetOf(event.target);
      if (node && node === event.target && node.matches(":focus-visible")) open(node, true);
    };
    const blur = (event: FocusEvent) => {
      if (event.target === active && !active?.matches(":hover")) drop();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Tab" && event.key !== "Shift" && event.key !== "Meta") dismiss();
    };
    const scroll = (event: Event) => {
      if (visible && active && event.target instanceof Node && event.target.contains(active)) dismiss();
    };
    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerout", out, true);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", blur, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", drop);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(alive);
      watch.disconnect();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", drop);
    };
  }, []);

  return createPortal(<AnimatePresence>{shown ? <TipBubble key="tip" shown={shown} /> : null}</AnimatePresence>, document.body);
}

const NUDGE: Record<TipSide, { x: number; y: number }> = {
  top: { x: 0, y: 4 },
  bottom: { x: 0, y: -4 },
  left: { x: 4, y: 0 },
  right: { x: -4, y: 0 },
};

function TipBubble({ shown }: { shown: Shown }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const [spot, setSpot] = useState<{ left: number; top: number; side: TipSide } | null>(null);
  const [glide, setGlide] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    setSpot(placeTip(shown.box, { width: node.offsetWidth, height: node.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, shown.side));
  }, [shown]);
  // Only later moves glide. The first placement has to land at once.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setGlide(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const keys = tipKeys(shown.keys, isMacOS());
  const away = reduce ? { opacity: 0 } : { opacity: 0, scale: 0.94, ...NUDGE[shown.side] };
  return (
    <motion.div
      ref={ref}
      role="tooltip"
      className={`app-tip pointer-events-none fixed top-0 left-0 z-[200] ${glide && !reduce ? "app-tip-glide" : ""}`}
      style={{ translate: spot ? `${spot.left}px ${spot.top}px` : undefined }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.1 } }}
      transition={{ duration: 0.12 }}
    >
      <motion.div
        className="app-tip-body"
        style={{ transformOrigin: { top: "bottom", bottom: "top", left: "right", right: "left" }[shown.side] }}
        initial={away}
        animate={{ opacity: 1, scale: 1, x: 0, y: 0 }}
        transition={{ duration: 0.18, ease: MODEL_MENU_EASE }}
      >
        <span className="min-w-0 truncate">{shown.label}</span>
        {shown.detail ? <span className="app-tip-detail">{shown.detail}</span> : null}
        {keys.length ? (
          <span className="flex shrink-0 gap-0.5">
            {keys.map((k, i) => (
              <kbd key={i} className="app-tip-key">
                {k}
              </kbd>
            ))}
          </span>
        ) : null}
      </motion.div>
    </motion.div>
  );
}
