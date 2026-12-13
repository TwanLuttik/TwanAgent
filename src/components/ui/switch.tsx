import { cn } from "../../lib/cn";

/** 32 by 18 switch face. Inline, so the track keeps its size inside a button. */
export function Switch({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-[18px] w-8 shrink-0 items-center rounded-full p-0.5 transition-colors",
        on ? "bg-accent" : "bg-ink/20 ring-1 ring-inset ring-ink/30",
      )}
    >
      <span
        className={cn(
          "size-3.5 rounded-full bg-white shadow-sm transition-transform",
          on && "translate-x-[14px]",
        )}
      />
    </span>
  );
}
