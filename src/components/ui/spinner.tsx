import { cn } from "../../lib/cn";

/**
 * A ring with a travelling arc. The arc moves along the circle instead of the
 * element rotating, so it stays centered even between pixels.
 */
export function Spinner({
  className = "size-3.5",
  label,
  track = 0.25,
}: {
  className?: string;
  label?: string;
  /** Opacity of the ring behind the arc. */
  track?: number;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("ui-spinner block shrink-0", className)}
    >
      {track > 0 ? <circle cx="8" cy="8" r="6.5" opacity={track} /> : null}
      <circle className="ui-spinner-arc" cx="8" cy="8" r="6.5" pathLength={100} strokeDasharray="28 72" strokeLinecap="round" />
    </svg>
  );
}
