import { Fragment, type ButtonHTMLAttributes, type ReactNode } from "react";
import { useSlidingHighlight } from "../../hooks/useSlidingHighlight";
import { cn } from "../../lib/cn";
import { controlTransition, focusRing } from "./styles";

export function SideNav({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav
      className="settings-nav flex w-52 shrink-0 flex-col overflow-auto border-r px-2 py-3"
      aria-label={label}
    >
      {children}
    </nav>
  );
}

export function SideNavLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-2 pt-4 pb-1 text-[11px] font-medium tracking-[0.04em] text-muted/80 first:pt-1">
      {children}
    </div>
  );
}

export function NavItem({
  on,
  icon,
  label,
  hint,
  onClick,
}: {
  on: boolean;
  icon?: ReactNode;
  label: string;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={on ? "page" : undefined}
      title={hint}
      onClick={onClick}
      className={cn(
        "flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[13px]",
        controlTransition,
        focusRing,
        on ? "bg-select text-ink" : "text-muted hover:bg-wash hover:text-ink",
      )}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}

export const slideTransition =
  "transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";

const segmentLooks = {
  raised: {
    track: "rounded-[6px] bg-inset p-0.5",
    pill: "inset-y-0.5 rounded-[4px] bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.18)]",
    item: "h-6 rounded-[4px] px-2 text-[12px]",
  },
  /** A bare highlight with no track or shadow. */
  flat: {
    track: "",
    pill: "inset-y-0 rounded-[8px] bg-wash-strong",
    item: "h-7 rounded-[8px] px-2.5 text-[12px]",
  },
  tabs: {
    track: "",
    pill: "inset-y-0 rounded-[8px] bg-wash-strong",
    item: "h-7 rounded-[8px] px-2.5 text-[13px]",
  },
};

/** A quiet control for a few choices. The highlight slides to the one that is picked. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  look = "raised",
}: {
  label: string;
  value: T;
  options: readonly { id: T; label: string; badge?: ReactNode }[];
  onChange: (id: T) => void;
  look?: keyof typeof segmentLooks;
}) {
  const style = segmentLooks[look];
  const tabs = look === "tabs";
  const [ref, box] = useSlidingHighlight(value, options.map((opt) => `${opt.id}:${opt.label}`).join("|"));
  return (
    <div ref={ref} className={cn("relative flex shrink-0", style.track)} role={tabs ? "tablist" : "group"} aria-label={label}>
      <span
        aria-hidden
        className={cn("pointer-events-none absolute left-0", style.pill, slideTransition, !box && "hidden")}
        style={box ? { width: box.width, transform: `translateX(${box.x}px)` } : undefined}
      />
      {options.map((opt) => {
        const on = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            data-on={on || undefined}
            role={tabs ? "tab" : undefined}
            aria-selected={tabs ? on : undefined}
            aria-pressed={tabs ? undefined : on}
            onClick={() => onChange(opt.id)}
            className={cn(
              "relative flex flex-auto items-center justify-center gap-1.5 whitespace-nowrap",
              look !== "raised" && "cursor-pointer",
              style.item,
              controlTransition,
              focusRing,
              on ? "text-ink" : "text-muted hover:text-ink",
            )}
          >
            {/* The hidden bold copy holds the width, so picking a choice does not shift its neighbors. */}
            <span
              data-label={opt.label}
              className={cn(
                "inline-flex flex-col items-center after:invisible after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)_/_'']",
                on && "font-medium",
              )}
            >
              {opt.label}
            </span>
            {opt.badge}
          </button>
        );
      })}
    </div>
  );
}

/** The vertical form of tabs, for a sidebar. The highlight slides up and down to the picked section. */
export function SideTabs<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { id: T; label: string; group?: string; icon?: ReactNode; badge?: ReactNode }[];
  onChange: (id: T) => void;
}) {
  const [ref, box] = useSlidingHighlight(value, options.map((opt) => opt.id).join("|"));
  return (
    <div ref={ref} className="relative flex shrink-0 flex-col" role="tablist" aria-orientation="vertical" aria-label={label}>
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 rounded-[8px] bg-wash-strong",
          slideTransition,
          !box && "hidden",
        )}
        style={box ? { height: box.height, transform: `translateY(${box.y}px)` } : undefined}
      />
      {options.map((opt, index) => {
        const on = value === opt.id;
        const groupStart = opt.group && options[index - 1]?.group !== opt.group;
        return (
          <Fragment key={opt.id}>
            {groupStart ? (
              <div aria-hidden className={cn("px-2.5 pb-1.5 text-[11px] text-muted/80", index > 0 && "pt-5")}>
                {opt.group}
              </div>
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={on}
              data-on={on || undefined}
              onClick={() => onChange(opt.id)}
              className={cn(
                "relative flex h-8 shrink-0 cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px]",
                controlTransition,
                focusRing,
                on ? "font-medium text-ink" : "text-muted hover:text-ink",
              )}
            >
              {opt.icon}
              <span className="min-w-0 truncate">{opt.label}</span>
              {opt.badge ? <span className="ml-auto shrink-0 text-[11px] font-normal text-muted tabular-nums">{opt.badge}</span> : null}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/** Selectable row inside a dialog list. */
export function ListButton({
  selected = false,
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { selected?: boolean }) {
  return (
    <button
      type={type}
      className={cn(
        "block w-full rounded-[6px] px-2 py-1.5 text-left text-[13px] text-ink hover:bg-wash",
        controlTransition,
        focusRing,
        selected && "bg-select",
        className,
      )}
      {...props}
    />
  );
}
