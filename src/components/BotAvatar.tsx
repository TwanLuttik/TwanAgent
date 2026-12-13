import { botAvatar } from "../lib/bot-avatar";

const COUNT = 7;
const CELL = 2.35;
const GAP = 0.4;
const ORIGIN = (22 - (COUNT * CELL + (COUNT - 1) * GAP)) / 2;
const STEP = CELL + GAP;

/** A square mark drawn from the bot id. The same id always looks the same. */
export function BotAvatar({ seed, className = "size-[22px]" }: { seed: string; className?: string }) {
  const mark = botAvatar(seed);
  return (
    <svg viewBox="0 0 22 22" className={`shrink-0 rounded-[7px] ${className}`} aria-hidden>
      <rect width="22" height="22" rx="7" fill={mark.background} />
      {mark.cells.flatMap((row, y) =>
        row.flatMap((value, x) => {
          if (!value) return [];
          return (
            <rect
              key={`${x}-${y}`}
              x={ORIGIN + x * STEP}
              y={ORIGIN + y * STEP}
              width={CELL}
              height={CELL}
              rx={value === 2 ? 0.9 : 0.45}
              fill={value === 2 ? mark.feature : mark.body}
            />
          );
        }),
      )}
    </svg>
  );
}
