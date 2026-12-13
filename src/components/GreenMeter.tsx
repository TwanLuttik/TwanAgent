import { useId, type ReactNode } from "react";
import { sparklinePath } from "../lib/machine-card";

/** Label on the left, reading on the right, green trace underneath. */
export function GreenMeter({
  label,
  value,
  note,
  children,
}: {
  label: string;
  value: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <span className="mt-2 block min-w-0">
      <span className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="text-muted">
          {label}
          {note ? <span className="ml-1.5 text-[10px]">{note}</span> : null}
        </span>
        <span className="truncate tabular-nums text-ink/85">{value}</span>
      </span>
      {children}
    </span>
  );
}

/** A green trace through 0–1 samples. Dotted for memory, filled for CPU. */
export function GreenSpark({ values, dotted = false }: { values: number[]; dotted?: boolean }) {
  const id = useId().replace(/:/g, "");
  const width = 196;
  const height = 22;
  const { line, area } = sparklinePath(values, width, height);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="mt-0.5 block h-5 w-full text-ok" aria-hidden>
      <defs>
        <pattern id={id} width="4" height="4" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.7" fill="currentColor" />
        </pattern>
        <clipPath id={`${id}-clip`}>
          <path d={area} />
        </clipPath>
      </defs>
      {dotted ? (
        <rect width={width} height={height} fill={`url(#${id})`} clipPath={`url(#${id}-clip)`} opacity="0.85" />
      ) : (
        <path d={area} fill="currentColor" opacity="0.18" />
      )}
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** A green share of the track. Disk turns amber once it is nearly full. */
export function GreenBar({ share, warn = false }: { share: number; warn?: boolean }) {
  const width = Math.max(0, Math.min(100, Math.round(share * 100)));
  return (
    <span className="mt-0.5 flex h-5 items-center">
      <span className="block h-1 w-full overflow-hidden rounded-full bg-white/10">
        <span className={`block h-full rounded-full ${warn ? "bg-warn" : "bg-ok"}`} style={{ width: `${width}%` }} />
      </span>
    </span>
  );
}
