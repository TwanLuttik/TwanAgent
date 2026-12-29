import type { ButtonHTMLAttributes, ReactNode } from "react";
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

/** A quiet inset control for two or three choices. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { id: T; label: string }[];
  onChange: (id: T) => void;
}) {
  return (
    <div className="flex shrink-0 rounded-[6px] bg-inset p-0.5" role="group" aria-label={label}>
      {options.map((opt) => {
        const on = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(opt.id)}
            className={cn(
              "h-6 rounded-[4px] px-2 text-[12px]",
              controlTransition,
              focusRing,
              on ? "bg-panel font-medium text-ink shadow-[0_1px_2px_rgb(0_0_0/0.18)]" : "text-muted hover:text-ink",
            )}
          >
            {opt.label}
          </button>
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
