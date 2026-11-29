import { useEffect, useRef, useState } from "react";
import type { LetteredOption } from "../lib/lettered-choice";

/** Lettered replies under the latest question. Choosing one sends that letter. */
export function OptionSelector({
  options,
  onChoose,
}: {
  options: LetteredOption[];
  onChoose: (letter: string) => void;
}) {
  const [locked, setLocked] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <div className="mt-3 grid gap-1.5" role="group" aria-label="Choices">
      {options.map((option) => (
        <button
          key={option.letter}
          type="button"
          disabled={locked}
          onClick={() => {
            if (locked) return;
            setLocked(true);
            onChoose(option.letter);
            timer.current = setTimeout(() => setLocked(false), 1500);
          }}
          className="flex items-start gap-2.5 rounded-xl border border-line/55 bg-panel px-3 py-2 text-left hover:border-line hover:bg-wash disabled:opacity-60"
        >
          <span className="mt-px flex size-5 shrink-0 items-center justify-center rounded-md bg-inset text-[11px] font-medium text-ink">
            {option.letter}
          </span>
          <span className="min-w-0 text-[13px] leading-relaxed text-ink [overflow-wrap:anywhere]">{option.text}</span>
        </button>
      ))}
    </div>
  );
}
