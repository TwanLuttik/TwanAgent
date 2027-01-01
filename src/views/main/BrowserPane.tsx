import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AddressBar, type AddressHandle } from "../../components/browser/AddressBar";
import { BrowserLauncher, ToolButton } from "../../components/browser/BrowserBits";
import { BrowserMenu, type BrowserMenuItem } from "../../components/browser/BrowserMenu";
import { BrowserStart, type LocalServer } from "../../components/browser/BrowserStart";
import { FindBar } from "../../components/browser/FindBar";
import { Symbol } from "../../components/Symbol";
import { Button } from "../../components/ui/button";
import { isMacOS } from "../../components/WindowButtons";
import { useBrowserHost, usePagePlacement, usePageSync, onPaneKey } from "../../hooks/useBrowserPage";
import { useListeningPorts } from "../../hooks/useListeningPorts";
import { useStableCallback } from "../../hooks/useStableCallback";
import { dataUrlToBlob } from "../../lib/annotation";
import { newBrowserTab, pageUrl, siteName, type BrowserTab } from "../../lib/browser";
import {
  canGoBack,
  failNotice,
  goBack,
  goForward,
  goTo,
  reloadPage,
  setPageWidth,
  showNotice,
  stopPage,
  useBrowserNotice,
  usePageStatus,
  zoomPage,
} from "../../lib/browser-pages";
import { findSaved, launcherShown, pageForChat, zoomLabel } from "../../lib/browser-prefs";
import { canReopenTab, closeTab, flipBookmark, saveBrowserPrefs, updateBrowser, useBookmarks, useBrowserPrefs, useBrowserTabs } from "../../lib/browser-store";
import { cn } from "../../lib/cn";
import { peekComposerDraft } from "../../lib/composer-draft";
import { OPEN_COMMAND_PALETTE_EVENT, type BrowserKey } from "../../lib/hotkeys";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { useMainSlice } from "./context";

function useBrowserSettings() {
  const { openSettings, setSettingsTab } = useMainSlice([], ["openSettings", "setSettingsTab"]);
  return useCallback(() => {
    setSettingsTab("browser");
    openSettings();
  }, [openSettings, setSettingsTab]);
}

/** Keeps one native page per open tab, and follows its address and title. */
export function BrowserHost() {
  const { browserCommand, openSettings } = useMainSlice([], ["browserCommand", "openSettings"]);
  useBrowserHost({
    toggle: () => browserCommand("toggle"),
    newTab: () => browserCommand("new"),
    reopen: () => browserCommand("reopen"),
    settings: () => openSettings(),
  });
  return null;
}

export function BrowserDock({ newChat }: { newChat: boolean }) {
  const { browserCommand } = useMainSlice([], ["browserCommand"]);
  const { launcher } = useBrowserPrefs();
  const tabs = useBrowserTabs();
  if (tabs.focused || !launcherShown(launcher, newChat)) return null;
  return <BrowserLauncher tabs={tabs.tabs.length} onOpen={() => browserCommand("show")} />;
}

const keys = (key: string, shift = false) => (isMacOS() ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`);

function useLocalServers(wanted: boolean): LocalServer[] {
  const { ports } = useListeningPorts();
  const signature = wanted && Array.isArray(ports) ? JSON.stringify(ports.map((row) => [row.port, row.name, row.label])) : "[]";
  return useMemo(() => {
    const seen = new Set<number>();
    const rows: LocalServer[] = [];
    for (const [port, name, label] of JSON.parse(signature) as [number, string, string][]) {
      const url = `http://localhost:${port}`;
      if (seen.has(port) || !pageUrl(url)) continue;
      seen.add(port);
      rows.push({ url, title: name || "Local server", detail: label || name || "" });
    }
    return rows;
  }, [signature]);
}

/** Toolbar plus the rectangle the native page is placed over. */
export function BrowserPane({ tab, covered, beside, insetEnd = false }: { tab: BrowserTab; covered: boolean; beside: boolean; insetEnd?: boolean }) {
  const { activeId, draft, addPromptImages, setDraft, browserCommand } = useMainSlice(
    ["activeId", "draft"],
    ["addPromptImages", "setDraft", "browserCommand"],
  );
  const { setFlash } = useApp();
  const prefs = useBrowserPrefs();
  const status = usePageStatus(tab.id);
  const notice = useBrowserNotice();
  const bookmarked = Boolean(findSaved(useBookmarks(), tab.url));
  const servers = useLocalServers(prefs.showServers);
  const openSettings = useBrowserSettings();
  const root = useRef<HTMLDivElement>(null);
  const hole = useRef<HTMLDivElement>(null);
  const address = useRef<AddressHandle>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [finding, setFinding] = useState(0);
  const [copied, setCopied] = useState(false);
  const closeMenu = useCallback(() => setMenu(false), []);

  const id = tab.id;
  const loaded = Boolean(tab.url) && status.open && status.phase !== "failed";
  const loading = status.phase === "loading";
  usePageSync(id);
  const still = usePagePlacement(id, hole, loaded && !covered);

  useEffect(() => {
    setFinding(0);
    setMenu(false);
    // Beside the chat, shortcuts follow focus. A new pane takes it.
    if (tab.url && root.current && !root.current.contains(document.activeElement)) root.current.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const toApp = () => void api.browserAct(id, "blur").catch(() => undefined);
  const toPage = () => {
    if (loaded) void api.browserAct(id, "focus").catch(() => undefined);
  };
  const go = (url: string, newTab: boolean) => {
    if (newTab && tab.url) updateBrowser((state) => newBrowserTab(state, url, undefined, id));
    else {
      goTo(id, url);
      root.current?.focus({ preventScroll: true });
    }
  };
  const bookmark = () => {
    if (tab.url) flipBookmark(tab.url, tab.title);
  };
  const copy = () => void navigator.clipboard.writeText(tab.url).then(() => setCopied(true), failNotice);
  const external = () => void api.openUrl(tab.url).catch(failNotice);
  const find = () => {
    if (loaded) setFinding((n) => n + 1);
  };
  const showChat = (text: string) => {
    if (beside) showNotice({ tone: "ok", text }, 2500);
    else {
      browserCommand("hide");
      setFlash({ kind: "ok", text });
    }
  };
  const sendLink = useStableCallback(async () => {
    const selection = loaded ? await api.browserSelection(id).catch(() => "") : "";
    const base = (peekComposerDraft(activeId) ?? draft ?? "").trimEnd();
    const text = pageForChat(tab.url, tab.title, selection ?? "");
    setDraft(base ? `${base}${selection?.trim() ? "\n\n" : " "}${text} ` : `${text} `);
    showChat(selection?.trim() ? "Added the selection to your message" : "Added the link to your message");
  });
  const sendShot = useStableCallback(async () => {
    try {
      const blob = dataUrlToBlob(await api.browserCapture(id, false));
      const name = `${siteName(tab.url).replace(/[^\w.-]+/g, "-") || "page"}.png`;
      void addPromptImages([new File([blob], name, { type: "image/png" })], activeId);
      showChat("Attached a screenshot to your message");
    } catch (err) {
      failNotice(err);
    }
  });

  const onKey = useStableCallback((key: BrowserKey) => {
    switch (key) {
      case "address":
        toApp();
        address.current?.focus();
        break;
      case "find":
        toApp();
        find();
        break;
      case "palette":
        toApp();
        window.dispatchEvent(new Event(OPEN_COMMAND_PALETTE_EVENT));
        break;
      case "close-tab":
        closeTab(id);
        break;
      case "reload":
      case "hard-reload":
        reloadPage(id, key === "hard-reload");
        break;
      case "bookmark":
        bookmark();
        break;
      case "zoom-in":
        zoomPage(id, 1);
        break;
      case "zoom-out":
        zoomPage(id, -1);
        break;
      case "zoom-reset":
        zoomPage(id, 0);
        break;
      case "back":
        goBack(id);
        break;
      case "forward":
        goForward(id);
        break;
    }
  });
  useEffect(() => (covered ? undefined : onPaneKey(onKey)), [covered, onKey]);

  const items: BrowserMenuItem[] = [
    { label: "New tab", icon: "plus", keys: keys("T"), run: () => browserCommand("new") },
    { label: "Reopen closed tab", icon: "clock", keys: keys("T", true), disabled: !canReopenTab(), run: () => browserCommand("reopen") },
    ...(prefs.home ? [{ label: "Home", icon: "globe", run: () => go(prefs.home, false) }] : []),
    "separator",
    { label: "Find in page", icon: "magnifyingglass", keys: keys("F"), disabled: !loaded, run: find },
    { label: "Reload without cache", icon: "arrow.clockwise", keys: keys("R", true), disabled: !loaded, run: () => reloadPage(id, true) },
    "separator",
    { label: "Copy link", icon: "link", disabled: !tab.url, run: copy },
    { label: "Add link or selection to chat", icon: "bubble.left", disabled: !tab.url, run: () => void sendLink() },
    ...(isMacOS() ? [{ label: "Add screenshot to chat", icon: "camera", disabled: !loaded, run: () => void sendShot() }] : []),
    { label: "Open in default browser", icon: "arrow.up.forward", disabled: !tab.url, run: external },
    { label: "Print…", icon: "doc", disabled: !loaded, run: () => void api.browserAct(id, "print").catch(failNotice) },
    "separator",
    { label: "Browser settings", icon: "gearshape", run: openSettings },
  ];

  return (
    <div ref={root} data-browser-pane="" tabIndex={-1} className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-canvas outline-none">
      <div className={cn("relative flex h-11 shrink-0 items-center gap-0.5 border-b border-line/40 px-2", insetEnd && "pr-11")}>
        <ToolButton icon="chevron.left" label="Back" keys={isMacOS() ? "⌘[" : "Alt+←"} disabled={!canGoBack(tab, status)} onClick={() => goBack(id)} />
        <ToolButton icon="chevron.right" label="Forward" keys={isMacOS() ? "⌘]" : "Alt+→"} disabled={!loaded || !status.forward} onClick={() => goForward(id)} />
        {loading ? (
          <ToolButton icon="xmark" label="Stop loading" onClick={() => stopPage(id)} />
        ) : (
          <ToolButton icon="arrow.clockwise" label="Reload" keys={keys("R")} disabled={!tab.url} onClick={(event) => reloadPage(id, event.shiftKey)} />
        )}
        <AddressBar
          key={id}
          tab={tab}
          servers={servers}
          bookmarked={bookmarked}
          handle={address}
          onGo={go}
          onBookmark={bookmark}
          onBlocked={(text) => showNotice({ tone: "err", text })}
        />
        {prefs.privateMode ? (
          <span title="Private browsing is on" className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-ink/[0.07] px-2 text-[11px] text-ink/80">
            <Symbol name="eye.slash" className="size-3" />
            <span className="hidden @lg:inline">Private</span>
          </span>
        ) : null}
        {loaded && status.width ? (
          <Chip label="Fill the pane" onClick={() => setPageWidth(id, 0)}>{`${status.width}px`}</Chip>
        ) : null}
        {loaded && status.zoom !== prefs.zoom ? (
          <Chip label="Reset zoom" onClick={() => zoomPage(id, 0)}>{zoomLabel(status.zoom)}</Chip>
        ) : null}
        <span className="hidden items-center gap-0.5 @xl:flex">
          <ToolButton icon={copied ? "checkmark" : "link"} label={copied ? "Copied" : "Copy link"} disabled={!tab.url} onClick={copy} />
          {isMacOS() ? <ToolButton icon="camera" label="Add screenshot to chat" disabled={!loaded} onClick={() => void sendShot()} /> : null}
          <ToolButton icon="arrow.up.forward" label="Open in default browser" disabled={!tab.url} onClick={external} />
        </span>
        <ToolButton
          icon={beside ? "arrow.up.left.and.arrow.down.right" : "rectangle.split.2x1"}
          label={beside ? "Expand browser" : "Show beside chat"}
          onClick={() => {
            saveBrowserPrefs({ layout: beside ? "full" : "side" });
            root.current?.focus({ preventScroll: true });
          }}
        />
        <ToolButton icon="plus" label="New tab" keys={keys("T")} onClick={() => browserCommand("new")} />
        <ToolButton ref={menuButton} icon="ellipsis" label="Browser menu" on={menu} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((open) => !open)} />
        <ToolButton icon={beside ? "xmark" : "bubble.left"} label={beside ? "Hide browser" : "Back to chat"} keys={keys("B", true)} onClick={() => browserCommand("hide")} />
        <BrowserMenu
          open={menu}
          anchor={menuButton}
          onClose={closeMenu}
          page={loaded}
          zoom={status.zoom}
          width={status.width}
          onZoom={(direction) => zoomPage(id, direction)}
          onWidth={(width) => setPageWidth(id, width)}
          items={items}
        />
        {loading ? (
          <div role="progressbar" aria-label="Loading page" className="pointer-events-none absolute inset-x-0 -bottom-px h-0.5">
            <div className="h-full rounded-r-full bg-accent transition-[width] duration-300 ease-out" style={{ width: `${Math.round(Math.max(0.08, status.progress) * 100)}%` }} />
          </div>
        ) : null}
      </div>
      {finding && loaded ? (
        <FindBar
          key={id}
          id={id}
          nonce={finding}
          onClose={() => {
            setFinding(0);
            root.current?.focus({ preventScroll: true });
            toPage();
          }}
        />
      ) : null}
      {notice ? (
        <div role="status" className="flex min-h-9 shrink-0 items-center gap-2 border-b border-line/40 bg-ink/[0.03] py-1 pr-2 pl-3 text-[12px]">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", notice.tone === "ok" ? "bg-ok" : notice.tone === "err" ? "bg-err" : "bg-muted")} />
          <span className="min-w-0 flex-1 truncate text-ink/85" title={notice.text}>{notice.text}</span>
          {notice.action ? (
            <Button
              size="sm"
              variant="toolbar"
              className="h-6!"
              onClick={() => {
                showNotice(null);
                notice.action?.run();
              }}
            >
              {notice.action.label}
            </Button>
          ) : null}
          <ToolButton icon="xmark" label="Dismiss" onClick={() => showNotice(null)} />
        </div>
      ) : null}
      <div className={cn("relative flex min-h-0 flex-1 justify-center", loaded && status.width ? "bg-sidebar" : "bg-canvas")}>
        <div
          ref={hole}
          className={cn("relative h-full min-w-0", loaded && status.width ? "max-w-full border-x border-line/40 box-content" : "flex-1")}
          style={loaded && status.width ? { width: status.width } : undefined}
        >
          {still ? <img src={still} alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full select-none" /> : null}
        </div>
        {!tab.url ? <BrowserStart servers={servers} onGo={go} onSettings={openSettings} /> : null}
        {tab.url && status.phase === "failed" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <Symbol name="exclamationmark.triangle" className="mb-1 size-6 text-muted" weight="regular" />
            <h2 className="m-0 text-[15px] font-medium text-ink">Can't open {siteName(tab.url)}</h2>
            <p className="m-0 max-w-sm text-[12px] leading-relaxed text-muted">{status.error}</p>
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="primary" onClick={() => reloadPage(id)}>Try again</Button>
              <Button size="sm" onClick={external}>Open in default browser</Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Chip({ label, onClick, children }: { label: string; onClick: () => void; children: string }) {
  return (
    <button type="button" title={label} aria-label={`${children}. ${label}`} onClick={onClick} className="h-6 shrink-0 cursor-pointer rounded-full bg-ink/[0.07] px-2 text-[11px] text-ink/80 tabular-nums hover:bg-ink/12">
      {children}
    </button>
  );
}
