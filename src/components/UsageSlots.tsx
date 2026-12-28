import type { TimelineSlice } from "../lib/account-forecast";

/**
 * The clock of one allowance window. Each cell is an hour or a day.
 * Elapsed cells are darker. This is time, not how full the allowance is.
 */
export function UsageSlots({
  slices,
  now,
}: {
  slices: TimelineSlice[];
  /** 0–1, where now sits between the window opening and the reset. */
  now: number;
}) {
  const cells = slices.length > 0 ? slices : [{ start: 0, span: 1, label: "" }];
  const at = Math.max(0, Math.min(1, now));
  const align = at < 0.08 ? "translate-x-0" : at > 0.92 ? "-translate-x-full" : "-translate-x-1/2";
  return (
    <div className="mt-2">
      <div className="relative mb-0.5 h-3 text-[10px] leading-3 font-medium text-ink">
        <span className={`absolute top-0 ${align}`} style={{ left: `${at * 100}%` }}>
          Now
        </span>
      </div>
      <div className="relative flex h-1.5 gap-0.5">
        {cells.map((slice) => (
          <Slot key={`${slice.start}:${slice.label}`} slice={slice} now={at} />
        ))}
        <span
          className="pointer-events-none absolute inset-y-[-2px] z-10 w-px -translate-x-1/2 bg-ink"
          style={{ left: `${at * 100}%` }}
          title="Now"
        />
      </div>
      <div className="relative mt-1 h-3 text-[10px] leading-3 tabular-nums text-muted">
        {cells.map((slice) =>
          slice.span >= 0.1 && slice.label ? (
            <span
              key={`${slice.start}:${slice.label}`}
              className="absolute truncate"
              style={{ left: `${slice.start * 100}%`, maxWidth: `${Math.max(slice.span, 0.12) * 100}%` }}
            >
              {slice.label}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}

function Slot({ slice, now }: { slice: TimelineSlice; now: number }) {
  const end = slice.start + slice.span;
  const passed = now >= end - 0.001;
  return (
    <span
      className={`h-full rounded-[2px] ${passed ? "bg-ink/20" : "bg-wash-strong"}`}
      style={{ width: `${slice.span * 100}%` }}
    />
  );
}
