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
  const exitShell = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const overlayNode = overlay.current;
    const panelNode = panel.current;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Strict Mode runs this cleanup once on mount. Drop that copy before paint.
    exitShell.current?.remove();
    exitShell.current = null;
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
      if (reduce || !overlayNode) return;
      // The cleanup runs while the dialog is still in the page. Keep a copy,
      // let it paint, then fade it. Starting the fade in this same turn ends
      // on the first paint in WebKit, so the close looks instant.
      const shell = overlayNode.cloneNode(true) as HTMLElement;
      shell.style.pointerEvents = "none";
      shell.style.opacity = "1";
      shell.setAttribute("aria-hidden", "true");
      const face = shell.querySelector("[data-dialog-panel]") as HTMLElement | null;
      if (face) {
        face.style.opacity = "1";
        face.style.transform = "none";
      }
      document.body.appendChild(shell);
      exitShell.current = shell;
      requestAnimationFrame(() => {
        if (!shell.isConnected) return;
        exitShell.current = null;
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
        window.setTimeout(remove, EXIT_MS + 80);
      });
    };
  }, [overlay, panel]);
}
