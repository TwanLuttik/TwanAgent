import { useRef, type ReactNode } from "react";
import { clampSideShare } from "../../lib/browser-prefs";
import { saveBrowserPrefs, useBrowserPrefs } from "../../lib/browser-store";

/** The browser to the right of the chat, with a handle to share the width. */
export function BrowserSplit({ beside, children }: { beside: boolean; children: ReactNode }) {
  const { sideShare } = useBrowserPrefs();
  const slot = useRef<HTMLDivElement>(null);
  if (!beside) return <div ref={slot} className="flex min-h-0 min-w-0 flex-1">{children}</div>;
  return (
    <div ref={slot} className="relative flex min-h-0 min-w-[320px] shrink-0 border-l border-line/50" style={{ width: `${sideShare * 100}%`, maxWidth: "calc(100% - 320px)" }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize browser"
        aria-valuenow={Math.round(sideShare * 100)}
        tabIndex={0}
        title="Drag to resize"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          saveBrowserPrefs({ sideShare: clampSideShare(sideShare + (event.key === "ArrowLeft" ? 0.05 : -0.05)) });
        }}
        onDoubleClick={() => saveBrowserPrefs({ sideShare: 0.5 })}
        onPointerDown={(event) => {
          const node = slot.current;
          const row = node?.parentElement?.getBoundingClientRect();
          if (!node || !row) return;
          event.preventDefault();
          const handle = event.currentTarget;
          handle.setPointerCapture(event.pointerId);
          let share = sideShare;
          const move = (ev: PointerEvent) => {
            share = clampSideShare((row.right - ev.clientX) / row.width);
            node.style.width = `${share * 100}%`;
          };
          const up = () => {
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", up);
            handle.removeEventListener("pointercancel", up);
            saveBrowserPrefs({ sideShare: share });
          };
          handle.addEventListener("pointermove", move);
          handle.addEventListener("pointerup", up);
          handle.addEventListener("pointercancel", up);
        }}
        // Kept on the chat's side, where the page cannot take the pointer.
        className="group absolute inset-y-0 -left-2 z-30 w-2 cursor-col-resize touch-none outline-none"
      >
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-0.5 group-hover:bg-accent/40 group-focus-visible:bg-accent/40" />
      </div>
      {children}
    </div>
  );
}
