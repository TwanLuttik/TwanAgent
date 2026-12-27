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
) {
  const alive = useRef(false);
  useLayoutEffect(() => {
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
  }, [overlay, panel]);
}
