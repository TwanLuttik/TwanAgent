import { useEffect, useRef } from "react";
import { Symbol } from "../../components/Symbol";
import { IconButton } from "../../components/ui/button";
import { searchShellClass } from "../../components/ui/styles";

export function SidebarSearch({
  query,
  onQuery,
  flush = false,
}: {
  query: string;
  onQuery: (next: string) => void;
  /** Drop the outer padding when the field sits in a toolbar. */
  flush?: boolean;
}) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "f" || !(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey) return;
      const target = ev.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("textarea, select"))) return;
      if (target instanceof HTMLInputElement && target !== field.current) return;
      ev.preventDefault();
      field.current?.focus();
      field.current?.select();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={flush ? "min-w-0 flex-1" : "relative z-20 px-2 pt-2 pb-1"}>
      <label className={searchShellClass}>
        <Symbol name="magnifyingglass" className="size-4 shrink-0" />
        <input
          ref={field}
          type="text"
          value={query}
          onChange={(ev) => onQuery(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === "Escape" && query) {
              ev.preventDefault();
              ev.stopPropagation();
              onQuery("");
            }
          }}
          placeholder="Search chats"
          aria-label="Search chats"
          className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[13px] leading-none text-ink outline-none placeholder:text-muted"
        />
        {query ? (
          <IconButton
            label="Clear search"
            size="sm"
            onClick={() => {
              onQuery("");
              field.current?.focus();
            }}
          >
            <Symbol name="xmark" className="size-2.5" />
          </IconButton>
        ) : null}
      </label>
    </div>
  );
}
