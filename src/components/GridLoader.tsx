/** Clockwise around the grid, then the center, so the light travels instead of the mark spinning. */
const RING = [0, 1, 2, 5, 8, 7, 6, 3, 4];
/** One step of the ring. Nine steps match the 1.26s animation, so the trail stays behind the head. */
const STEP = 0.14;

/** Nine cells. The bright one walks the ring. Used for sidebar loading. */
export function GridLoader({
  size = 12,
  label = "Loading",
}: {
  size?: number;
  label?: string;
}) {
  const cell = Math.max(2, Math.floor((size - 2) / 3));
  return (
    <span
      role="status"
      aria-label={label}
      className="inline-grid shrink-0 grid-cols-3 place-content-center text-[#3b82f6]"
      style={{ width: size, height: size, gap: 1 }}
    >
      {Array.from({ length: 9 }, (_, index) => (
        <span
          key={index}
          className="sidebar-grid-cell rounded-[1px] bg-current"
          style={{
            width: cell,
            height: cell,
            animationDelay: `${RING.indexOf(index) * STEP}s`,
          }}
        />
      ))}
    </span>
  );
}
