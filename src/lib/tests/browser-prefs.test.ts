import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  browserTabLabel,
  closeBrowserTab,
  closeOtherBrowserTabs,
  blurBrowser,
  emptyBrowser,
  isLocalUrl,
  leaveStartPage,
  newBrowserTab,
  pageUrl,
  restoreBrowserTabs,
  returnToStartPage,
  saveBrowserTabs,
  setBrowserPage,
  shortUrl,
  showBrowser,
} from "../browser.ts";
import {
  DEFAULT_BROWSER_PREFS as prefs,
  HISTORY_LIMIT,
  launcherShown,
  linkTarget,
  pageForChat,
  parseBrowserPrefs,
  parseSavedPages,
  recordVisit,
  resolveAddress,
  retitleSaved,
  searchUrl,
  stepZoom,
  suggest,
  toggleBookmark,
  typedAddress,
  worthKeeping,
} from "../browser-prefs.ts";
import { browserHotkey } from "../hotkeys.ts";

describe("typedAddress", () => {
  it("fills in the scheme", () => {
    assert.equal(typedAddress("example.com"), "https://example.com");
    assert.equal(typedAddress("docs.rs/serde"), "https://docs.rs/serde");
    assert.equal(typedAddress("HTTPS://Example.com/a"), "https://Example.com/a");
    assert.equal(typedAddress("localhost:5173/app"), "http://localhost:5173/app");
    assert.equal(typedAddress("localhost"), "http://localhost");
    assert.equal(typedAddress("127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(typedAddress("[::1]:3000"), "http://[::1]:3000");
    assert.equal(typedAddress("myapp.test"), "http://myapp.test");
    assert.equal(typedAddress("devbox:8080"), "http://devbox:8080");
  });

  it("reads a port as localhost", () => {
    assert.equal(typedAddress("3000"), "http://localhost:3000");
    assert.equal(typedAddress(":80/health"), "http://localhost:80/health");
    assert.equal(typedAddress("2024"), null);
    assert.equal(typedAddress(":99999"), null);
  });

  it("leaves searches alone", () => {
    for (const text of ["react hooks", "tauri", "main.rs", "v1.2.3", "3.14", "dev@example.com", "what is a.b", "999.1.1.1"]) {
      assert.equal(typedAddress(text), null, text);
    }
  });
});

describe("resolveAddress", () => {
  it("searches, opens, or refuses", () => {
    assert.equal(resolveAddress("  ", prefs), null);
    assert.deepEqual(resolveAddress("a&b c", prefs), { kind: "search", url: "https://www.google.com/search?q=a%26b%20c" });
    assert.deepEqual(resolveAddress("example.com", prefs), { kind: "page", url: "https://example.com" });
    assert.equal(resolveAddress("javascript:alert(1)", prefs)?.kind, "blocked");
    assert.equal(resolveAddress("file:///etc/hosts", prefs)?.kind, "blocked");
    assert.equal(resolveAddress("localhost:1430", prefs)?.kind, "blocked");
  });

  it("uses a custom engine only when it is valid", () => {
    assert.equal(searchUrl("$&", { engine: "custom", customEngine: "https://s.example/?q=%s" }), "https://s.example/?q=%24%26");
    assert.ok(searchUrl("x", { engine: "custom", customEngine: "nope" }).startsWith("https://www.google.com/"));
  });
});

describe("browser prefs", () => {
  it("falls back on bad values", () => {
    assert.deepEqual(parseBrowserPrefs("{oops"), prefs);
    const got = parseBrowserPrefs(JSON.stringify({ links: "moon", zoom: 7, home: "javascript:x", history: false, sideShare: 5, layout: "side" }));
    assert.equal(got.links, "app");
    assert.equal(got.zoom, 1);
    assert.equal(got.home, "");
    assert.equal(got.history, false);
    assert.equal(got.sideShare, 0.75);
    assert.equal(got.layout, "side");
  });

  it("routes links", () => {
    const system = { ...prefs, links: "system" as const };
    assert.equal(linkTarget("https://example.com", prefs), "app");
    assert.equal(linkTarget("https://example.com", prefs, true), "system");
    assert.equal(linkTarget("https://example.com", system), "system");
    assert.equal(linkTarget("http://localhost:3000", system), "app");
    assert.equal(linkTarget("http://localhost:3000", { ...system, localInApp: false }), "system");
  });

  it("places the launcher and steps zoom", () => {
    assert.equal(launcherShown("new", true), true);
    assert.equal(launcherShown("new", false), false);
    assert.equal(launcherShown("always", false), true);
    assert.equal(launcherShown("off", true), false);
    assert.equal(stepZoom(1, 1), 1.1);
    assert.equal(stepZoom(1, -1), 0.9);
    assert.equal(stepZoom(3, 1), 3);
    assert.equal(stepZoom(0.5, -1), 0.5);
  });
});

describe("saved pages", () => {
  it("counts repeat visits and keeps the newest first", () => {
    let pages = recordVisit([], "https://a.example", "A", 1);
    pages = recordVisit(pages, "https://b.example/", "", 2);
    pages = recordVisit(pages, "https://a.example/", "", 3);
    assert.deepEqual(pages.map((p) => [p.title, p.visits]), [["A", 2], ["", 1]]);
    pages = retitleSaved(pages, "https://b.example", "B");
    assert.equal(pages[1]?.title, "B");
    assert.deepEqual(parseSavedPages(JSON.stringify(pages)), pages);
  });

  it("caps history and skips secrets", () => {
    let pages = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({ url: `https://a.example/${i}`, title: "", at: 0, visits: 1 }));
    pages = recordVisit(pages, "https://new.example", "", 1);
    assert.equal(pages.length, HISTORY_LIMIT);
    assert.equal(worthKeeping("https://a.example/cb?code=1&state=2"), false);
    assert.equal(worthKeeping("https://a.example/#access_token=1"), false);
    assert.equal(worthKeeping("https://user:pw@a.example/"), false);
    assert.equal(worthKeeping("https://a.example/?q=token"), true);
  });

  it("toggles bookmarks", () => {
    const one = toggleBookmark([], "https://a.example", "A", 1);
    assert.equal(one.length, 1);
    assert.deepEqual(toggleBookmark(one, "https://a.example/", "A", 2), []);
  });

  it("suggests saved pages after the typed action", () => {
    const bookmarks = toggleBookmark([], "https://docs.example/guide", "Guide", 1);
    const history = recordVisit(recordVisit([], "https://docs.example/guide", "Guide", 1), "https://other.example", "Docs elsewhere", 2);
    const rows = suggest("docs", prefs, { bookmarks, history });
    assert.deepEqual(rows.map((r) => r.kind), ["search", "bookmark", "history"]);
    assert.deepEqual(suggest("", prefs, { bookmarks, history }), []);
  });

  it("formats a page for chat", () => {
    assert.equal(pageForChat("https://a.example", "A [1]"), "[A 1](https://a.example)");
    assert.equal(pageForChat("https://a.example", "", "one\ntwo"), "> one\n> two\n\nhttps://a.example");
  });
});

describe("browser tabs", () => {
  it("starts on the start page and returns to it", () => {
    let state = showBrowser(emptyBrowser(), "", "a");
    assert.equal(browserTabLabel(state.tabs[0]!), "New tab");
    assert.equal(setBrowserPage(state, "a", { url: "https://late.example" }), state);
    state = leaveStartPage(state, "a", "https://a.example");
    assert.equal(state.tabs[0]?.fromStart, true);
    state = setBrowserPage(state, "a", { title: "A" });
    assert.equal(state.tabs[0]?.fromStart, true);
    assert.equal(returnToStartPage(state, "a").tabs[0]?.url, "");
  });

  it("reuses the last tab and honors a home page", () => {
    const state = showBrowser(emptyBrowser(), "https://home.example", "a");
    assert.equal(state.tabs[0]?.url, "https://home.example");
    const again = showBrowser(blurBrowser(state), "", "b");
    assert.equal(again.tabs.length, 1);
    assert.equal(again.focused, true);
  });

  it("inserts after a tab and closes in the background", () => {
    let state = newBrowserTab(emptyBrowser(), "https://a.example", "a");
    state = newBrowserTab(state, "https://b.example", "b");
    state = newBrowserTab(state, "https://c.example", "c", "a");
    assert.deepEqual(state.tabs.map((t) => t.id), ["a", "c", "b"]);
    assert.equal(closeBrowserTab(blurBrowser(state), "c").focused, false);
    assert.deepEqual(closeOtherBrowserTabs(state, "b").tabs.map((t) => t.id), ["b"]);
  });

  it("restores saved tabs without showing them", () => {
    const state = newBrowserTab(newBrowserTab(emptyBrowser(), "https://a.example", "a"), "", "b");
    const back = restoreBrowserTabs(saveBrowserTabs(state), () => "z");
    assert.deepEqual(back, { tabs: [{ id: "z", url: "https://a.example", title: "" }], activeId: "z", focused: false });
    assert.deepEqual(restoreBrowserTabs("nope"), emptyBrowser());
  });

  it("guards every spelling of the dev server", () => {
    assert.equal(pageUrl("http://[::1]:1430/"), null);
    assert.equal(pageUrl("http://localhost.:1430/"), null);
    assert.equal(pageUrl("http://0.0.0.0:1430/"), null);
    assert.equal(isLocalUrl("http://192.168.0.2"), true);
    assert.equal(isLocalUrl("https://10.example.com"), false);
    assert.equal(shortUrl("https://www.example.com/"), "example.com");
  });
});

describe("browserHotkey", () => {
  const key = (k: string, o = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  it("maps shortcuts", () => {
    assert.equal(browserHotkey(key("B", { metaKey: true, shiftKey: true }), true), "toggle");
    assert.equal(browserHotkey(key("l", { ctrlKey: true }), false), "address");
    assert.equal(browserHotkey(key("[", { metaKey: true }), true), "back");
    assert.equal(browserHotkey(key("ArrowRight", { altKey: true }), false), "forward");
    assert.equal(browserHotkey(key("l"), true), null);
    assert.equal(browserHotkey(key("k", { metaKey: true }), true), null);
    assert.equal(browserHotkey(key("t", { metaKey: true, repeat: true }), true), null);
  });
});
