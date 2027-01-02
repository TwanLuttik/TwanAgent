import { memo, useSyncExternalStore } from "react";
import { formatElapsed } from "../lib/relative-time";

/** One timer for every clock on screen, so they tick in a single commit. */
const clocks = new Set<() => void>();
let timer = 0;

function subscribe(clock: () => void) {
  clocks.add(clock);
  if (clocks.size === 1) timer = window.setInterval(() => clocks.forEach((tick) => tick()), 1000);
  return () => {
    clocks.delete(clock);
    if (!clocks.size) window.clearInterval(timer);
  };
}

const still = () => () => undefined;

/** Live turn length. Same clock as the transcript status line: `12s`, then `1:05`. */
export const RunningElapsed = memo(function RunningElapsed({
  startedAt,
  className = "tabular-nums text-muted/40",
  suffix = "",
}: {
  /** Epoch ms when this turn started. Nothing is shown when it is missing. */
  startedAt?: number;
  className?: string;
  suffix?: string;
}) {
  const read = () => (startedAt ? formatElapsed(Math.max(0, Date.now() - startedAt)) : "");
  const shown = useSyncExternalStore(startedAt ? subscribe : still, read, read);
  if (!startedAt) return null;
  return (
    <span className={className}>
      {shown}
      {suffix}
    </span>
  );
});

/** Time on the current step. The whole turn follows once that is noticeably longer. */
export const StepElapsed = memo(function StepElapsed({
  startedAt,
  stepAt,
  className = "tabular-nums text-muted/40",
}: {
  startedAt?: number;
  stepAt?: number;
  className?: string;
}) {
  if (!stepAt || !startedAt || stepAt - startedAt < 2000) {
    return <RunningElapsed startedAt={startedAt || stepAt} className={className} />;
  }
  return (
    <span className={`flex shrink-0 items-center gap-1 ${className}`}>
      <span title="Time on this step">
        <RunningElapsed startedAt={stepAt} className="" />
      </span>
      <span aria-hidden>·</span>
      <span title="Time for the whole turn">
        <RunningElapsed startedAt={startedAt} className="" suffix=" total" />
      </span>
    </span>
  );
});
