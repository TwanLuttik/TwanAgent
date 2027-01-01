import type { ReactNode } from "react";
import { usageShareLabel } from "../../lib/usage";
import { Dot } from "../../views/usage/UsageChrome";

export type Part = { key: string; label: string; value: number; color: string };

export function Note({ children }: { children: ReactNode }) {
  return <p className="m-0 text-[12px] leading-relaxed text-muted">{children}</p>;
}

export function SubHead({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-baseline justify-between gap-3 text-[12px]">
      <span className="font-medium text-ink/80">{children}</span>
      {aside ? <span className="truncate text-muted tabular-nums">{aside}</span> : null}
    </div>
  );
}

/** One bar split into parts, with a legend under it. */
export function SplitBar({ parts, format = String }: { parts: Part[]; format?: (n: number) => string }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  return (
    <div>
      <div className="mb-3 flex h-2 gap-0.5 overflow-hidden rounded-full">
        {parts
          .filter((part) => part.value > 0)
          .map((part) => (
            <span key={part.key} className="min-w-0.5 basis-0" style={{ flexGrow: part.value, background: part.color }} />
          ))}
      </div>
      <div className="grid gap-2">
        {parts.map((part) => (
          <div key={part.key} className="flex items-center gap-2 text-[12px]">
            <Dot color={part.color} />
            <span className="min-w-0 flex-1 truncate text-muted">{part.label}</span>
            <span className="tabular-nums">{format(part.value)}</span>
            <span className="w-10 text-right text-[11px] text-muted tabular-nums">{usageShareLabel(part.value, total)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const ROW = "grid grid-cols-[minmax(0,1fr)_3rem_3.25rem_3.5rem] items-center gap-x-3";

/** A compact table: a label with a bar, then three numbers. */
export function MiniTable({
  heads,
  rows,
}: {
  heads: [string, string, string];
  rows: { key: string; label: string; share: number; color?: string; cells: [ReactNode, ReactNode, ReactNode] }[];
}) {
  return (
    <div className="grid grid-cols-1 gap-2 text-[12px]">
      <div className={`${ROW} text-right text-[11px] text-muted`}>
        <span />
        {heads.map((head) => (
          <span key={head}>{head}</span>
        ))}
      </div>
      {rows.map((row) => (
        <div key={row.key} className={ROW}>
          <span className="min-w-0">
            <span className="block truncate">{row.label}</span>
            <span className="mt-1 block h-1 overflow-hidden rounded-full bg-wash">
              <span
                className="block h-full rounded-full"
                style={{ width: `${Math.min(100, row.share * 100)}%`, background: row.color ?? "var(--color-accent)" }}
              />
            </span>
          </span>
          {row.cells.map((cell, i) => (
            <span key={i} className={`text-right tabular-nums ${i === 2 ? "text-ink" : "text-muted"}`}>
              {cell}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ListRow({ title, sub, right }: { title: string; sub: string; right: ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-1.5">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] text-ink" title={title}>
          {title}
        </span>
        {sub ? <span className="block truncate text-[11px] text-muted">{sub}</span> : null}
      </span>
      <span className="shrink-0 text-right text-[12px] text-muted tabular-nums">{right}</span>
    </div>
  );
}

export const join = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");
