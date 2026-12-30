import { memo, useEffect, useState } from "react";
import { formatElapsed } from "../lib/relative-time";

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
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  if (!startedAt) return null;
  return (
    <span className={className}>
      {formatElapsed(Math.max(0, now - startedAt))}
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
