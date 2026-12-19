import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Symbol } from "../../components/Symbol";
import { pageUrl, type BrowserTab } from "../../lib/browser";
import * as api from "../../lib/tauri";
import { useMain } from "./context";

/** Keeps one child webview per open tab, and follows its address and title. */
export function BrowserHost() {
  const { browser, noteBrowserPage, openBrowserLink } = useMain();
  const noteRef = useRef(noteBrowserPage);
  const openRef = useRef(openBrowserLink);
  noteRef.current = noteBrowserPage;
  openRef.current = openBrowserLink;
  const opened = useRef(new Set<string>());

  useEffect(() => {
    let gone = false;
    const stops: Array<() => void> = [];
    void listen<{ id: string; url: string }>("browser-location", (event) => {
      noteRef.current(event.payload.id, { url: event.payload.url });
    }).then((stop) => {
      if (gone) stop();
      else stops.push(stop);
    });
    void listen<{ id: string; title: string }>("browser-title", (event) => {
      noteRef.current(event.payload.id, { title: event.payload.title });
    }).then((stop) => {
      if (gone) stop();
      else stops.push(stop);
    });
    void listen<{ url: string }>("browser-popup", (event) => {
      openRef.current(event.payload.url);
    }).then((stop) => {
      if (gone) stop();
      else stops.push(stop);
    });
    return () => {
      gone = true;
      for (const stop of stops) stop();
    };
  }, []);

  useEffect(() => {
    const live = new Set(browser.tabs.map((tab) => tab.id));
    for (const tab of browser.tabs) {
      if (opened.current.has(tab.id)) continue;
      opened.current.add(tab.id);
      void api.browserOpen(tab.id, tab.url).catch(() => {
        opened.current.delete(tab.id);
      });
    }
    for (const id of opened.current) {
      if (live.has(id)) continue;
      opened.current.delete(id);
      void api.browserClose(id);
    }
  }, [browser.tabs]);

  return null;
}

/** Toolbar plus the rectangle the child webview is placed over. */
export function BrowserPane({ tab, covered }: { tab: BrowserTab; covered: boolean }) {
  const { noteBrowserPage } = useMain();
  const holeRef = useRef<HTMLDivElement>(null);
  const editing = useRef(false);
  const [draft, setDraft] = useState(tab.url);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing.current) setDraft(tab.url);
  }, [tab.url]);

  useEffect(() => {
    const id = tab.id;
    const url = tab.url;
    let stop = false;
    void api.browserOpen(id, url).catch((err: unknown) => {
      if (!stop) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      stop = true;
    };
    // The webview keeps its own history. A later address must not open it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);

  useEffect(() => {
    const hole = holeRef.current;
    if (!hole) return;
    const id = tab.id;
    let stop = false;
    const place = () => {
      if (stop) return;
      const rect = hole.getBoundingClientRect();
      const dialog = document.querySelector("[role='dialog']");
      const visible = !covered && !dialog && rect.width >= 1 && rect.height >= 1;
      void api.browserPlace(id, rect.x, rect.y, rect.width, rect.height, visible).catch(() => undefined);
    };
    const observer = new ResizeObserver(place);
    observer.observe(hole);
    let dialogOpen = Boolean(document.querySelector("[role='dialog']"));
    const mutations = new MutationObserver(() => {
      const next = Boolean(document.querySelector("[role='dialog']"));
      if (next === dialogOpen) return;
      dialogOpen = next;
      place();
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", place);
    place();
    return () => {
      stop = true;
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", place);
      void api.browserPlace(id, 0, 0, 0, 0, false);
    };
  }, [tab.id, covered]);

  function go(raw: string) {
    const next = pageUrl(raw);
    if (!next) return;
    setDraft(next);
    setError(null);
    noteBrowserPage(tab.id, { url: next, title: "" });
    void api.browserGo(tab.id, next).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line/40 px-2">
        <PaneButton label="Back" icon="chevron.left" onClick={() => void api.browserBack(tab.id)} />
        <PaneButton label="Forward" icon="chevron.right" onClick={() => void api.browserForward(tab.id)} />
        <PaneButton label="Reload" icon="arrow.clockwise" onClick={() => void api.browserReload(tab.id)} />
        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            go(draft);
          }}
        >
          <input
            value={draft}
            aria-label="Address"
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={() => {
              editing.current = true;
            }}
            onBlur={() => {
              editing.current = false;
              setDraft(tab.url);
            }}
            className="h-7 w-full rounded-md bg-inset px-2 font-mono text-[12px] text-ink outline-none"
          />
        </form>
        <PaneButton
          label="Open in browser"
          icon="arrow.up.forward"
          onClick={() => void api.openUrl(tab.url)}
        />
      </div>
      <div ref={holeRef} className="relative min-h-0 flex-1 bg-canvas">
        {error ? (
          <p className="pointer-events-none absolute inset-x-0 top-3 px-4 text-center text-[12px] text-muted">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function PaneButton({ label, icon, onClick }: { label: string; icon: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-wash hover:text-ink"
    >
      <Symbol name={icon} className="size-3.5" />
    </button>
  );
}

