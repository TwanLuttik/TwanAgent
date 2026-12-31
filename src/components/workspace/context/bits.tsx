import type { ReactNode } from "react";
import { cn } from "../../../lib/cn";
import { formatTokenCount } from "../../../lib/context";
import { Symbol } from "../../Symbol";
import { controlTransition, focusRing } from "../../ui/styles";

export const surface = "rounded-[12px] bg-ink/[0.035] ring-1 ring-inset ring-ink/[0.06]";

/* index.css sets `font: inherit` on controls, so sizes live on an inner span. */
export const pressable = cn("cursor-pointer disabled:cursor-default", controlTransition, focusRing);
export const rowPress = cn(
  "block w-full cursor-pointer text-left outline-none hover:bg-ink/[0.04] focus-visible:bg-ink/[0.07] disabled:cursor-default disabled:hover:bg-transparent",
  controlTransition,
);

export function exact(tokens: number): string {
  return `${tokens.toLocaleString("en-US")} tokens`;
}

export function Section({
  title,
  note,
  aside,
  children,
}: {
  title: string;
  note?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <header className="mb-2.5 px-0.5">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <h3 className="text-[13px] font-medium text-ink">{title}</h3>
          {aside ? <div className="-mr-1.5 max-w-full">{aside}</div> : null}
        </div>
        {note ? <p className="mt-0.5 text-[12px] leading-[18px] text-muted">{note}</p> : null}
      </header>
      {children}
    </section>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <Symbol
      name="chevron.right"
      className={cn("size-2.5 text-muted transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
    />
  );
}

export function PartIcon({ icon, color }: { icon: string; color: string }) {
  return (
    <span
      className="flex size-7 shrink-0 items-center justify-center rounded-[8px]"
      style={{ color, background: `color-mix(in srgb, ${color} 15%, transparent)` }}
    >
      <Symbol name={icon} className="size-3.5" />
    </span>
  );
}

export function Amount({ tokens, share, stacked = false }: { tokens: number; share?: string; stacked?: boolean }) {
  return (
    <span
      className={cn("flex shrink-0 tabular-nums", stacked ? "flex-col items-end @min-[24rem]:flex-row @min-[24rem]:items-baseline @min-[24rem]:gap-2" : "items-baseline gap-2")}
      title={exact(tokens)}
    >
      <span className="text-[12px] text-ink/90">{formatTokenCount(tokens)}</span>
      {share != null ? (
        <span className={cn("text-right text-muted", stacked ? "text-[11px] @min-[24rem]:w-9 @min-[24rem]:text-[12px]" : "w-9 text-[12px]")}>{share}</span>
      ) : null}
    </span>
  );
}

export function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={cn(pressable, "-mx-1.5 rounded-[6px] px-1.5 py-0.5 text-muted hover:bg-wash hover:text-ink")}>
      <span className="text-[12px]">{children}</span>
    </button>
  );
}
