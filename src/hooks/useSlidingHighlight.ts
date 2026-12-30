import { useLayoutEffect, useRef, useState } from "react";

type Highlight = { x: number; y: number; width: number; height: number };

/**
 * Where the highlight behind the selected button of a row or list sits.
 * Offsets ignore transforms, so a dialog that is still scaling in measures right.
 */
export function useSlidingHighlight(selected: string, layout: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Highlight | null>(null);

  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    const measure = () => {
      const on = row.querySelector<HTMLElement>(":scope > [data-on]");
      setBox((prev) => {
        if (!on) return null;
        const next = { x: on.offsetLeft, y: on.offsetTop, width: on.offsetWidth, height: on.offsetHeight };
        return prev && prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height
          ? prev
          : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [selected, layout]);

  return [ref, box] as const;
}
