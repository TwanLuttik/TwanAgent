import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  blurBrowser,
  browserTabLabel,
  closeBrowserTab,
  emptyBrowser,
  openBrowserUrl,
  pageUrl,
  selectBrowserTab,
  setBrowserPage,
} from "../browser.ts";

describe("pageUrl", () => {
  it("accepts http and https and trims them", () => {
    assert.equal(pageUrl(" https://example.com/a "), "https://example.com/a");
    assert.equal(pageUrl("http://localhost:3000"), "http://localhost:3000");
    assert.equal(pageUrl("http://example.com:1430"), "http://example.com:1430");
  });

  it("rejects anything that is not an http page", () => {
    assert.equal(pageUrl("file:///etc/passwd"), null);
    assert.equal(pageUrl("javascript:alert(1)"), null);
    assert.equal(pageUrl("https://evil.test\nopen"), null);
    assert.equal(pageUrl("notaurl"), null);
    assert.equal(pageUrl("https://"), null);
    assert.equal(pageUrl("http://localhost:1430"), null);
    assert.equal(pageUrl("http://127.0.0.1:1430/"), null);
    assert.equal(pageUrl("https://tauri.localhost/"), null);
    assert.equal(pageUrl("http://asset.localhost/x"), null);
  });
});

describe("openBrowserUrl", () => {
  it("opens a page as the focused tab", () => {
    const next = openBrowserUrl(emptyBrowser(), "https://example.com/docs", "one");
    assert.deepEqual(next.tabs.map((tab) => tab.url), ["https://example.com/docs"]);
    assert.equal(next.activeId, "one");
    assert.equal(next.focused, true);
  });

  it("selects a tab that already has that exact url", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://example.com/docs", "one");
    const blurred = blurBrowser(start);
    const next = openBrowserUrl(blurred, "https://example.com/docs", "two");
    assert.deepEqual(next.tabs.map((tab) => tab.id), ["one"]);
    assert.equal(next.activeId, "one");
    assert.equal(next.focused, true);
  });

  it("keeps a different path as a second tab", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://example.com", "one");
    const next = openBrowserUrl(start, "https://example.com/", "two");
    assert.deepEqual(next.tabs.map((tab) => tab.id), ["one", "two"]);
    assert.equal(next.activeId, "two");
  });

  it("leaves the tabs alone when the link cannot be opened", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://example.com", "one");
    assert.equal(openBrowserUrl(start, "javascript:alert(1)", "two"), start);
  });
});

describe("closeBrowserTab", () => {
  it("selects the neighbor when the open tab closes", () => {
    let state = openBrowserUrl(emptyBrowser(), "https://a.example", "a");
    state = openBrowserUrl(state, "https://b.example", "b");
    state = closeBrowserTab(state, "b");
    assert.deepEqual(state.tabs.map((tab) => tab.id), ["a"]);
    assert.equal(state.activeId, "a");
    assert.equal(state.focused, true);
  });

  it("keeps the open tab when another one closes", () => {
    let state = openBrowserUrl(emptyBrowser(), "https://a.example", "a");
    state = openBrowserUrl(state, "https://b.example", "b");
    state = closeBrowserTab(state, "a");
    assert.deepEqual(state.tabs.map((tab) => tab.id), ["b"]);
    assert.equal(state.activeId, "b");
  });

  it("returns to the chat when the last page closes", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://a.example", "a");
    assert.deepEqual(closeBrowserTab(start, "a"), emptyBrowser());
  });
});

describe("browser tab focus", () => {
  it("hides the page without dropping its tab", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://a.example", "a");
    const next = blurBrowser(start);
    assert.equal(next.focused, false);
    assert.equal(next.tabs.length, 1);
    assert.equal(blurBrowser(next), next);
  });

  it("shows a tab that is already open", () => {
    const start = blurBrowser(openBrowserUrl(emptyBrowser(), "https://a.example", "a"));
    const next = selectBrowserTab(start, "a");
    assert.equal(next.focused, true);
    assert.equal(next.activeId, "a");
    assert.equal(selectBrowserTab(next, "missing"), next);
  });

  it("names a page from its title, then its host", () => {
    assert.equal(browserTabLabel({ id: "a", url: "https://docs.example/guide", title: "Guide" }), "Guide");
    assert.equal(browserTabLabel({ id: "a", url: "https://docs.example/guide", title: "" }), "docs.example");
  });

  it("records where the page navigated", () => {
    const start = openBrowserUrl(emptyBrowser(), "https://a.example", "a");
    const next = setBrowserPage(start, "a", { url: "https://a.example/next", title: "Next" });
    assert.equal(next.tabs[0]?.url, "https://a.example/next");
    assert.equal(next.tabs[0]?.title, "Next");
    assert.equal(setBrowserPage(next, "missing", { title: "No" }), next);
    assert.equal(setBrowserPage(next, "a", { url: "javascript:alert(1)" }).tabs[0]?.url, "https://a.example/next");
  });
});
