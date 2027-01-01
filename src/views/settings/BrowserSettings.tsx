import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SiteMark } from "../../components/browser/BrowserBits";
import { Symbol } from "../../components/Symbol";
import { Button } from "../../components/ui/button";
import { useInnerEscape } from "../../components/ui/dialog";
import { OptionSelect } from "../../components/ui/option-select";
import { isMacOS } from "../../components/WindowButtons";
import { pageUrl, shortUrl, siteName } from "../../lib/browser";
import { unloadPages } from "../../lib/browser-pages";
import {
  DEFAULT_BROWSER_PREFS,
  filterSaved,
  findSaved,
  SEARCH_ENGINES,
  typedAddress,
  validEngine,
  ZOOM_STEPS,
  zoomLabel,
  type BrowserPrefs,
  type PopupMode,
  type SavedPage,
} from "../../lib/browser-prefs";
import {
  clearHistory,
  closeAllTabs,
  flipBookmark,
  forgetVisit,
  removeBookmark,
  renameBookmark,
  saveBrowserPrefs,
  useBookmarks,
  useBrowserHistory,
  useBrowserPrefs,
  useBrowserTabs,
} from "../../lib/browser-store";
import { cn } from "../../lib/cn";
import { formatRelativeAge } from "../../lib/relative-time";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { useMainSlice } from "../main/context";
import { Block, Choice, detailClass, Empty, flatFieldClass, Group, labelClass, Page, Row, Toggle } from "./SettingsChrome";
import { CopyAction, hoverActions, RowAction, SearchField, thisComputer } from "./SettingsList";

type Flag = { [K in keyof BrowserPrefs]: BrowserPrefs[K] extends boolean ? K : never }[keyof BrowserPrefs];

function PrefToggle({ prefs, flag, title, text }: { prefs: BrowserPrefs; flag: Flag; title: string; text: string }) {
  return <Toggle title={title} text={text} checked={prefs[flag]} onChange={(on) => saveBrowserPrefs({ [flag]: on })} />;
}

const keys = (key: string, shift = false) => (isMacOS() ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`);

const address = (text: string) => {
  const typed = typedAddress(text);
  return typed ? pageUrl(typed) : null;
};

const POPUPS: { value: PopupMode; label: string }[] = [
  { value: "tab", label: "New tab" },
  { value: "same", label: "Same tab" },
  { value: "system", label: "Default browser" },
  { value: "block", label: "Block" },
];

export function BrowserSettings() {
  const prefs = useBrowserPrefs();
  const tabs = useBrowserTabs();
  const { browserCommand, openInBrowser } = useMainSlice([], ["browserCommand", "openInBrowser"]);
  const mac = isMacOS();
  const changed = (Object.keys(DEFAULT_BROWSER_PREFS) as (keyof BrowserPrefs)[]).some(
    (key) => key !== "sideShare" && prefs[key] !== DEFAULT_BROWSER_PREFS[key],
  );

  return (
    <Page
      title="Browser"
      text="Read docs and check your running app without leaving TwanAgent."
      action={
        <Button size="sm" onClick={() => browserCommand("show")}>
          <Symbol name="globe" className="size-3.5" />
          Open browser
        </Button>
      }
    >
      <Group title="Links">
        <Choice
          title="Open links in"
          text={`${mac ? "⌘" : "Ctrl"}-click a link to open it in the other one.`}
          value={prefs.links}
          options={[
            { id: "app", label: "TwanAgent" },
            { id: "system", label: "Default browser" },
          ]}
          onChange={(links) => saveBrowserPrefs({ links })}
        />
        {prefs.links === "system" ? (
          <PrefToggle prefs={prefs} flag="localInApp" title="Keep local links in TwanAgent" text="Addresses like localhost:3000 still open here." />
        ) : null}
        <PrefToggle prefs={prefs} flag="pullsInApp" title="Open pull requests in TwanAgent" text="GitHub pull request links open in the built-in review view." />
      </Group>

      <Group title="Layout">
        <Choice
          title="Show pages"
          text="You can also switch from the browser toolbar."
          value={prefs.layout}
          options={[
            { id: "full", label: "Full width" },
            { id: "side", label: "Beside chat" },
          ]}
          onChange={(layout) => saveBrowserPrefs({ layout })}
        />
        <Choice
          title="Browser button"
          text={`Where the button at the top of a chat appears. ${keys("B", true)} always works.`}
          value={prefs.launcher}
          options={[
            { id: "new", label: "New chat" },
            { id: "always", label: "Every chat" },
            { id: "off", label: "Off" },
          ]}
          onChange={(launcher) => saveBrowserPrefs({ launcher })}
        />
        <Row title="Default zoom" text="Applies to every page.">
          <div className="w-28">
            <OptionSelect
              flat
              label="Default zoom"
              value={String(prefs.zoom)}
              options={ZOOM_STEPS.map((zoom) => ({ value: String(zoom), label: zoomLabel(zoom) }))}
              onValueChange={(zoom) => saveBrowserPrefs({ zoom: Number(zoom) })}
            />
          </div>
        </Row>
      </Group>

      <Group title="Search and tabs">
        <Row title="Search engine" text="Used when what you type isn't an address.">
          <div className="w-44">
            <OptionSelect
              flat
              label="Search engine"
              value={prefs.engine}
              options={[...SEARCH_ENGINES.map((row) => ({ value: row.id, label: row.label })), { value: "custom", label: "Custom" }]}
              onValueChange={(engine) => saveBrowserPrefs({ engine })}
            />
          </div>
        </Row>
        {prefs.engine === "custom" ? (
          <SavedField
            title="Search address"
            text="Put %s where the search terms go."
            saved={prefs.customEngine}
            placeholder="https://example.com/search?q=%s"
            invalid="Enter an http or https address that contains %s."
            parse={(text) => (validEngine(text) ? text : null)}
            onSave={(customEngine) => saveBrowserPrefs({ customEngine })}
          />
        ) : null}
        <SavedField
          title="Home page"
          text="Opens with each new tab. Leave empty for the start page."
          saved={prefs.home}
          placeholder="Start page"
          invalid="Enter a web address, like example.com or localhost:3000."
          parse={address}
          onSave={(home) => saveBrowserPrefs({ home })}
        />
        <PrefToggle prefs={prefs} flag="showServers" title="Show local servers" text="Lists servers your chats and terminals started on the start page." />
        <PrefToggle
          prefs={prefs}
          flag="restoreTabs"
          title="Reopen tabs on launch"
          text={prefs.privateMode ? "Tabs aren't kept while private browsing is on." : "Brings back the pages you had open."}
        />
        <Row title="Pop-ups" text="Links a page wants to open in a new window.">
          <div className="w-44">
            <OptionSelect flat label="Pop-ups" value={prefs.popups} options={POPUPS} onValueChange={(popups) => saveBrowserPrefs({ popups: popups as PopupMode })} />
          </div>
        </Row>
        <PrefToggle prefs={prefs} flag="downloads" title="Allow downloads" text="Files are saved to your Downloads folder." />
        {mac ? <PrefToggle prefs={prefs} flag="swipe" title="Swipe to go back and forward" text="Use two fingers on the trackpad." /> : null}
        {tabs.tabs.length ? (
          <Row title={tabs.tabs.length === 1 ? "1 tab open" : `${tabs.tabs.length} tabs open`}>
            <Button size="sm" onClick={closeAllTabs}>Close all</Button>
          </Row>
        ) : null}
      </Group>

      <Bookmarks onOpen={openInBrowser} />

      <Group title="Privacy">
        <PrefToggle
          prefs={prefs}
          flag="privateMode"
          title="Private browsing"
          text="Don't record history or keep cookies after a tab closes. Each tab has its own session. Open tabs reload when this changes."
        />
        <ClearData />
      </Group>

      <History prefs={prefs} onOpen={openInBrowser} />

      <Group
        title="Shortcuts"
        action={
          changed ? (
            <Button size="sm" variant="toolbar" className="h-7" onClick={() => saveBrowserPrefs(DEFAULT_BROWSER_PREFS)}>
              Reset settings
            </Button>
          ) : undefined
        }
      >
        <div className="grid grid-cols-2 gap-x-8 gap-y-2 px-3.5 py-2 text-[12px] text-muted">
          {[
            ["Show or hide browser", keys("B", true)],
            ["Go to address", keys("L")],
            ["New tab", keys("T")],
            ["Close tab", keys("W")],
            ["Reopen closed tab", keys("T", true)],
            ["Reload", keys("R")],
            ["Reload without cache", keys("R", true)],
            ["Find in page", keys("F")],
            ["Bookmark page", keys("D")],
            ["Back and forward", mac ? "⌘[  ⌘]" : "Alt+←  Alt+→"],
            ["Zoom in and out", `${keys("+")}  ${keys("−")}`],
            ["Reset zoom", keys("0")],
          ].map(([label, combo]) => (
            <div key={label} className="flex items-center justify-between gap-3">
              <span>{label}</span>
              <kbd className="rounded-[5px] bg-ink/[0.07] px-1.5 py-0.5 font-sans text-[11px] whitespace-pre text-ink/80">{combo}</kbd>
            </div>
          ))}
        </div>
      </Group>
    </Page>
  );
}

/** A one-line setting saved on Enter or when the field loses focus. Empty clears it. */
function SavedField({
  title,
  text,
  saved,
  placeholder,
  invalid,
  parse,
  onSave,
}: {
  title: string;
  text: string;
  saved: string;
  placeholder: string;
  invalid: string;
  parse: (text: string) => string | null;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(saved);
  const [bad, setBad] = useState(false);
  const latest = useRef({ draft, saved, parse, onSave });
  latest.current = { draft, saved, parse, onSave };
  useEffect(() => {
    setDraft(saved);
    setBad(false);
  }, [saved]);
  const commit = useCallback(() => {
    const now = latest.current;
    const value = now.draft.trim();
    if (value === now.saved) return setBad(false);
    const next = value ? now.parse(value) : "";
    setBad(next === null);
    if (next === null) return;
    setDraft(next);
    now.onSave(next);
  }, []);
  // Closing Settings unmounts the field without a blur.
  useEffect(() => commit, [commit]);
  return (
    <Row title={title} text={bad ? invalid : text}>
      <input
        aria-label={title}
        aria-invalid={bad}
        spellCheck={false}
        autoComplete="off"
        value={draft}
        placeholder={placeholder}
        onChange={(event) => {
          setDraft(event.target.value);
          setBad(false);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        className={cn(flatFieldClass, "w-64 placeholder:text-muted", bad && "ring-2 ring-err/50")}
      />
    </Row>
  );
}

function PageRow({ page, meta, onOpen, children }: { page: SavedPage; meta?: string; onOpen: (url: string) => void; children: ReactNode }) {
  return (
    <div className="group/row flex items-center gap-1 rounded-[8px] px-3.5 py-1.5 hover:bg-wash">
      <button type="button" title={page.url} onClick={() => onOpen(page.url)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left outline-none">
        <SiteMark url={page.url} />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate", labelClass)}>{page.title || siteName(page.url)}</span>
          <span className={cn("block truncate", detailClass)}>{shortUrl(page.url)}</span>
        </span>
        {meta ? <span className="shrink-0 pr-1 text-[11px] text-muted tabular-nums">{meta}</span> : null}
      </button>
      <CopyAction text={page.url} label="Copy link" className={hoverActions} />
      {children}
    </div>
  );
}

function Bookmarks({ onOpen }: { onOpen: (url: string) => void }) {
  const bookmarks = useBookmarks();
  const [adding, setAdding] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ url: string; title: string } | null>(null);
  const editRef = useRef<HTMLInputElement>(null);
  useInnerEscape(editRef, Boolean(editing), () => setEditing(null));

  function add() {
    const url = address(adding);
    if (!url) return setError("Enter a web address, like example.com or localhost:3000.");
    if (findSaved(bookmarks, url)) return setError("That page is already bookmarked.");
    flipBookmark(url, "");
    setAdding("");
    setError("");
  }
  function rename() {
    if (editing) renameBookmark(editing.url, editing.title);
    setEditing(null);
  }

  return (
    <Group title="Bookmarks" note={bookmarks.length ? String(bookmarks.length) : undefined}>
      <Block>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <input
            aria-label="Bookmark address"
            placeholder="Add an address"
            spellCheck={false}
            value={adding}
            onChange={(event) => {
              setAdding(event.target.value);
              setError("");
            }}
            className={cn(flatFieldClass, "min-w-0 flex-1 placeholder:text-muted")}
          />
          <Button type="submit" disabled={!adding.trim()}>Add</Button>
        </form>
        {error ? <p role="alert" className="m-0 mt-1.5 text-[12px] text-err">{error}</p> : null}
      </Block>
      {!bookmarks.length ? <Empty>Star a page in the address bar to keep it here and on the start page.</Empty> : null}
      {bookmarks.map((page) =>
        editing?.url === page.url ? (
          <Block key={page.url}>
            <input
              ref={editRef}
              autoFocus
              aria-label="Bookmark name"
              value={editing.title}
              onChange={(event) => setEditing({ url: page.url, title: event.target.value })}
              onBlur={rename}
              onKeyDown={(event) => {
                if (event.key === "Enter") rename();
              }}
              className={cn(flatFieldClass, "w-full")}
            />
          </Block>
        ) : (
          <PageRow key={page.url} page={page} onOpen={onOpen}>
            <RowAction icon="pencil" label="Rename bookmark" className={hoverActions} onClick={() => setEditing({ url: page.url, title: page.title || siteName(page.url) })} />
            <RowAction icon="trash" label="Remove bookmark" danger className={hoverActions} onClick={() => removeBookmark(page.url)} />
          </PageRow>
        ),
      )}
    </Group>
  );
}

function History({ prefs, onOpen }: { prefs: BrowserPrefs; onOpen: (url: string) => void }) {
  const history = useBrowserHistory();
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const rows = filterSaved(history, query);
  return (
    <Group
      title="History"
      action={
        history.length ? (
          <Button size="sm" variant="toolbar" className="h-7" onClick={clearHistory}>
            Clear all
          </Button>
        ) : undefined
      }
    >
      <PrefToggle prefs={prefs} flag="history" title="Remember visited pages" text={`Saved on ${thisComputer()} and suggested in the address bar.`} />
      {history.length > 5 ? (
        <Block>
          <SearchField value={query} onChange={setQuery} label="Search history" />
        </Block>
      ) : null}
      {!rows.length && (prefs.history || history.length) ? <Empty>{query ? "No pages match." : "No pages visited yet."}</Empty> : null}
      <div className={all ? "max-h-96 overflow-y-auto" : undefined}>
        {(all ? rows : rows.slice(0, 5)).map((page) => (
          <PageRow key={page.url} page={page} meta={formatRelativeAge(new Date(page.at).toISOString())} onOpen={onOpen}>
            <RowAction icon="trash" label="Remove from history" danger className={hoverActions} onClick={() => forgetVisit(page.url)} />
          </PageRow>
        ))}
      </div>
      {!all && rows.length > 5 ? (
        <Block>
          <Button size="sm" variant="toolbar" className="h-7" onClick={() => setAll(true)}>
            Show all {rows.length}
          </Button>
        </Block>
      ) : null}
    </Group>
  );
}

function ClearData() {
  const { setFlash } = useApp();
  const [phase, setPhase] = useState<"idle" | "confirm" | "clearing">("idle");
  function clear() {
    setPhase("clearing");
    api
      .browserClearData()
      .then(() => {
        unloadPages();
        setFlash({ kind: "ok", text: "Cleared browsing data." });
      })
      .catch((err) => setFlash({ kind: "err", text: String(err) }))
      .finally(() => setPhase("idle"));
  }
  return (
    <Row
      title="Cookies and site data"
      text={phase === "idle" ? (isMacOS() ? "Sign-ins, storage, and cached files from sites you visited." : "Cookies from sites you visited.") : "This signs you out of every site in the built-in browser."}
    >
      {phase === "idle" ? (
        <Button size="sm" onClick={() => setPhase("confirm")}>Clear…</Button>
      ) : (
        <>
          <Button size="sm" disabled={phase === "clearing"} onClick={() => setPhase("idle")}>Cancel</Button>
          <Button size="sm" variant="danger" disabled={phase === "clearing"} onClick={clear}>
            {phase === "clearing" ? "Clearing…" : "Clear data"}
          </Button>
        </>
      )}
    </Row>
  );
}
