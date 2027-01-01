import type { MouseEvent, ReactNode } from "react";
import { shortUrl, siteName } from "../../lib/browser";
import type { SavedPage } from "../../lib/browser-prefs";
import { forgetVisit, removeBookmark, useBookmarks, useBrowserHistory, useBrowserPrefs } from "../../lib/browser-store";
import { cn } from "../../lib/cn";
import { formatRelativeAge } from "../../lib/relative-time";
import { Symbol } from "../Symbol";
import { isMacOS } from "../WindowButtons";
import { IconButton } from "../ui/button";
import { controlTransition, focusRing } from "../ui/styles";
import { SiteMark } from "./BrowserBits";

export type LocalServer = { url: string; title: string; detail: string };

const STARTERS = [
  { url: "https://github.com", title: "GitHub" },
  { url: "https://developer.mozilla.org", title: "MDN" },
  { url: "https://stackoverflow.com", title: "Stack Overflow" },
  { url: "https://news.ycombinator.com", title: "Hacker News" },
];

export function BrowserStart({
  servers,
  onGo,
  onSettings,
}: {
  servers: LocalServer[];
  onGo: (url: string, newTab: boolean) => void;
  onSettings: () => void;
}) {
  const prefs = useBrowserPrefs();
  const bookmarks = useBookmarks();
  const history = useBrowserHistory();
  const recent = prefs.privateMode ? [] : history.slice(0, 8);
  const open = (url: string) => (event: MouseEvent) => onGo(url, event.metaKey || event.ctrlKey);
  const mod = isMacOS() ? "⌘" : "Ctrl+";

  return (
    <div className="@container absolute inset-0 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-[640px] gap-8 px-6 pt-[9vh] pb-10">
        <header className="grid justify-items-center gap-2 text-center">
          <span className="flex size-11 items-center justify-center rounded-[14px] bg-ink/[0.05] text-muted">
            <Symbol name={prefs.privateMode ? "eye.slash" : "globe"} className="size-5" weight="regular" />
          </span>
          <h2 className="m-0 mt-1 text-[16px] font-medium text-ink">{prefs.privateMode ? "Private browsing" : "Where to?"}</h2>
          <p className="m-0 max-w-sm text-[12px] leading-relaxed text-muted">
            {prefs.privateMode
              ? "Pages you visit aren't added to history, and their cookies are dropped when you close the tab."
              : "Type an address or a search above. A port like 3000 opens localhost:3000."}
          </p>
        </header>

        {servers.length ? (
          <Section title="Running locally">
            <div className="grid gap-2 @md:grid-cols-2">
              {servers.map((server) => (
                <button
                  key={server.url}
                  type="button"
                  title={server.detail || server.url}
                  onClick={open(server.url)}
                  className={cn("flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[10px] bg-ink/[0.04] px-3 py-2.5 text-left hover:bg-ink/[0.08]", controlTransition, focusRing)}
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-ok" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[12px] text-ink">{shortUrl(server.url)}</span>
                    <span className="block truncate text-[11px] text-muted">{server.detail || server.title}</span>
                  </span>
                </button>
              ))}
            </div>
          </Section>
        ) : null}

        {bookmarks.length || !recent.length ? (
          <Section title={bookmarks.length ? "Bookmarks" : "Suggestions"}>
            <div className="grid grid-cols-3 gap-2 @md:grid-cols-4">
              {(bookmarks.length ? bookmarks : STARTERS).map((page) => (
                <div key={page.url} className="group/tile relative min-w-0">
                  <button
                    type="button"
                    title={page.url}
                    onClick={open(page.url)}
                    className={cn("flex w-full cursor-pointer flex-col items-center gap-2 rounded-[12px] px-2 py-3 hover:bg-ink/[0.05]", controlTransition, focusRing)}
                  >
                    <SiteMark url={page.url} size="lg" />
                    <span className="w-full truncate text-center text-[12px] text-ink/85">{page.title || siteName(page.url)}</span>
                  </button>
                  {bookmarks.length ? (
                    <span className="absolute top-1 right-1 opacity-0 group-hover/tile:opacity-100 focus-within:opacity-100">
                      <IconButton tone="flat" size="sm" label={`Remove ${page.title || siteName(page.url)}`} onClick={() => removeBookmark(page.url)}>
                        <Symbol name="xmark" className="size-2.5" />
                      </IconButton>
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </Section>
        ) : null}

        {recent.length ? (
          <Section title="Recent">
            <ul className="m-0 -mx-2 grid list-none p-0">
              {recent.map((page) => (
                <RecentRow key={page.url} page={page} onClick={open(page.url)} />
              ))}
            </ul>
          </Section>
        ) : null}

        <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-[11px] text-muted">
          <span>{mod}L address</span>
          <span>{mod}T new tab</span>
          <span>{isMacOS() ? "⇧⌘T" : "Ctrl+Shift+T"} reopen tab</span>
          <button type="button" onClick={onSettings} className={cn("cursor-pointer rounded hover:text-ink", focusRing)}>
            Browser settings
          </button>
        </footer>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-2">
      <h3 className="m-0 text-[12px] font-medium text-muted">{title}</h3>
      {children}
    </section>
  );
}

function RecentRow({ page, onClick }: { page: SavedPage; onClick: (event: MouseEvent) => void }) {
  return (
    <li className="group/row relative flex items-center rounded-[8px] hover:bg-wash">
      <button type="button" title={page.url} onClick={onClick} className={cn("flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[8px] px-2 text-left", focusRing)}>
        <SiteMark url={page.url} />
        <span className="max-w-[65%] shrink-0 truncate text-[12px] text-ink/90">{page.title || shortUrl(page.url)}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{page.title ? siteName(page.url) : ""}</span>
        <span className="shrink-0 text-[11px] text-muted tabular-nums group-hover/row:invisible">{formatRelativeAge(new Date(page.at).toISOString())}</span>
      </button>
      <span className="absolute right-1.5 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
        <IconButton tone="flat" size="sm" label="Remove from history" onClick={() => forgetVisit(page.url)}>
          <Symbol name="xmark" className="size-2.5" />
        </IconButton>
      </span>
    </li>
  );
}
