import { useLayoutEffect, useRef, type RefObject } from "react";

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const ENTER_MS = 180;
const EXIT_MS = 150;

/**
 * Fade the scrim and lift the panel. On unmount, a copy plays the close
 * so a parent that drops the dialog still shows the exit.
 */
export function useDialogMotion(
  overlay: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  enabled = true,
) {
  const alive = useRef(false);
  useLayoutEffect(() => {
    if (!enabled) return;
    const overlayNode = overlay.current;
    const panelNode = panel.current;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    alive.current = true;
    if (!reduce && overlayNode) {
      overlayNode.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: ENTER_MS,
        easing: EASE,
        fill: "both",
      });
      panelNode?.animate(
        [
          { opacity: 0, transform: "translateY(8px) scale(0.98)" },
          { opacity: 1, transform: "translateY(0) scale(1)" },
        ],
        { duration: ENTER_MS, easing: EASE, fill: "both" },
      );
    }
    return () => {
      alive.current = false;
      if (reduce || !overlayNode) return;
      // Parents unmount the dialog immediately. A copy has to paint once at
      // full opacity before the fade, or WebKit samples the finished frame
      // and the close looks instant. Strict Mode's extra cleanup sets alive
      // again before the microtask, so that copy never paints.
      const shell = overlayNode.cloneNode(true) as HTMLElement;
      shell.style.pointerEvents = "none";
      shell.style.visibility = "hidden";
      shell.style.opacity = "1";
      shell.setAttribute("aria-hidden", "true");
      const face = shell.querySelector("[data-dialog-panel]") as HTMLElement | null;
      if (face) {
        face.style.opacity = "1";
        face.style.transform = "none";
      }
      document.body.appendChild(shell);
      queueMicrotask(() => {
        if (alive.current || !shell.isConnected) {
          shell.remove();
          return;
        }
        shell.style.visibility = "visible";
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (alive.current || !shell.isConnected) {
              shell.remove();
              return;
            }
            const fade = shell.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: EXIT_MS,
              easing: EASE,
              fill: "forwards",
            });
            face?.animate(
              [
                { opacity: 1, transform: "translateY(0px) scale(1)" },
                { opacity: 0, transform: "translateY(6px) scale(0.98)" },
              ],
              { duration: EXIT_MS, easing: EASE, fill: "forwards" },
            );
            const remove = () => shell.remove();
            fade.onfinish = remove;
            fade.oncancel = remove;
            window.setTimeout(remove, EXIT_MS + 80);
          });
        });
      });
    };
  }, [overlay, panel, enabled]);
}

const POP_ENTER_MS = 260;
const POP_EXIT_MS = 180;
const POP_EASE_IN = "cubic-bezier(0.25, 0.8, 0.3, 1)";
const POP_EASE_OUT = "cubic-bezier(0.4, 0, 0.6, 1)";
const POP_SCALE = 0.95;

/**
 * Fade and scale a dialog that stays mounted until its exit has played.
 * Reopening halfway turns around from where the panel is.
 */
export function useDialogPop(
  overlay: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  open: boolean,
  enabled: boolean,
  onExited?: () => void,
) {
  const exited = useRef(onExited);
  exited.current = onExited;
  const running = useRef<Animation[]>([]);
  /** False until the entrance has begun, so Strict Mode's second pass starts from hidden too. */
  const shown = useRef(false);

  useLayoutEffect(() => {
    const shell = overlay.current;
    const face = panel.current;
    if (!enabled || !shell || !face) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if (!open) exited.current?.();
      return;
    }
    const hidden = `scale(${POP_SCALE})`;
    const shellFrom = shown.current ? getComputedStyle(shell).opacity : "0";
    const current = getComputedStyle(face).transform;
    const faceFrom = shown.current ? (current === "none" ? "scale(1)" : current) : hidden;
    shown.current = true;
    for (const animation of running.current) animation.cancel();

    const timing: KeyframeAnimationOptions = {
      duration: open ? POP_ENTER_MS : POP_EXIT_MS,
      easing: open ? POP_EASE_IN : POP_EASE_OUT,
      fill: "both",
    };
    const fade = shell.animate([{ opacity: shellFrom }, { opacity: open ? 1 : 0 }], timing);
    const pop = face.animate([{ transform: faceFrom }, { transform: open ? "scale(1)" : hidden }], timing);
    const animations = [fade, pop];
    running.current = animations;

    let frame = 0;
    if (open) {
      // Building the content can take a few frames. Start once it is up, or the clock eats the entrance.
      for (const animation of animations) animation.pause();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          for (const animation of animations) animation.play();
        });
      });
      fade.onfinish = () => {
        for (const animation of animations) animation.cancel();
        running.current = [];
      };
      return () => cancelAnimationFrame(frame);
    }
    fade.onfinish = () => exited.current?.();
    const fallback = window.setTimeout(() => exited.current?.(), POP_EXIT_MS + 100);
    return () => {
      fade.onfinish = null;
      window.clearTimeout(fallback);
    };
  }, [overlay, panel, open, enabled]);
}
