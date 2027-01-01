import { useEffect, useRef, useState, type RefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { isMacOS } from "../components/WindowButtons";
import { activeBrowserTab, newBrowserTab } from "../lib/browser";
import {
  applyDefaultZoom,
  ensurePage,
  failNotice,
  goTo,
  pageIsOpen,
  pageMoved,
  pageTitled,
  placePage,
  prunePages,
  resetPages,
  showNotice,
  syncPage,
  unloadPages,
  usePageStatus,
} from "../lib/browser-pages";
import { browserPrefs, browserTabs, onBrowserPrefs, updateBrowser, useBrowserTabs } from "../lib/browser-store";
import { browserHotkey, type BrowserKey } from "../lib/hotkeys";
import * as api from "../lib/tauri";

/* Shortcuts reach the pane on screen through here. */
let paneKeys: ((key: BrowserKey) => void) | null = null;

export function onPaneKey(handler: (key: BrowserKey) => void) {
  paneKeys = handler;
  return () => {
    if (paneKeys === handler) paneKeys = null;
  };
}

const COVERS = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']";

function shown(node: Element): boolean {
  // Docs stays mounted, hidden, after it closes.
  return !node.closest("[aria-hidden='true'], [inert]") && node.getClientRects().length > 0;
}

/** Some dialogs skip `aria-modal` but still sit on a scrim over the whole window. */
function isModal(node: Element): boolean {
  if (node.getAttribute("aria-modal") === "true" || node.getAttribute("role") === "alertdialog") return true;
  if (node.getAttribute("role") !== "dialog") return false;
  for (let el: Element | null = node; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).position !== "fixed") continue;
    const box = el.getBoundingClientRect();
    return box.width >= window.innerWidth - 2 && box.height >= window.innerHeight - 2;
  }
  return false;
}

export function modalOpen(): boolean {
  return [...document.querySelectorAll("[role='dialog'], [role='alertdialog']")].some((node) => shown(node) && isModal(node));
}

/** Whether something the app drew would end up under the native page. */
function covers(area: DOMRect, own: Element): boolean {
  for (const node of document.querySelectorAll(COVERS)) {
    if (own.contains(node) || !shown(node)) continue;
    if (isModal(node)) return true;
    const box = node.getBoundingClientRect();
    if (box.width && box.height && box.left < area.right && box.right > area.left && box.top < area.bottom && box.bottom > area.top) return true;
  }
  return false;
}

function openPopup(id: string, url: string) {
  const state = browserTabs();
  // Only the page in front may open another.
  if (activeBrowserTab(state)?.id !== id) return;
  switch (browserPrefs().popups) {
    case "tab":
      return updateBrowser((now) => newBrowserTab(now, url, undefined, id));
    case "same":
      return goTo(id, url);
    case "system":
      return void api.openUrl(url).catch(failNotice);
    case "block":
      return showNotice(
        { tone: "info", text: `Blocked a pop-up to ${new URL(url).host}.`, action: { label: "Open", run: () => updateBrowser((now) => newBrowserTab(now, url, undefined, id)) } },
        8000,
      );
  }
}

type Download = { id: string; phase: "started" | "done" | "failed" | "blocked"; name: string };

function noteDownload({ phase, name }: Download) {
  if (phase === "started") showNotice({ tone: "info", text: `Downloading ${name}…` }, 15000);
  else if (phase === "done") {
    showNotice(
      { tone: "ok", text: `Downloaded ${name}`, action: { label: isMacOS() ? "Show in Finder" : "Show in folder", run: () => void api.browserRevealDownload().catch(failNotice) } },
      8000,
    );
  } else if (phase === "failed") showNotice({ tone: "err", text: `${name} didn't finish downloading.` });
  else showNotice({ tone: "info", text: `Blocked the download of ${name}.` });
}

/** Keeps native pages in step with the tabs and routes browser shortcuts. */
export function useBrowserHost(handlers: {
  toggle: () => void;
  newTab: () => void;
  reopen: () => void;
  settings: () => void;
}) {
  const tabs = useBrowserTabs();
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    resetPages();
    let gone = false;
    const stops: (() => void)[] = [];
    const on = <T,>(event: string, fn: (payload: T) => void) =>
      void listen<T>(event, (e) => fn(e.payload)).then((stop) => (gone ? stop() : stops.push(stop)), () => undefined);
    const route = (key: BrowserKey, fromPage: boolean) => {
      if (key === "toggle") latest.current.toggle();
      else if (key === "new-tab") latest.current.newTab();
      else if (key === "reopen-tab") latest.current.reopen();
      else if (key === "settings") {
        if (fromPage) void api.browserAct("", "blur").catch(() => undefined);
        latest.current.settings();
      } else paneKeys?.(key);
    };
    on<{ id: string; url: string; loading?: boolean }>("browser-location", (e) => pageMoved(e.id, e.url, Boolean(e.loading)));
    on<{ id: string; title: string }>("browser-title", (e) => pageTitled(e.id, e.title));
    on<{ id: string; url: string }>("browser-popup", (e) => openPopup(e.id, e.url));
    on<Download>("browser-download", noteDownload);
    on<{ id: string; key: BrowserKey }>("browser-key", (e) => {
      if (activeBrowserTab(browserTabs())?.id === e.id) route(e.key, true);
    });

    const onKey = (event: KeyboardEvent) => {
      const key = browserHotkey(event, isMacOS());
      if (!key || modalOpen()) return;
      const target = event.target instanceof Element ? event.target : null;
      const global = key === "toggle";
      if (!global && !paneKeys) return;
      if (target?.closest(".xterm, .cm-editor")) return;
      // Beside the chat, the chat keeps its own keys.
      if (!global && browserPrefs().layout === "side" && !target?.closest("[data-browser-pane]")) return;
      event.preventDefault();
      event.stopPropagation();
      route(key, false);
    };
    window.addEventListener("keydown", onKey, true);

    let seen = browserPrefs();
    const configure = () => void api.browserConfigure(seen.downloads, seen.swipe).catch(() => undefined);
    configure();
    const stopPrefs = onBrowserPrefs(() => {
      const before = seen;
      seen = browserPrefs();
      if (before.downloads !== seen.downloads || before.swipe !== seen.swipe) configure();
      if (before.zoom !== seen.zoom) applyDefaultZoom(seen.zoom);
      if (before.privateMode !== seen.privateMode) unloadPages();
    });
    return () => {
      gone = true;
      stops.forEach((stop) => stop());
      stopPrefs();
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  const active = activeBrowserTab(tabs);
  const status = usePageStatus(active?.id ?? "");
  useEffect(() => {
    prunePages(tabs.tabs);
    if (active) ensurePage(active);
  }, [tabs.tabs, active, status.phase]);
}

/** Whether keyboard focus is in the browser pane. */
export function focusInBrowser(): boolean {
  return Boolean(document.activeElement?.closest("[data-browser-pane]"));
}

export function usePageSync(id: string) {
  const { open, phase } = usePageStatus(id);
  useEffect(() => {
    if (!open || phase === "failed") return;
    void syncPage(id);
    const timer = window.setInterval(() => {
      if (!document.hidden) void syncPage(id);
    }, phase === "loading" ? 200 : 700);
    return () => window.clearInterval(timer);
  }, [id, open, phase]);
}

/**
 * Lays the native page over `hole`. The page draws above everything in the
 * window, so it steps aside for menus and dialogs. Returns a still of the
 * page to show meanwhile, where one can be taken.
 */
export function usePagePlacement(id: string, hole: RefObject<HTMLElement | null>, wanted: boolean): string {
  const [still, setStill] = useState("");
  useEffect(() => {
    const node = hole.current;
    if (!node || !wanted) {
      placePage(id, null);
      return;
    }
    let stop = false;
    let covered = false;
    let frame = 0;
    let visible = false;
    const hide = () => {
      visible = false;
      placePage(id, null);
    };
    const place = () => {
      frame = 0;
      if (stop) return;
      const box = node.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return hide();
      const now = covers(box, node);
      if (now) {
        if (covered) return;
        covered = true;
        if (!visible || !isMacOS()) return hide();
        void api
          .browserCapture(id, true)
          .then(async (src) => {
            const image = new Image();
            image.src = src;
            await image.decode().catch(() => undefined);
            if (stop || !covered) return;
            setStill(src);
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          })
          .catch(() => undefined)
          .then(() => {
            if (!stop && covered) hide();
          });
        return;
      }
      covered = false;
      visible = true;
      placePage(id, { x: box.left, y: box.top, width: box.width, height: box.height });
      // Kept a moment so the swap back does not flash.
      window.setTimeout(() => {
        if (!stop && !covered) setStill("");
      }, 120);
    };
    const soon = () => {
      if (!frame && !stop) frame = requestAnimationFrame(place);
    };
    const resize = new ResizeObserver(soon);
    resize.observe(node);
    if (node.parentElement) resize.observe(node.parentElement);
    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") return soon();
        for (const list of [record.addedNodes, record.removedNodes]) {
          for (const item of list) {
            if (item instanceof Element && (item.matches(COVERS) || item.querySelector(COVERS))) {
              soon();
              // Menus settle into place a frame or two after they mount.
              window.setTimeout(soon, 60);
              window.setTimeout(soon, 220);
              return;
            }
          }
        }
      }
    });
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-hidden", "inert", "aria-modal"] });
    window.addEventListener("resize", soon);
    // A neighbour that moves the pane without resizing it sends no event.
    const drift = window.setInterval(soon, 500);
    place();
    return () => {
      stop = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", soon);
      window.clearInterval(drift);
      setStill("");
      if (pageIsOpen(id)) placePage(id, null);
    };
  }, [id, hole, wanted]);
  return still;
}
