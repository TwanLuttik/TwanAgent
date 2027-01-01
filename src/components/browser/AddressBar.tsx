import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { isLocalUrl, shortUrl, type BrowserTab } from "../../lib/browser";
import { resolveAddress, searchEngine, suggest, type Suggestion } from "../../lib/browser-prefs";
import { useBookmarks, useBrowserHistory, useBrowserPrefs } from "../../lib/browser-store";
import { cn } from "../../lib/cn";
import { Symbol } from "../Symbol";
import { isMacOS } from "../WindowButtons";
import { IconButton } from "../ui/button";
import { controlTransition, menuPanelClass, optionOffClass, optionOnClass, optionRowClass } from "../ui/styles";
import { SiteMark } from "./BrowserBits";

export type AddressHandle = { focus: () => void };

const ICONS: Partial<Record<Suggestion["kind"], string>> = { page: "globe", search: "magnifyingglass", server: "terminal", bookmark: "star.fill" };

export function AddressBar({
  tab,
  servers,
  bookmarked,
  handle,
  onGo,
  onBookmark,
  onBlocked,
}: {
  tab: BrowserTab;
  servers: { url: string; title: string }[];
  bookmarked: boolean;
  handle: Ref<AddressHandle>;
  onGo: (url: string, newTab: boolean) => void;
  onBookmark: () => void;
  onBlocked: (reason: string) => void;
}) {
  const prefs = useBrowserPrefs();
  const history = useBrowserHistory();
  const bookmarks = useBookmarks();
  const field = useRef<HTMLInputElement>(null);
  // Null while not editing, so the field follows the page.
  const [draft, setDraft] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const selecting = useRef(false);

  const focus = () => {
    field.current?.focus();
    field.current?.select();
  };
  useImperativeHandle(handle, () => ({ focus }));
  useEffect(() => {
    if (!tab.url) field.current?.focus();
    // Only when the start page appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, !tab.url]);

  const typed = draft !== null && draft.trim() && draft !== tab.url ? draft : "";
  const rows = useMemo(() => suggest(typed, prefs, { bookmarks, history, servers }), [typed, prefs, bookmarks, history, servers]);
  const engine = searchEngine(prefs).label;
  const picked = Math.min(index, rows.length - 1);

  function done() {
    setDraft(null);
    setIndex(0);
    // Focus stays in the pane, so browser shortcuts keep working beside the chat.
    const pane = field.current?.closest<HTMLElement>("[data-browser-pane]");
    if (pane) pane.focus({ preventScroll: true });
    else field.current?.blur();
  }

  function submit(row: Suggestion | undefined, newTab: boolean) {
    if (row) {
      done();
      onGo(row.url, newTab);
      return;
    }
    const target = resolveAddress(draft ?? tab.url, prefs);
    if (!target) return;
    if (target.kind === "blocked") return onBlocked(target.reason);
    done();
    onGo(target.url, newTab);
  }

  const editing = draft !== null;
  const icon = editing || !tab.url ? "magnifyingglass" : isLocalUrl(tab.url) ? "terminal" : tab.url.startsWith("https:") ? "lock" : "exclamationmark.triangle";
  const insecure = icon === "exclamationmark.triangle";

  return (
    <div className="relative mx-1 min-w-0 flex-1">
      <div
        className={cn(
          "flex h-7 items-center gap-2 rounded-[8px] bg-ink/[0.05] pr-1 pl-2.5",
          controlTransition,
          editing ? "bg-ink/[0.07] ring-2 ring-accent/30" : "hover:bg-ink/[0.08]",
        )}
      >
        <span title={insecure ? "This connection is not secure" : undefined} className={insecure ? "text-warn" : "text-muted"}>
          <Symbol name={icon} className="size-3" />
        </span>
        <input
          ref={field}
          role="combobox"
          aria-label="Address"
          aria-expanded={rows.length > 0}
          aria-controls="browser-suggestions"
          aria-autocomplete="list"
          aria-activedescendant={rows.length ? `browser-suggestion-${picked}` : undefined}
          placeholder={`Search ${engine} or enter an address`}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          value={draft ?? tab.url}
          onChange={(event) => {
            setDraft(event.target.value);
            setIndex(0);
          }}
          onFocus={(event) => {
            setDraft(tab.url);
            setIndex(0);
            event.currentTarget.select();
          }}
          onMouseDown={() => {
            selecting.current = document.activeElement !== field.current;
          }}
          onMouseUp={(event) => {
            // The click that focused the field would otherwise drop the selection.
            if (selecting.current) event.preventDefault();
            selecting.current = false;
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && rows.length) {
              event.preventDefault();
              setIndex((picked + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              submit(rows[picked], event.altKey || (isMacOS() ? event.metaKey : event.ctrlKey));
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (typed && tab.url) {
                setDraft(tab.url);
                requestAnimationFrame(() => field.current?.select());
              } else done();
            }
          }}
          className={cn("h-full min-w-0 flex-1 truncate bg-transparent text-[12px] outline-none placeholder:text-muted", editing ? "text-ink" : "text-ink/75")}
        />
        {tab.url && !typed ? (
          <IconButton
            tone="flat"
            size="sm"
            label={bookmarked ? "Remove bookmark" : "Bookmark this page"}
            aria-pressed={bookmarked}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onBookmark}
            className={bookmarked ? "text-accent!" : undefined}
          >
            <Symbol name={bookmarked ? "star.fill" : "star"} className="size-3.5" />
          </IconButton>
        ) : null}
      </div>
      {rows.length ? (
        <div id="browser-suggestions" role="listbox" aria-label="Suggestions" className={cn("absolute inset-x-0 top-full z-40 mt-1.5", menuPanelClass)}>
          {rows.map((row, i) => (
            <div
              key={row.url}
              id={`browser-suggestion-${i}`}
              role="option"
              aria-selected={i === picked}
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => setIndex(i)}
              onClick={(event) => submit(row, event.altKey || event.metaKey)}
              className={cn(optionRowClass, "h-8 cursor-pointer", i === picked ? optionOnClass : optionOffClass)}
            >
              <span className="flex size-4 shrink-0 items-center justify-center text-muted">
                {ICONS[row.kind] ? <Symbol name={ICONS[row.kind]!} className="size-3.5" /> : <SiteMark url={row.url} />}
              </span>
              <span className="max-w-[60%] shrink-0 truncate text-[12px] text-ink">
                {row.kind === "page" ? shortUrl(row.url) : row.title || shortUrl(row.url)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                {row.kind === "search" ? `Search ${engine}` : row.kind === "page" ? "Open" : row.title ? shortUrl(row.url) : ""}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
