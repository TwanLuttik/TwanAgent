import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Symbol } from "../Symbol";
import { cn } from "../../lib/cn";
import { controlTransition, fieldClass, focusRing, menuSurfaceClass, optionOffClass, optionOnClass } from "./styles";

export type OptionItem = {
  value: string;
  label: string;
  disabled?: boolean;
};

/**
 * Shadcn-style select: a field trigger and a menu of options.
 * The menu is portaled so a dialog's overflow does not clip it.
 */
export function OptionSelect({
  value,
  onValueChange,
  options,
  placeholder = "Select",
  label = "Options",
  disabled = false,
  flat = false,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly OptionItem[];
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  /** Borderless trigger that matches a flat Segmented control. */
  flat?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const listId = useId();
  const current = options.find((option) => option.value === value);

  function place() {
    const frame = trigger.current?.getBoundingClientRect();
    if (!frame) return;
    const below = window.innerHeight - frame.bottom - 8;
    const above = frame.top - 8;
    const openUp = below < 180 && above > below;
    const maxHeight = Math.max(120, Math.min(240, openUp ? above : below));
    setBox({
      top: openUp ? Math.max(8, frame.top - maxHeight - 4) : frame.bottom + 4,
      left: frame.left,
      width: frame.width,
      maxHeight,
    });
  }

  useEffect(() => {
    if (!open) return;
    place();
    function onDoc(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (trigger.current?.contains(target) || menu.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    function onLayout() {
      place();
    }
    // Capture, because a dialog panel stops mousedown from bubbling.
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onLayout);
    window.addEventListener("scroll", onLayout, true);
    return () => {
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onLayout);
      window.removeEventListener("scroll", onLayout, true);
    };
  }, [open]);

  return (
    <div className="relative">
      <button
        ref={trigger}
        type="button"
        disabled={disabled || options.length === 0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
        onClick={() => setOpen((next) => !next)}
        className={cn(
          flat
            ? cn("h-8 w-full cursor-pointer rounded-[8px] bg-ink/[0.05] px-2.5 text-[12px] hover:bg-ink/[0.08]", controlTransition, focusRing)
            : fieldClass,
          "flex items-center justify-between gap-2 text-left",
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate", current ? "text-ink" : "text-muted")}>
          {current?.label ?? placeholder}
        </span>
        <Symbol name="chevron.down" className={`size-3 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && box
        ? createPortal(
            <div
              ref={menu}
              id={listId}
              data-escape-layer
              role="listbox"
              onMouseDown={(event) => event.stopPropagation()}
              aria-label={label}
              style={{ top: box.top, left: box.left, width: box.width, maxHeight: box.maxHeight }}
              className={cn("no-scrollbar fixed z-[90] flex flex-col gap-1 overflow-auto p-1.5", menuSurfaceClass)}
            >
              {options.map((option) => {
                const on = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={on}
                    aria-disabled={option.disabled || undefined}
                    disabled={option.disabled}
                    onClick={() => {
                      if (option.disabled) return;
                      onValueChange(option.value);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex w-full shrink-0 items-center gap-3 rounded-[6px] py-1.5 pr-2.5 pl-2.5 text-left text-[13px]",
                      option.disabled ? "cursor-not-allowed text-muted" : on ? optionOnClass : optionOffClass,
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {on ? <Symbol name="checkmark" className="size-3.5 shrink-0 text-accent" /> : <span className="size-3.5 shrink-0" aria-hidden />}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
