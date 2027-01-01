import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { cn } from "../../lib/cn";
import { stepRow } from "../../lib/model-menu";
import { Symbol } from "../Symbol";
import { menuFixedStyle, MODEL_MENU_EASE, sameMenuAnchor, scrollMenuRow, type MenuAnchor } from "./menuEase";

/** Shared look of the composer's pickers: models, projects, worktrees, and servers. */

export const PICKER = { search: 36, footer: 28, action: 37, pad: 12, head: 30, row: 29 } as const;

/** Height that fits a list without scrolling. */
export function pickerHeight(rows: number, sections: number, footer: number = PICKER.footer): number {
  return PICKER.search + PICKER.pad + footer + sections * PICKER.head + rows * PICKER.row - 8 - sections;
}

export const pickerListClass = "flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto p-1.5";
export const pickerHeadClass = "flex h-[22px] items-center gap-1.5 px-2 pb-0.5 text-[11px] font-semibold text-muted";
export const pickerRowsClass = "flex flex-col gap-px";
export const pickerFooterClass = "flex h-7 shrink-0 items-center gap-3 border-t border-ink/8 px-3.5 text-[11px] text-muted";
export const pickerActionBarClass = "flex shrink-0 items-center gap-2 border-t border-ink/8 px-1.5 py-1";
export const pickerMetaClass = "shrink-0 text-[11px] text-muted tabular-nums";

export function pickerRowClass({ hot, current = false, off = false, quiet = false }: { hot: boolean; current?: boolean; off?: boolean; quiet?: boolean }) {
  return cn(
    "flex h-7 items-center rounded-[7px] text-[12.5px] transition-colors duration-100",
    off ? "text-muted/50" : hot ? "bg-wash-strong text-ink" : current ? "bg-wash text-ink" : quiet ? "text-muted" : "text-ink/90",
  );
}

export function PickerCheck() {
  return <Symbol name="checkmark" className="size-3 shrink-0 text-accent" />;
}

export function PickerSearch({
  inputRef,
  value,
  label,
  controls,
  onChange,
  onKeyDown,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  label: string;
  controls: string;
  onChange: (next: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-ink/8 px-3.5">
      <Symbol name="magnifyingglass" className="size-3.5 shrink-0 text-muted" />
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={label}
        aria-label={label}
        role="combobox"
        aria-expanded
        aria-controls={controls}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-muted"
      />
      {value ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="-mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-wash text-muted hover:text-ink"
        >
          <Symbol name="xmark" className="size-2.5" />
        </button>
      ) : null}
    </div>
  );
}

export type PickerItem = {
  key: string;
  label: string;
  icon?: string;
  iconClass?: string;
  /** Extra words search looks through. */
  keywords?: string;
  title?: string;
  /** Short note beside the label. */
  note?: string;
  /** Right side of the row. */
  meta?: ReactNode;
  current?: boolean;
  quiet?: boolean;
  busy?: boolean;
  disabled?: boolean;
  /** A command rather than a choice. */
  action?: boolean;
  onPick: () => void;
};

export type PickerSection = { key: string; label: string; icon?: string; count?: number; items: PickerItem[] };

/** Every word of the query appears somewhere in the text. */
export function pickerMatches(query: string, text: string): boolean {
  const hay = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => hay.includes(word));
}

export function filterPicker(sections: PickerSection[], query: string): PickerSection[] {
  if (!query.trim()) return sections;
  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => !item.action && pickerMatches(query, `${item.label} ${item.keywords ?? ""}`)),
    }))
    .filter((section) => section.items.length);
}

/**
 * A searchable picker under a chip. Mount it to open it.
 * `sections` gets the query, so a caller can widen the list while searching.
 */
export function PickerMenu({
  anchor,
  label,
  placeholder,
  empty,
  align = "left",
  width,
  sections,
  action,
  footer,
  onClose,
}: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  placeholder: string;
  /** Shown when nothing matches. */
  empty: (query: string) => string;
  align?: "left" | "right";
  width: number;
  sections: (query: string) => PickerSection[];
  /** The command pinned under the list. */
  action?: (query: string) => PickerItem | null;
  /** Replaces the command, for example with a field. Escape then calls `onBack`. */
  footer?: { node: ReactNode; onBack: () => void } | null;
  onClose: () => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [frame, setFrame] = useState<{ anchor: MenuAnchor; above: boolean } | null>(null);
  const all = sections("");
  const [active, setActive] = useState<string | null>(
    () => all.flatMap((s) => s.items).find((item) => item.current && !item.disabled)?.key ?? null,
  );
  const needle = query.trim();
  const shown = needle ? sections(needle) : all;
  const command = footer ? null : (action?.(needle) ?? null);
  const items = [...shown.flatMap((s) => s.items), ...(command ? [command] : [])];
  const usable = items.filter((item) => !item.disabled && !item.busy);
  const hot = usable.find((item) => item.key === active) ?? (needle ? usable[0] : undefined);
  const close = useRef(onClose);
  close.current = onClose;
  const back = useRef(footer?.onBack);
  back.current = footer?.onBack;

  const foot = action || footer ? PICKER.action : PICKER.footer;
  const wanted = Math.min(340, pickerHeight(all.reduce((n, s) => n + s.items.length, 0), all.length, foot));
  const [held] = useState(wanted);
  // The list may still be loading when the menu opens.
  const height = Math.max(held, wanted, 150);

  useLayoutEffect(() => {
    const place = () => {
      const node = anchor.current;
      if (!node) return;
      const r = node.getBoundingClientRect();
      const next = { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
      const below = window.innerHeight - r.bottom;
      const above = below < height + 16 && r.top > below;
      setFrame((prev) => (prev && prev.above === above && sameMenuAnchor(prev.anchor, next) ? prev : { anchor: next, above }));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, height]);

  const mounted = frame != null;
  useLayoutEffect(() => {
    if (!mounted) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = menu.current;
    search.current?.focus({ preventScroll: true });
    const row = list.current?.querySelector<HTMLElement>("[data-current='true']");
    if (list.current && row) scrollMenuRow(list.current, row);
    return () => {
      const now = document.activeElement;
      if (!before?.isConnected || (now && now !== document.body && now.isConnected && !panel?.contains(now))) return;
      queueMicrotask(() => {
        const after = document.activeElement;
        if (!after || after === document.body) before.focus({ preventScroll: true });
      });
    };
  }, [mounted]);

  const replacing = footer != null;
  useEffect(() => {
    if (mounted && !replacing) search.current?.focus({ preventScroll: true });
  }, [mounted, replacing]);

  useEffect(() => {
    function onDoc(event: MouseEvent) {
      const target = event.target as Node;
      if (anchor.current?.contains(target) || menu.current?.contains(target)) return;
      close.current();
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (back.current) back.current();
      else close.current();
    }
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor]);

  if (!frame) return null;

  function searchFor(next: string) {
    setQuery(next);
    setActive(null);
    if (list.current) list.current.scrollTop = 0;
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = stepRow(usable.map((item) => item.key), hot?.key ?? null, event.key === "ArrowDown" ? 1 : -1);
      setActive(next);
      const row = [...(list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((el) => el.dataset.row === next);
      if (list.current && row) scrollMenuRow(list.current, row);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      hot?.onPick();
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      searchFor("");
    }
  }

  const row = (item: PickerItem, className = "w-full") => (
    <PickerRow key={item.key} item={item} hot={item.key === hot?.key} className={className} onHover={() => setActive(item.key)} />
  );

  const { above } = frame;
  const room = Math.max(140, (above ? frame.anchor.top : window.innerHeight - frame.anchor.bottom) - 16);
  const edge =
    align === "right"
      ? { right: Math.max(8, Math.min(window.innerWidth - frame.anchor.right, window.innerWidth - width - 8)) }
      : { left: Math.max(8, Math.min(frame.anchor.left, window.innerWidth - width - 8)) };
  const origin = above ? (align === "right" ? "origin-bottom-right" : "origin-bottom-left") : align === "right" ? "origin-top-right" : "origin-top-left";

  return createPortal(
    <motion.div
      ref={menu}
      role="dialog"
      aria-label={label}
      initial={{ opacity: 0, y: above ? 8 : -8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.18, ease: MODEL_MENU_EASE }}
      style={{
        ...menuFixedStyle(frame.anchor, above, align),
        ...edge,
        width,
        maxWidth: "calc(100vw - 16px)",
        height: Math.min(height, room),
        [above ? "marginBottom" : "marginTop"]: 2,
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
      }}
      className={`model-menu z-[80] flex flex-col overflow-hidden ${origin}`}
    >
      <PickerSearch inputRef={search} value={query} label={placeholder} controls={id} onChange={searchFor} onKeyDown={onKeyDown} />
      <div id={id} ref={list} role="listbox" aria-label={label} className={pickerListClass}>
        {shown.length ? (
          shown.map((section) => (
            <div key={section.key} role="group" aria-label={section.label} className="shrink-0">
              <div className={pickerHeadClass}>
                {section.icon ? <Symbol name={section.icon} className="size-3 shrink-0" /> : null}
                <span className="min-w-0 flex-1 truncate">{section.label}</span>
                {section.count != null ? <span className="font-normal text-muted/70 tabular-nums">{section.count}</span> : null}
              </div>
              <div className={pickerRowsClass}>{section.items.map((item) => row(item))}</div>
            </div>
          ))
        ) : (
          <p className="m-auto max-w-full truncate px-3 text-[12px] text-muted">{empty(needle)}</p>
        )}
      </div>
      {footer ? (
        <div className={pickerActionBarClass}>{footer.node}</div>
      ) : command ? (
        <div className={pickerActionBarClass}>{row(command, "min-w-0 flex-1")}</div>
      ) : (
        <div className={pickerFooterClass}>↑↓ move · ↵ select</div>
      )}
    </motion.div>,
    document.body,
  );
}

function PickerRow({ item, hot, className, onHover }: { item: PickerItem; hot: boolean; className: string; onHover: () => void }) {
  const blocked = Boolean(item.disabled || item.busy);
  return (
    <button
      type="button"
      role="option"
      tabIndex={-1}
      data-row={item.key}
      data-current={item.current ? "true" : undefined}
      aria-selected={Boolean(item.current)}
      aria-busy={item.busy || undefined}
      aria-disabled={blocked || undefined}
      title={item.title}
      onMouseMove={() => {
        if (!hot && !blocked) onHover();
      }}
      onClick={() => {
        if (!blocked) item.onPick();
      }}
      className={cn(
        pickerRowClass({ hot, current: item.current, off: item.disabled, quiet: item.quiet }),
        "shrink-0 gap-2 px-2 text-left",
        item.disabled ? "cursor-not-allowed" : item.busy ? "cursor-default" : "cursor-pointer",
        className,
      )}
    >
      {item.busy ? (
        <span aria-hidden className="size-3.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current/30 border-t-current" />
      ) : item.icon ? (
        <Symbol name={item.icon} className={cn("size-3.5 shrink-0", item.iconClass ?? (item.current ? "text-accent" : "text-muted"), item.disabled && "opacity-60")} />
      ) : null}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={cn("min-w-0 truncate", item.current && "font-medium")}>{item.label}</span>
        {item.current && !item.busy ? <PickerCheck /> : null}
        {item.note ? <span className="max-w-[45%] shrink-0 truncate text-[11px] text-muted/80">{item.note}</span> : null}
      </span>
      {item.meta != null ? <span className={cn(pickerMetaClass, "flex items-center gap-1.5", item.disabled && "opacity-70")}>{item.meta}</span> : null}
    </button>
  );
}
