import { memo, type ReactNode } from "react";
import { Symbol } from "../../components/Symbol";

/** Header that folds one part of the sidebar. */
export const SidebarSectionHeader = memo(function SidebarSectionHeader({
  label,
  open,
  count,
  controls,
  mark,
  onToggle,
}: {
  label: string;
  open: boolean;
  /** Shown while folded. */
  count: number;
  controls: string;
  /** Shown beside the count while folded. */
  mark?: ReactNode;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      onKeyDown={(event) => {
        if ((event.key === "ArrowLeft" && open) || (event.key === "ArrowRight" && !open)) {
          event.preventDefault();
          onToggle();
        }
      }}
      className="group/section flex h-6 w-full min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-left text-[11px] font-medium text-muted outline-none transition-colors duration-150 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/30 focus-visible:ring-inset motion-reduce:transition-none"
    >
      <Symbol
        name="chevron.right"
        className={`size-3 shrink-0 opacity-70 transition-transform duration-150 group-hover/section:opacity-100 motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
      />
      <span className="min-w-0 truncate">{label}</span>
      {open ? null : (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pr-0.5 font-normal text-muted/75 tabular-nums">
          {mark}
          {count}
        </span>
      )}
    </button>
  );
});
