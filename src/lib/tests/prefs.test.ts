import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  clampSidebarWidth,
  currentModelId,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  loadLiveSocketDebug,
  loadPermission,
  loadSidebarWidth,
  loadSidebarCollapsed,
  loadProjectFavorites,
  loadSidebarFocus,
  loadSidebarList,
  loadSidebarSections,
  saveSidebarSection,
  clampSidebarRecentDays,
  loadSidebarRecentDays,
  saveSidebarRecentDays,
  DEFAULT_SIDEBAR_RECENT_DAYS,
  loadSidebarChatHold,
  saveSidebarChatHold,
  loadPaneCollapsed,
  loadPaneWidth,
  savePaneWidth,
  PANE_DEFAULT,
  PANE_MIN,
  loadExpandEdits,
  loadExpandToolCalls,
  loadWrapLines,
  loadFileHoverCard,
  loadActiveTab,
  loadCollapsedProjects,
  loadComposerDrafts,
  chatHomeFromTabs,
  clearFolderChatPointer,
  loadConversation,
  loadOpenTabs,
  loadRecentWorkspaces,
  loadWorkspace,
  loadPerfOverlay,
  loadScreenshotSize,
  loadSidebarAccountUsage,
  loadDitherBackground,
  loadGitChangesView,
  loadMarkdownOpenMode,
  loadOpenFileTree,
  savePermission,
  saveSidebarWidth,
  saveSidebarCollapsed,
  saveProjectFavorites,
  saveSidebarFocus,
  saveSidebarList,
  savePaneCollapsed,
  saveGitChangesView,
  pushRecentWorkspace,
  removeRecentWorkspace,
  rewriteStoredProjectPaths,
  saveActiveTab,
  saveCollapsedProjects,
  flushComposerDrafts,
  loadComposerPastes,
  saveComposerDraft,
  saveComposerPastes,
  scheduleComposerDraft,
  scheduleComposerPastes,
  saveConversation,
  saveOpenTabs,
  saveWorkspace,
  saveMarkdownOpenMode,
  saveOpenFileTree,
  setExpandEdits,
  setExpandToolCalls,
  setWrapLines,
  setFileHoverCard,
  setLiveSocketDebug,
  setPerfOverlay,
  saveSidebarAccountUsage,
  setScreenshotSize,
  setDitherBackground,
} from "../prefs.ts";

function mockStorage() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
}

describe("dither background", () => {
  beforeEach(() => {
    mockStorage();
    Object.defineProperty(globalThis, "document", {
      value: { documentElement: { dataset: {} as Record<string, string> } },
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { dispatchEvent: () => true },
      configurable: true,
    });
  });

  it("is on until it is turned off", () => {
    assert.equal(loadDitherBackground(), true);
    setDitherBackground(false);
    assert.equal(loadDitherBackground(), false);
    setDitherBackground(true);
    assert.equal(loadDitherBackground(), true);
  });
});

describe("sidebar width", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("clamps to the allowed range", () => {
    assert.equal(clampSidebarWidth(Number.NaN), SIDEBAR_DEFAULT);
    assert.equal(clampSidebarWidth(40), SIDEBAR_MIN);
    assert.equal(clampSidebarWidth(900), SIDEBAR_MAX);
    assert.equal(clampSidebarWidth(240.6), 241);
  });

  it("saves and reloads the sidebar width", () => {
    saveSidebarWidth(280);
    assert.equal(loadSidebarWidth(), 280);
  });

  it("falls back to the default when nothing is stored", () => {
    assert.equal(loadSidebarWidth(), SIDEBAR_DEFAULT);
  });

  it("clamps a stored value that is out of range", () => {
    localStorage.setItem("twanagent.sidebarWidth", "40");
    assert.equal(loadSidebarWidth(), SIDEBAR_MIN);
  });

  it("remembers threads or projects in the sidebar", () => {
    assert.equal(loadSidebarList(), "threads");
    saveSidebarList("projects");
    assert.equal(loadSidebarList(), "projects");
    saveSidebarList("threads");
    assert.equal(loadSidebarList(), "threads");
    localStorage.setItem("twanagent.sidebarList", "nope");
    assert.equal(loadSidebarList(), "threads");
  });

  it("opens every sidebar section until one is folded", () => {
    assert.deepEqual(loadSidebarSections(), { captains: false, chats: false, past: false });
    saveSidebarSection("past", true);
    assert.deepEqual(loadSidebarSections(), { captains: false, chats: false, past: true });
    saveSidebarSection("captains", true);
    saveSidebarSection("chats", true);
    saveSidebarSection("past", false);
    assert.deepEqual(loadSidebarSections(), { captains: true, chats: true, past: false });
  });

  it("remembers which chats stay active or were moved", () => {
    assert.deepEqual(loadSidebarChatHold(), { stay: [], returned: {}, parked: {} });
    const again = loadSidebarChatHold();
    assert.equal(again, loadSidebarChatHold());
    saveSidebarChatHold({ stay: ["a"], returned: { b: 5 }, parked: { c: 9 } });
    assert.deepEqual(loadSidebarChatHold(), { stay: ["a"], returned: { b: 5 }, parked: { c: 9 } });
    localStorage.setItem("twanagent.sidebarChatHold", "{");
    assert.deepEqual(loadSidebarChatHold(), { stay: [], returned: {}, parked: {} });
  });

  it("shows the last two days until a saved window replaces it", () => {
    assert.equal(DEFAULT_SIDEBAR_RECENT_DAYS, 2);
    assert.equal(loadSidebarRecentDays(), 2);
    assert.equal(clampSidebarRecentDays(Number.NaN), 2);
    assert.equal(clampSidebarRecentDays(0), 1);
    assert.equal(clampSidebarRecentDays(400), 365);
    saveSidebarRecentDays(14.2);
    assert.equal(loadSidebarRecentDays(), 14);
  });

  it("remembers when the sidebar or the right pane is collapsed", () => {
    assert.equal(loadSidebarCollapsed(), false);
    assert.equal(loadPaneCollapsed(), false);
    saveSidebarCollapsed(true);
    savePaneCollapsed(true);
    assert.equal(loadSidebarCollapsed(), true);
    assert.equal(loadPaneCollapsed(), true);
    saveSidebarCollapsed(false);
    savePaneCollapsed(false);
    assert.equal(loadSidebarCollapsed(), false);
    assert.equal(loadPaneCollapsed(), false);
  });
});

describe("markdown open mode", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to editor when nothing is stored", () => {
    assert.equal(loadMarkdownOpenMode(), "editor");
  });

  it("saves and reloads the viewer preference", () => {
    saveMarkdownOpenMode("viewer");
    assert.equal(loadMarkdownOpenMode(), "viewer");
  });

  it("treats unknown stored values as editor", () => {
    localStorage.setItem("twanagent.markdownOpen", "split");
    assert.equal(loadMarkdownOpenMode(), "editor");
  });
});

describe("git changes view", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to list when nothing is stored", () => {
    assert.equal(loadGitChangesView(), "list");
  });

  it("saves and reloads tree mode", () => {
    saveGitChangesView("tree");
    assert.equal(loadGitChangesView(), "tree");
  });

  it("treats unknown stored values as list", () => {
    localStorage.setItem("twanagent.gitChangesView", "grid");
    assert.equal(loadGitChangesView(), "list");
  });
});

describe("file hover card", () => {
  beforeEach(() => {
    mockStorage();
    Object.defineProperty(globalThis, "document", {
      value: { documentElement: { dataset: {} as Record<string, string> } },
      configurable: true,
    });
  });

  it("defaults to on when nothing is stored", () => {
    assert.equal(loadFileHoverCard(), true);
  });

  it("saves and reloads the preference", () => {
    setFileHoverCard(false);
    assert.equal(loadFileHoverCard(), false);
    setFileHoverCard(true);
    assert.equal(loadFileHoverCard(), true);
  });

  it("treats off/false/0 as disabled", () => {
    localStorage.setItem("twanagent.fileHoverCard", "off");
    assert.equal(loadFileHoverCard(), false);
    localStorage.setItem("twanagent.fileHoverCard", "false");
    assert.equal(loadFileHoverCard(), false);
    localStorage.setItem("twanagent.fileHoverCard", "0");
    assert.equal(loadFileHoverCard(), false);
  });
});

describe("expand tool calls", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to off when nothing is stored", () => {
    assert.equal(loadExpandToolCalls(), false);
  });

  it("ignores the old Design V2 switch", () => {
    localStorage.setItem("twanagent.designV2", "off");
    assert.equal(loadExpandToolCalls(), false);
    localStorage.setItem("twanagent.designV2", "on");
    assert.equal(loadExpandToolCalls(), false);
  });

  it("saves and reloads the preference", () => {
    setExpandToolCalls(true);
    assert.equal(loadExpandToolCalls(), true);
    setExpandToolCalls(false);
    assert.equal(loadExpandToolCalls(), false);
  });

  it("treats off/false/0 as disabled", () => {
    localStorage.setItem("twanagent.expandToolCalls", "off");
    assert.equal(loadExpandToolCalls(), false);
    localStorage.setItem("twanagent.expandToolCalls", "false");
    assert.equal(loadExpandToolCalls(), false);
    localStorage.setItem("twanagent.expandToolCalls", "0");
    assert.equal(loadExpandToolCalls(), false);
  });
});

describe("project path migration", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("rewrites the open project, recents, chats, and collapsed keys", () => {
    saveWorkspace("/App/projects/Demo/");
    pushRecentWorkspace("/App/projects/Demo");
    pushRecentWorkspace("/Users/me/code");
    saveConversation("/app/projects/demo", "chat-1");
    saveOpenTabs([
      { kind: "chat", id: "chat-1", workspace: "/app/projects/demo" },
      {
        kind: "split",
        id: "split-1",
        chatIds: ["chat-2", "chat-3"],
        workspaces: ["/app/projects/demo", "/app/projects/demo"],
        activePane: 1,
        leftShare: 0.4,
      },
    ]);
    saveActiveTab("chat:chat-1");
    saveCollapsedProjects(["/app/projects/demo"]);
    saveSidebarFocus("/app/projects/Demo/");
    saveProjectFavorites(["/app/projects/Demo", "/Users/me/code"]);
    rewriteStoredProjectPaths([
      { from: "/app/projects/Demo", to: "/Users/me/twanagent/projects/Demo" },
    ]);
    assert.equal(loadWorkspace(), "/Users/me/twanagent/projects/Demo");
    assert.deepEqual(loadRecentWorkspaces(), [
      "/Users/me/code",
      "/Users/me/twanagent/projects/Demo",
    ]);
    assert.equal(loadConversation("/Users/me/twanagent/projects/Demo"), "chat-1");
    assert.equal(loadConversation("/app/projects/demo"), "");
    assert.equal(chatHomeFromTabs("chat-2", loadOpenTabs()), "/Users/me/twanagent/projects/Demo");
    clearFolderChatPointer("/Users/me/twanagent/projects/Demo", "chat-1");
    assert.equal(loadConversation("/Users/me/twanagent/projects/Demo"), "");
    assert.deepEqual(loadOpenTabs(), [
      { kind: "chat", id: "chat-1", workspace: "/Users/me/twanagent/projects/Demo" },
      {
        kind: "split",
        id: "split-1",
        chatIds: ["chat-2", "chat-3"],
        workspaces: ["/Users/me/twanagent/projects/Demo", "/Users/me/twanagent/projects/Demo"],
        activePane: 1,
        leftShare: 0.4,
      },
    ]);
    assert.equal(loadActiveTab(), "chat:chat-1");
    assert.deepEqual(loadCollapsedProjects(), ["/users/me/twanagent/projects/demo"]);
    assert.equal(loadSidebarFocus(), "/Users/me/twanagent/projects/Demo");
    assert.deepEqual(loadProjectFavorites(), [
      "/Users/me/twanagent/projects/Demo",
      "/Users/me/code",
    ]);
  });
});

describe("open tabs", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("keeps one strip for every project", () => {
    saveOpenTabs([
      { kind: "chat", id: "a", workspace: "/App/projects/Demo" },
      { kind: "chat", id: "b", workspace: "/Users/me/other" },
      {
        kind: "split",
        id: "split-1",
        chatIds: ["c", "d"],
        workspaces: ["/App/projects/Demo", "/Users/me/other"],
        activePane: 0,
        leftShare: 0.35,
      },
    ]);
    assert.deepEqual(loadOpenTabs(), [
      { kind: "chat", id: "a", workspace: "/App/projects/Demo" },
      { kind: "chat", id: "b", workspace: "/Users/me/other" },
      {
        kind: "split",
        id: "split-1",
        chatIds: ["c", "d"],
        workspaces: ["/App/projects/Demo", "/Users/me/other"],
        activePane: 0,
        leftShare: 0.35,
      },
    ]);
  });

  it("folds tabs that were saved under each project into that strip", () => {
    localStorage.setItem(
      "twanagent.openTabs",
      JSON.stringify({
        "/demo": [
          { kind: "chat", id: "a" },
          { kind: "nope", id: "x" },
          { kind: "chat", id: "a" },
          { kind: "split", id: "split-1", chatIds: ["b", "c"], activePane: 3, leftShare: "wide" },
          { kind: "split", id: "", chatIds: ["c", "d"] },
        ],
        "/other": [{ kind: "chat", id: "d" }, { kind: "code" }],
      }),
    );
    assert.deepEqual(loadOpenTabs(), [
      { kind: "chat", id: "a", workspace: "/demo" },
      { kind: "split", id: "split-1", chatIds: ["b", "c"], workspaces: ["/demo", "/demo"], activePane: 0, leftShare: 0.5 },
      { kind: "chat", id: "d", workspace: "/other" },
      { kind: "code" },
    ]);
  });

  it("remembers the one selected tab", () => {
    saveActiveTab("split:split-1");
    assert.equal(loadActiveTab(), "split:split-1");
    saveActiveTab("");
    assert.equal(loadActiveTab(), "");
  });

  it("reads a selected tab that was stored per project", () => {
    saveWorkspace("/other");
    localStorage.setItem(
      "twanagent.activeTab",
      JSON.stringify({ "/demo": "chat:a", "/other": "chat:b" }),
    );
    assert.equal(loadActiveTab(), "chat:b");
  });

  it("clears the strip when the last tab closes", () => {
    saveOpenTabs([{ kind: "chat", id: "a", workspace: "/demo" }]);
    saveOpenTabs([]);
    assert.deepEqual(loadOpenTabs(), []);
  });
});

describe("recent workspaces", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("removes a recent by normalized path", () => {
    pushRecentWorkspace("/app/demo");
    pushRecentWorkspace("/app/other");
    assert.deepEqual(removeRecentWorkspace("/app/Demo/"), ["/app/other"]);
    assert.deepEqual(loadRecentWorkspaces(), ["/app/other"]);
  });

  it("replaces another spelling of the same folder", () => {
    pushRecentWorkspace("/Users/me/orca/projects/TwanAgent");
    pushRecentWorkspace("/app/other");
    pushRecentWorkspace("/users/me/orca/projects/twanagent");
    assert.deepEqual(loadRecentWorkspaces(), [
      "/users/me/orca/projects/twanagent",
      "/app/other",
    ]);
  });
});

describe("all projects sidebar", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("saves collapsed project keys", () => {
    assert.deepEqual(loadCollapsedProjects(), []);
    saveCollapsedProjects(["/app/demo", "/app/other"]);
    assert.deepEqual(loadCollapsedProjects(), ["/app/demo", "/app/other"]);
  });

  it("starts on all projects and remembers one focus", () => {
    assert.equal(loadSidebarFocus(), "");
    saveSidebarFocus("/app/demo/");
    assert.equal(loadSidebarFocus(), "/app/demo/");
    saveSidebarFocus("  ");
    assert.equal(loadSidebarFocus(), "");
  });
});

describe("composer drafts", () => {
  beforeEach(() => {
    mockStorage();
    flushComposerDrafts();
  });

  it("keeps each conversation's prompt after a reload", () => {
    saveComposerDraft("chat-a", "finish the sidebar");
    saveComposerDraft("chat-b", "check the terminal");
    flushComposerDrafts();
    assert.deepEqual(loadComposerDrafts(), {
      "chat-a": "finish the sidebar",
      "chat-b": "check the terminal",
    });
    saveComposerDraft("chat-a", "");
    flushComposerDrafts();
    assert.deepEqual(loadComposerDrafts(), { "chat-b": "check the terminal" });
    assert.equal(localStorage.getItem("twanagent.drafts"), JSON.stringify({ "chat-b": "check the terminal" }));
  });

  it("coalesces rapid saves and serves the pending value before flush", () => {
    let writes = 0;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (key === "twanagent.drafts") writes += 1;
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
      configurable: true,
    });
    saveComposerDraft("chat-a", "a");
    saveComposerDraft("chat-a", "ab");
    saveComposerDraft("chat-b", "other");
    assert.equal(writes, 0);
    assert.deepEqual(loadComposerDrafts(), { "chat-a": "ab", "chat-b": "other" });
    flushComposerDrafts();
    assert.equal(writes, 1);
    assert.equal(localStorage.getItem("twanagent.drafts"), JSON.stringify({ "chat-a": "ab", "chat-b": "other" }));
    saveComposerDraft("chat-a", "");
    assert.deepEqual(loadComposerDrafts(), { "chat-b": "other" });
    flushComposerDrafts();
    assert.equal(localStorage.getItem("twanagent.drafts"), JSON.stringify({ "chat-b": "other" }));
  });

  it("schedules the latest draft and pastes, then drops them when emptied", () => {
    scheduleComposerDraft("chat-a", "first");
    scheduleComposerDraft("chat-a", "latest", 200);
    scheduleComposerPastes("chat-a", [{ id: "p1", text: "snippet" }]);
    assert.deepEqual(loadComposerDrafts(), { "chat-a": "latest" });
    assert.deepEqual(loadComposerPastes(), { "chat-a": [{ id: "p1", text: "snippet" }] });
    assert.equal(localStorage.getItem("twanagent.drafts"), null);
    flushComposerDrafts();
    assert.equal(
      localStorage.getItem("twanagent.drafts"),
      JSON.stringify({ "chat-a": "latest" }),
    );
    assert.equal(
      localStorage.getItem("twanagent.pastes"),
      JSON.stringify({ "chat-a": [{ id: "p1", text: "snippet" }] }),
    );
    saveComposerPastes("chat-a", []);
    flushComposerDrafts();
    assert.deepEqual(loadComposerPastes(), {});
    assert.equal(localStorage.getItem("twanagent.pastes"), "{}");
  });
});

describe("open file tree", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("keeps opened folders for a project across a reload", () => {
    assert.deepEqual(loadOpenFileTree("/app/demo"), []);
    saveOpenFileTree("/app/demo/", ["src", "src/components"]);
    assert.deepEqual(loadOpenFileTree("/app/Demo"), ["src", "src/components"]);
    assert.deepEqual(loadOpenFileTree("/app/other"), []);
  });

  it("drops a project when every folder is closed", () => {
    saveOpenFileTree("/app/demo", ["src"]);
    saveOpenFileTree("/app/demo", []);
    assert.deepEqual(loadOpenFileTree("/app/demo"), []);
  });
});

describe("performance overlay", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to off when nothing is stored", () => {
    assert.equal(loadPerfOverlay(), false);
  });

  it("saves and reloads the preference", () => {
    setPerfOverlay(true);
    assert.equal(loadPerfOverlay(), true);
    setPerfOverlay(false);
    assert.equal(loadPerfOverlay(), false);
  });
});

describe("sidebar account usage", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to the full meters", () => {
    assert.equal(loadSidebarAccountUsage(), "full");
  });

  it("saves minimized and off, and ignores anything else", () => {
    saveSidebarAccountUsage("minimized");
    assert.equal(loadSidebarAccountUsage(), "minimized");
    saveSidebarAccountUsage("off");
    assert.equal(loadSidebarAccountUsage(), "off");
    localStorage.setItem("twanagent.sidebarAccountUsage", "hidden");
    assert.equal(loadSidebarAccountUsage(), "full");
  });
});

describe("screenshot size", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to medium, larger than the old chip", () => {
    assert.equal(loadScreenshotSize(), "medium");
  });

  it("saves small and large, and ignores anything else", () => {
    setScreenshotSize("small");
    assert.equal(loadScreenshotSize(), "small");
    setScreenshotSize("large");
    assert.equal(loadScreenshotSize(), "large");
    localStorage.setItem("twanagent.screenshotSize", "huge");
    assert.equal(loadScreenshotSize(), "medium");
  });
});

describe("live socket debug", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to off when nothing is stored", () => {
    assert.equal(loadLiveSocketDebug(), false);
  });

  it("saves and reloads the preference", () => {
    setLiveSocketDebug(true);
    assert.equal(loadLiveSocketDebug(), true);
    setLiveSocketDebug(false);
    assert.equal(loadLiveSocketDebug(), false);
  });
});

describe("wrap lines", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to off when nothing is stored", () => {
    assert.equal(loadWrapLines(), false);
  });

  it("saves and reloads the preference", () => {
    setWrapLines(true);
    assert.equal(loadWrapLines(), true);
    setWrapLines(false);
    assert.equal(loadWrapLines(), false);
  });

  it("treats on/true/1 as enabled", () => {
    localStorage.setItem("twanagent.wrapLines", "on");
    assert.equal(loadWrapLines(), true);
    localStorage.setItem("twanagent.wrapLines", "true");
    assert.equal(loadWrapLines(), true);
    localStorage.setItem("twanagent.wrapLines", "1");
    assert.equal(loadWrapLines(), true);
    localStorage.setItem("twanagent.wrapLines", "off");
    assert.equal(loadWrapLines(), false);
  });
});

describe("expand edits", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("defaults to off when nothing is stored", () => {
    assert.equal(loadExpandEdits(), false);
  });

  it("saves and reloads the preference", () => {
    setExpandEdits(true);
    assert.equal(loadExpandEdits(), true);
    setExpandEdits(false);
    assert.equal(loadExpandEdits(), false);
  });

  it("treats on/true/1 as enabled", () => {
    localStorage.setItem("twanagent.expandEdits", "on");
    assert.equal(loadExpandEdits(), true);
    localStorage.setItem("twanagent.expandEdits", "true");
    assert.equal(loadExpandEdits(), true);
    localStorage.setItem("twanagent.expandEdits", "1");
    assert.equal(loadExpandEdits(), true);
    localStorage.setItem("twanagent.expandEdits", "off");
    assert.equal(loadExpandEdits(), false);
  });
});

describe("permission mode", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("saves and reloads the permission mode", () => {
    savePermission("approve-all");
    assert.equal(loadPermission(), "approve-all");
  });

  it("falls back to empty when nothing is stored", () => {
    assert.equal(loadPermission(), "");
  });
});

describe("pane width", () => {
  beforeEach(() => {
    mockStorage();
  });

  it("opens at the default width when none is saved", () => {
    assert.equal(loadPaneWidth(), PANE_DEFAULT);
    localStorage.setItem("twanagent.paneWidth", "");
    assert.equal(loadPaneWidth(), PANE_DEFAULT);
  });

  it("keeps a saved width", () => {
    savePaneWidth(420);
    assert.equal(loadPaneWidth(), 420);
    savePaneWidth(PANE_MIN);
    assert.equal(loadPaneWidth(), PANE_MIN);
  });
});

describe("currentModelId", () => {
  it("maps the renamed MiniMax preview id to the current one", () => {
    assert.equal(currentModelId("MiniMax-M3.1-Flash-Preview"), "MiniMax-M3.1-Flash");
    assert.equal(currentModelId("MiniMax-M4"), "MiniMax-M4");
    assert.equal(currentModelId("grok-4.6"), "grok-4.6");
    assert.equal(currentModelId(""), "");
  });
});
