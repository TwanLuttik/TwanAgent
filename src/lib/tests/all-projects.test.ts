import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildProjectGroups,
  expandCollapsedProject,
  isAppProject,
  isProjectCollapsed,
  isSameProject,
  favoriteProjectsFirst,
  focusedProjectGroups,
  isProjectFavorite,
  sidebarFocusPath,
  toggleProjectFavorite,
  projectHasArchived,
  removeProjectGroup,
  relocateProjectGroup,
  patchSidebarConversation,
  patchSidebarConversations,
  moveProjectGroup,
  renameConversationInGroups,
  sameSidebarConversationList,
  sidebarProjects,
  toggleCollapsedProject,
  applyLiveProjectChats,
  applyProjectPresence,
  isLocalCloudDraft,
  groupsFromSidebarSnapshot,
  mergeLoadedProjectGroups,
  preferredOpenConversation,
  placeProjectChats,
  sidebarTodoKey,
  stampProjectServer,
  expectSidebarChat,
  forgetSidebarChat,
  syncOpenProjectSidebar,
  conversationForOpen,
  prependChatInGroups,
  prependProjectChat,
  upsertProjectGroup,
  matchesSidebarQuery,
  projectScopePaths,
  chatInProjectScope,
  sidebarActivity,
  runningBadgeWindow,
  visibleConversations,
  isProjectChat,
  sidebarThreads,
  recentSidebarThreads,
  sidebarAgeSections,
  sidebarMoveBack,
  sidebarMoveToPast,
  sidebarStay,
  EMPTY_SIDEBAR_CHAT_HOLD,
  threadOpenPath,
  withRemoteServers,
  adoptSavedProject,
  nextTopSort,
  finishedSidebarTime,
  sidebarUpdatedAt,
  orderSidebarChats,
  archiveTargets,
  chatSelectionKey,
  nextChatSelection,
  nestGroupedProjects,
  projectMenuRows,
  toggleProjectSelection,
  oneGroupRepo,
  type ChatSelection,
  type ProjectGroupRow,
} from "../all-projects.ts";
import type { ConversationSummary, Journey as JourneySummary } from "../tauri.ts";

function chat(id: string, title = id): ConversationSummary {
  return {
    id,
    title,
    created_at: "t0",
    updated_at: "t0",
  };
}

function journey(id: string, title = id): JourneySummary {
  return {
    id,
    title,
    created_at: "t0",
    updated_at: "t0",
    sort_order: 0,
    collapsed: false,
  };
}

describe("sidebarUpdatedAt", () => {
  it("keeps the listed clock when a save is only opening the chat", () => {
    assert.equal(sidebarUpdatedAt(false, "2026-04-01T00:00:00Z", "2026-04-02T00:00:00Z"), "2026-04-01T00:00:00Z");
    assert.equal(sidebarUpdatedAt(false, "  ", "2026-04-02T00:00:00Z"), "");
    assert.equal(sidebarUpdatedAt(undefined, "2026-04-01T00:00:00Z", "2026-04-02T00:00:00Z"), "2026-04-02T00:00:00Z");
  });
});

describe("finishedSidebarTime", () => {
  it("moves a thread when the reply finishes, not when the prompt is saved", () => {
    const rows = [
      { ...chat("older", "Older"), updated_at: "2026-04-02T09:00:00Z" },
      { ...chat("live", "Live"), updated_at: "2026-04-01T09:00:00Z" },
    ];
    const promptSave = sidebarUpdatedAt(false, rows[1]?.updated_at, "2026-04-02T10:00:00Z");
    assert.equal(promptSave, "2026-04-01T09:00:00Z");
    const during = rows.map((row) => (row.id === "live" ? { ...row, updated_at: promptSave } : row));
    assert.deepEqual(
      orderSidebarChats(during, "finished").map((row) => row.id),
      ["older", "live"],
    );
    const finished = finishedSidebarTime(during, "live", "2026-04-02T10:12:00Z");
    assert.deepEqual(
      orderSidebarChats(finished, "finished").map((row) => row.id),
      ["live", "older"],
    );
  });

  it("moves the sidebar clock to the finish and leaves an older stamp alone", () => {
    const rows = [
      { ...chat("live", "Now"), updated_at: "2026-04-02T10:00:00Z" },
      { ...chat("done", "Done"), updated_at: "2026-04-02T12:00:00Z" },
    ];
    const finished = finishedSidebarTime(rows, "live", "2026-04-02T10:12:00Z");
    assert.equal(finished[0]?.updated_at, "2026-04-02T10:12:00Z");
    assert.equal(finished[1], rows[1]);
    assert.equal(finishedSidebarTime(finished, "done", "2026-04-02T11:00:00Z"), finished);
    assert.equal(finishedSidebarTime(rows, "missing", "2026-04-02T10:12:00Z"), rows);
  });
});

describe("orderSidebarChats", () => {
  it("keeps the stored place until finished order is on", () => {
    const rows = [
      { ...chat("old", "Older"), updated_at: "2026-04-01T10:00:00Z" },
      { ...chat("new", "Newer"), updated_at: "2026-04-03T10:00:00Z" },
    ];
    assert.equal(orderSidebarChats(rows, "manual"), rows);
    assert.deepEqual(
      orderSidebarChats(rows, "finished").map((row) => row.id),
      ["new", "old"],
    );
  });

  it("keeps a tied finish in the order it already had", () => {
    const rows = [
      { ...chat("a", "A"), updated_at: "2026-04-02T10:00:00Z" },
      { ...chat("b", "B"), updated_at: "not-a-date" },
      { ...chat("c", "C"), updated_at: "2026-04-02T10:00:00Z" },
    ];
    assert.deepEqual(
      orderSidebarChats(rows, "finished").map((row) => row.id),
      ["a", "c", "b"],
    );
  });
});

describe("sidebarActivity", () => {
  const groups = [
    {
      name: "Orca",
      path: "/work/orca",
      conversations: [
        { ...chat("run", "Rewrite sidebar"), model: "grok-4" },
        { ...chat("done", "Fix tests"), updated_at: "2026-04-02T10:00:00Z" },
        { ...chat("old", "Older finish"), updated_at: "2026-04-01T10:00:00Z" },
        { ...chat("box", "Archived"), archived: true },
        chat("quiet", "Nothing happening"),
      ],
    },
    {
      name: "Notes",
      path: "/work/notes",
      conversations: [{ ...chat("later", "Second finish"), updated_at: "2026-04-03T10:00:00Z" }],
    },
  ];

  it("lists running chats first, then unseen finishes, and skips the rest", () => {
    const rows = sidebarActivity(groups, { run: {} }, new Set(["done", "old", "later", "box"]));
    assert.deepEqual(
      rows.map((row) => [row.id, row.status, row.project]),
      [
        ["run", "running", "Orca"],
        ["later", "finished", "Notes"],
        ["done", "finished", "Orca"],
        ["old", "finished", "Orca"],
      ],
    );
    assert.equal(rows[0]?.model, "grok-4");
  });

  it("keeps a chat that is both running and unseen under running, once", () => {
    const rows = sidebarActivity(groups, { done: {} }, new Set(["done"]));
    assert.deepEqual(rows.map((row) => row.id), ["done"]);
    assert.equal(rows[0]?.status, "running");
  });

  it("adds chats from a linked checkout that is not its own project", () => {
    const rows = sidebarActivity(groups, { wt: {} }, new Set(), [
      { path: "/work/orca-wt", conversations: [chat("wt", "Worktree chat")] },
    ]);
    assert.equal(rows[0]?.project, "orca-wt");
    assert.equal(rows[0]?.path, "/work/orca-wt");
  });
});

describe("runningBadgeWindow", () => {
  it("shows every running chat until there are five", () => {
    assert.deepEqual(runningBadgeWindow(["a", "b", "c", "d"]), { shown: ["a", "b", "c", "d"], extra: 0 });
    assert.deepEqual(runningBadgeWindow(["a"]), { shown: ["a"], extra: 0 });
  });

  it("keeps four marks and a plus once five or more are running", () => {
    assert.deepEqual(runningBadgeWindow(["a", "b", "c", "d", "e"]), {
      shown: ["a", "b", "c", "d"],
      extra: 1,
    });
    assert.deepEqual(runningBadgeWindow(["a", "b", "c", "d", "e", "f", "g"]).extra, 3);
  });
});

describe("project filter", () => {
  it("keeps a project and its linked checkouts, and drops the rest", () => {
    const scope = projectScopePaths("/app/Demo", [
      [
        { path: "/app/Demo", main: true },
        { path: "/app/Demo-feature" },
      ],
      [
        { path: "/other", main: true },
        { path: "/other-wt" },
      ],
    ]);
    assert.deepEqual(scope, ["/app/Demo", "/app/Demo-feature"]);
    assert.equal(chatInProjectScope({ path: "/app/demo/" }, scope), true);
    assert.equal(chatInProjectScope({ path: "/tmp", homes: ["/app/Demo-feature"] }, scope), true);
    assert.equal(chatInProjectScope({ path: "/other" }, scope), false);
    assert.equal(chatInProjectScope({ path: "/other" }, []), true);
  });
});

describe("matchesSidebarQuery", () => {
  it("matches any field and treats a blank query as everything", () => {
    assert.equal(matchesSidebarQuery("  ", "Orca"), true);
    assert.equal(matchesSidebarQuery("side", "Rewrite sidebar", "Orca"), true);
    assert.equal(matchesSidebarQuery("orca", "Rewrite sidebar", "Orca"), true);
    assert.equal(matchesSidebarQuery("notes", "Rewrite sidebar", "Orca"), false);
  });
});

describe("isSameProject", () => {
  it("treats trailing slashes and case as the same project", () => {
    assert.equal(isSameProject("/app/Demo/", "/app/demo"), true);
    assert.equal(isSameProject("/app/demo", "/app/other"), false);
    assert.equal(isSameProject("", "/app/demo"), false);
  });
});

describe("focusedProjectGroups", () => {
  const groups = [{ path: "/app/alpha" }, { path: "/app/beta" }];

  it("lists every project until one is chosen", () => {
    assert.equal(focusedProjectGroups(groups, ""), groups);
    assert.equal(sidebarFocusPath("", groups), "");
  });

  it("keeps the chosen project when the path only differs by case or a slash", () => {
    assert.deepEqual(focusedProjectGroups(groups, "/app/Beta/"), [{ path: "/app/beta" }]);
    assert.equal(sidebarFocusPath("/app/Beta/", groups), "/app/Beta/");
  });

  it("treats a missing project as every project", () => {
    assert.equal(focusedProjectGroups(groups, "/gone"), groups);
    assert.equal(sidebarFocusPath("/gone", groups), "");
  });
});

describe("project favorites", () => {
  const groups = [{ path: "/app/alpha" }, { path: "/app/beta" }, { path: "/app/gamma" }];

  it("toggles a project without duplicating a different slash or case", () => {
    assert.equal(isProjectFavorite([], "/app/alpha"), false);
    const added = toggleProjectFavorite([], "/app/Alpha/");
    assert.equal(isProjectFavorite(added, "/app/alpha"), true);
    assert.deepEqual(toggleProjectFavorite(added, "/app/alpha"), []);
  });

  it("keeps favorites above the other projects", () => {
    assert.deepEqual(
      favoriteProjectsFirst(groups, ["/app/gamma", "/missing"]).map((group) => group.path),
      ["/app/gamma", "/app/alpha", "/app/beta"],
    );
    assert.equal(favoriteProjectsFirst(groups, []), groups);
  });
});

describe("buildProjectGroups", () => {
  it("keeps recents first, includes empty folders, and attaches loaded chats", () => {
    const groups = buildProjectGroups(
      [
        { name: "demo", path: "/app/projects/demo" },
        { name: "idle", path: "/app/projects/idle" },
      ],
      ["/Users/me/code", "/app/projects/demo/"],
      {
        "/users/me/code": { conversations: [chat("c1", "Notes")], journeys: [] },
        "/app/projects/demo": { conversations: [chat("c2")], journeys: [journey("j1")] },
      },
    );
    assert.deepEqual(
      groups.map((row) => row.path),
      ["/Users/me/code", "/app/projects/demo", "/app/projects/idle"],
    );
    assert.equal(groups[0].conversations[0]?.title, "Notes");
    assert.equal(groups[1].journeys[0]?.id, "j1");
    assert.deepEqual(groups[2].conversations, []);
    assert.deepEqual(groups[2].journeys, []);
  });
});

describe("applyLiveProjectChats", () => {
  it("does not copy the open project's chats into another project while they are still loading", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1", "Alpha chat")], journeys: [] },
        "/app/beta": { conversations: [chat("b1", "Beta chat")], journeys: [] },
      },
    );
    const next = applyLiveProjectChats(
      groups,
      { workspace: "/app/beta", conversations: [chat("a1", "Alpha chat")] },
      "/app/alpha",
    );
    assert.equal(next, groups);
    assert.deepEqual(
      next.map((group) => group.conversations.map((row) => row.id)),
      [["a1"], ["b1"]],
    );
  });

  it("does not paint a local New chat onto a cloud project that already loaded", () => {
    const groups = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true }],
      [],
      { "/mounts/cloud": { conversations: [chat("real", "what is the specs of this machine")], journeys: [] } },
    );
    const next = applyLiveProjectChats(
      groups,
      {
        workspace: "/mounts/cloud",
        conversations: [chat("draft", "New chat"), chat("real", "what is the specs of this machine")],
      },
      "/mounts/cloud",
    );
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["real"]);
  });

  it("does not turn an open linked worktree into its own project folder", () => {
    const groups = buildProjectGroups(
      [{ name: "billing", path: "/work/billing" }],
      [],
      { "/work/billing": { conversations: [chat("main-chat")], journeys: [] } },
    );
    const live = {
      workspace: "/work/billing-worktrees/feat-login",
      conversations: [chat("wt", "Fix the login")],
    };
    assert.equal(applyLiveProjectChats(groups, live, live.workspace), groups);
    assert.equal(placeProjectChats(groups, live.workspace, live.conversations, [], live.workspace), groups);
  });

  it("updates only the project whose chats have finished loading", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1", "Alpha chat")], journeys: [] },
        "/app/beta": { conversations: [chat("b1", "Beta chat")], journeys: [] },
      },
    );
    const next = applyLiveProjectChats(
      groups,
      { workspace: "/app/beta", conversations: [chat("b1", "Beta chat"), chat("b2", "New")] },
      "/app/beta",
    );
    assert.deepEqual(
      next.map((group) => group.conversations.map((row) => row.id)),
      [["a1"], ["b1", "b2"]],
    );
  });
});

describe("groupsFromSidebarSnapshot", () => {
  it("paints cached chats with the project instead of an empty header", () => {
    const groups = groupsFromSidebarSnapshot(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
        { name: "new", path: "/app/new" },
      ],
      [
        { path: "/app/alpha/", conversations: [chat("a1", "Alpha")], journeys: [journey("j1")] },
        { path: "/app/beta", conversations: [chat("b1")], journeys: [] },
      ],
    );
    assert.deepEqual(
      groups.map((group) => [group.name, group.conversations.map((row) => row.id), group.journeys.map((row) => row.id)]),
      [
        ["alpha", ["a1"], ["j1"]],
        ["beta", ["b1"], []],
        ["new", [], []],
      ],
    );
  });
});

describe("mergeLoadedProjectGroups", () => {
  it("keeps projects the latest pass has not loaded yet", () => {
    const previous = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1")], journeys: [] },
        "/app/beta": { conversations: [chat("b1")], journeys: [] },
      },
    );
    const incoming = buildProjectGroups(
      [{ name: "alpha", path: "/app/alpha" }],
      [],
      { "/app/alpha": { conversations: [chat("a1"), chat("a2")], journeys: [] } },
    );
    const next = mergeLoadedProjectGroups(previous, incoming);
    assert.deepEqual(
      next.map((group) => [group.name, group.conversations.map((row) => row.id)]),
      [
        ["alpha", ["a1", "a2"]],
        ["beta", ["b1"]],
      ],
    );
  });

  it("keeps a cloud project's cached chats when a later local read is empty", () => {
    const previous = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/dev-test-2", remote: true }],
      [],
      {
        "/mounts/dev-test-2": {
          conversations: [chat("real", "what is the specs of this machine"), chat("draft", "New chat")],
          journeys: [journey("j1")],
        },
      },
    );
    const incoming = buildProjectGroups(
      [{ name: "dev-test-2", path: "/mounts/dev-test-2", remote: true }],
      [],
      { "/mounts/dev-test-2": { conversations: [], journeys: [] } },
    );
    const next = mergeLoadedProjectGroups(previous, incoming);
    assert.deepEqual(
      next[0]?.conversations.map((row) => row.id),
      ["real", "draft"],
    );
    assert.equal(next[0]?.journeys[0]?.id, "j1");
    assert.equal(next[0]?.remote, true);
    assert.equal(isLocalCloudDraft(chat("draft", "New chat")), true);
    assert.equal(isLocalCloudDraft(chat("real", "what is the specs of this machine")), false);
    assert.equal(isLocalCloudDraft({ ...chat("term", "New chat"), kind: "terminal" }), true);
    const open = preferredOpenConversation(
      [chat("draft", "New chat"), chat("real", "what is the specs of this machine")],
      "draft",
    );
    assert.equal(open?.id, "draft");
    assert.equal(
      preferredOpenConversation(
        [chat("draft", "New chat"), chat("real", "what is the specs of this machine")],
        "",
      )?.id,
      "real",
    );
    assert.equal(preferredOpenConversation([chat("draft", "New chat")], "draft")?.id, "draft");
  });

  it("keeps the server status when a later list pass does not include it", () => {
    const server = {
      machineName: "box",
      host: "box.local",
      user: "me",
      port: 22,
      remotePath: "/srv/cloud",
      online: false,
    };
    const previous = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true, server }],
      [],
      { "/mounts/cloud": { conversations: [chat("c1")], journeys: [] } },
    );
    const incoming = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true }],
      [],
      { "/mounts/cloud": { conversations: [chat("c1"), chat("c2")], journeys: [] } },
    );
    const next = mergeLoadedProjectGroups(previous, incoming);
    assert.equal(next[0]?.server?.online, false);
  });

  it("keeps a project created while the sidebar was still loading", () => {
    const previous = buildProjectGroups(
      [
        { name: "hello-world", path: "/Users/me/projects/hello-world" },
        { name: "cloud", path: "/mounts/cloud" },
      ],
      [],
      {},
    );
    const incoming = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud" }],
      [],
      { "/mounts/cloud": { conversations: [chat("c1")], journeys: [] } },
    );
    const next = mergeLoadedProjectGroups(previous, incoming);
    assert.deepEqual(
      next.map((group) => group.path),
      ["/mounts/cloud", "/Users/me/projects/hello-world"],
    );
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["c1"]);
  });
});

describe("placeProjectChats", () => {
  it("removes a chat from the other project when it belongs to this one", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": {
          conversations: [chat("a1", "Alpha"), chat("b-run", "Running in beta")],
          journeys: [],
        },
        "/app/beta": { conversations: [chat("b-run", "Running in beta"), chat("b1", "Beta")], journeys: [] },
      },
    );
    const next = placeProjectChats(groups, "/app/beta", [chat("b-run", "Running in beta"), chat("b1", "Beta")], []);
    assert.deepEqual(
      next.map((group) => group.conversations.map((row) => row.id)),
      [["a1"], ["b-run", "b1"]],
    );
  });

  it("drops a local New chat when placing chats on a cloud project", () => {
    const groups = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true }],
      [],
      { "/mounts/cloud": { conversations: [chat("real", "what is the specs of this machine")], journeys: [] } },
    );
    const next = placeProjectChats(
      groups,
      "/mounts/cloud",
      [chat("draft", "New chat"), chat("real", "what is the specs of this machine")],
      [],
      "/mounts/cloud",
    );
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["real"]);
  });

  it("keeps the previous project's chats until the project you opened has loaded", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1", "Alpha chat")], journeys: [] },
        "/app/beta": { conversations: [chat("b1", "Beta chat")], journeys: [] },
      },
    );
    const waiting = placeProjectChats(groups, "/app/beta", [], [], "/app/alpha");
    assert.equal(waiting, groups);
    const loaded = placeProjectChats(groups, "/app/beta", [], [], "/app/beta");
    assert.deepEqual(loaded[1]?.conversations, []);
  });

});

describe("stampProjectServer", () => {
  const server = {
    machineName: "box",
    host: "box.local",
    user: "me",
    port: 22,
    remotePath: "/srv/cloud",
    online: true,
  };

  it("does not give a local project the cloud icon from the project that was just left", () => {
    const groups = buildProjectGroups(
      [
        { name: "cloud", path: "/mounts/cloud", remote: true, server },
        { name: "local", path: "/app/local" },
      ],
      [],
      {},
    );
    const waiting = stampProjectServer(groups, "/app/local", server, "");
    assert.equal(waiting, groups);
    assert.equal(waiting[1]?.remote, undefined);
    assert.equal(waiting[1]?.server, undefined);

    const local = stampProjectServer(groups, "/app/local", null, "/app/local");
    assert.equal(local[0]?.remote, true);
    assert.equal(local[1]?.remote, false);
    assert.notEqual(local[1], groups[1]);
    assert.equal(local[1]?.server, undefined);
    assert.equal(stampProjectServer(local, "/app/local", null, "/app/local"), local);
  });

  it("puts the cloud icon only on the project the lookup finished for", () => {
    const groups = buildProjectGroups(
      [
        { name: "cloud", path: "/mounts/cloud" },
        { name: "local", path: "/app/local" },
      ],
      [],
      {},
    );
    const next = stampProjectServer(groups, "/mounts/cloud", server, "/mounts/cloud");
    assert.equal(next[0]?.remote, true);
    assert.equal(next[0]?.server?.machineName, "box");
    assert.equal(next[1]?.remote, undefined);
    assert.equal(sidebarTodoKey("/App/Local/", "chat-1"), "/app/local\tchat-1");
  });

  it("replaces a cloud mark that has not loaded its model keys yet", () => {
    const groups = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true, server }],
      [],
      {},
    );
    const next = stampProjectServer(
      groups,
      "/mounts/cloud",
      { ...server, providers: [] },
      "/mounts/cloud",
    );
    assert.notEqual(next, groups);
    assert.deepEqual(next[0]?.server?.providers, []);
  });
});

describe("syncOpenProjectSidebar", () => {
  const server = {
    machineName: "box",
    host: "box.local",
    user: "me",
    port: 22,
    remotePath: "/srv/cloud",
    online: true,
    providers: ["minimax"],
  };

  it("stamps the cloud machine onto a project that has no chats yet", () => {
    const groups = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true }],
      [],
      {},
    );
    const next = syncOpenProjectSidebar(groups, "/mounts/cloud", [], server, "", "/mounts/cloud");
    assert.equal(next[0]?.remote, true);
    assert.equal(next[0]?.server?.host, "box.local");
    assert.equal(next[0]?.server?.online, true);
    assert.deepEqual(next[0]?.server?.providers, ["minimax"]);
    assert.deepEqual(next[0]?.conversations, []);
  });

  it("does not put another project's chats onto a cloud folder that has not loaded", () => {
    const groups = buildProjectGroups(
      [
        { name: "local", path: "/app/local" },
        { name: "cloud", path: "/mounts/cloud", remote: true },
      ],
      [],
      {
        "/app/local": { conversations: [chat("a1", "Local chat")], journeys: [] },
        "/mounts/cloud": { conversations: [], journeys: [] },
      },
    );
    const next = syncOpenProjectSidebar(
      groups,
      "/mounts/cloud",
      [chat("a1", "Local chat")],
      server,
      "",
      "/mounts/cloud",
    );
    assert.deepEqual(next[1]?.conversations, []);
    assert.equal(next[1]?.server?.host, "box.local");
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["a1"]);
  });

  it("adds a chat created before that project's list has loaded", () => {
    const groups = buildProjectGroups(
      [
        { name: "local", path: "/app/local" },
        { name: "cloud", path: "/mounts/cloud", remote: true },
      ],
      [],
      {
        "/app/local": { conversations: [chat("a1", "Local chat")], journeys: [] },
        "/mounts/cloud": { conversations: [], journeys: [] },
      },
    );
    expectSidebarChat("c-new");
    const next = syncOpenProjectSidebar(
      groups,
      "/mounts/cloud",
      [chat("a1", "Local chat"), chat("c-new", "Just sent")],
      server,
      "",
      "/mounts/cloud",
    );
    forgetSidebarChat("c-new");
    assert.deepEqual(next[1]?.conversations.map((row) => row.id), ["c-new"]);
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["a1"]);
  });

  it("still places chats once that project has loaded", () => {
    const groups = buildProjectGroups(
      [{ name: "cloud", path: "/mounts/cloud", remote: true }],
      [],
      { "/mounts/cloud": { conversations: [], journeys: [] } },
    );
    const next = syncOpenProjectSidebar(
      groups,
      "/mounts/cloud",
      [chat("c1", "First")],
      server,
      "/mounts/cloud",
      "/mounts/cloud",
    );
    assert.deepEqual(next[0]?.conversations.map((row) => row.id), ["c1"]);
    assert.equal(next[0]?.server?.host, "box.local");
  });
});

describe("upsertProjectGroup", () => {
  it("patches an existing group and prepends a missing project", () => {
    const start = buildProjectGroups([{ name: "demo", path: "/app/demo" }], [], {});
    const patched = upsertProjectGroup(start, "/app/demo/", {
      conversations: [chat("c1")],
    });
    assert.equal(patched.length, 1);
    assert.equal(patched[0].conversations[0]?.id, "c1");

    const added = upsertProjectGroup(patched, "/app/other", {
      name: "other",
      conversations: [chat("c2")],
    });
    assert.equal(added[0].path, "/app/other");
    assert.equal(added[0].name, "other");
    assert.equal(added[1].path, "/app/demo");
  });
});

describe("patchSidebarConversations", () => {
  const now = Date.parse("2026-09-16T12:00:30.000Z");

  it("keeps the row when another save stays inside the same age label", () => {
    const rows = [{ ...chat("a1", "Fix the login"), updated_at: "2026-09-16T12:00:10.000Z" }];
    const next = [{ ...rows[0], updated_at: "2026-09-16T12:00:20.000Z" }];
    assert.equal(patchSidebarConversations(rows, next, now), rows);
    assert.equal(patchSidebarConversation(rows[0], next[0], now), rows[0]);
    assert.equal(sameSidebarConversationList(rows, rows), true);
    assert.equal(sameSidebarConversationList(rows, next), false);
  });

  it("replaces the row when the age label or title changes", () => {
    const rows = [{ ...chat("a1", "Fix the login"), updated_at: "2026-09-16T11:58:00.000Z" }];
    const aged = patchSidebarConversations(rows, [{ ...rows[0], updated_at: "2026-09-16T12:00:20.000Z" }], now);
    assert.equal(aged[0]?.updated_at, "2026-09-16T12:00:20.000Z");
    const titled = patchSidebarConversations(rows, [{ ...rows[0], title: "Ship it" }], now);
    assert.equal(titled[0]?.title, "Ship it");
    const preview = patchSidebarConversations(rows, [{ ...rows[0], preview: "the login form" }], now);
    assert.equal(preview[0]?.preview, "the login form");
  });

  it("replaces the row when the composer model, effort, context, or permission changes", () => {
    const rows = [{ ...chat("a1", "Fix the login"), model: "minimax-m2", effort: "high", context_window: 200000, permission: "ask" }];
    const model = patchSidebarConversations(rows, [{ ...rows[0], model: "grok-4.7" }], now);
    assert.equal(model[0]?.model, "grok-4.7");
    const effort = patchSidebarConversations(rows, [{ ...rows[0], effort: "low" }], now);
    assert.equal(effort[0]?.effort, "low");
    const window = patchSidebarConversations(rows, [{ ...rows[0], context_window: 256000 }], now);
    assert.equal(window[0]?.context_window, 256000);
    const permission = patchSidebarConversations(rows, [{ ...rows[0], permission: "read-only" }], now);
    assert.equal(permission[0]?.permission, "read-only");
    const used = patchSidebarConversations(rows, [{ ...rows[0], models_used: ["grok-4.7", "claude-sonnet-4-6"] }], now);
    assert.deepEqual(used[0]?.models_used, ["grok-4.7", "claude-sonnet-4-6"]);
  });

  it("replaces the row when the title changes", () => {
    const rows = [chat("a1", "New chat")];
    const patched = patchSidebarConversations(rows, [{ ...rows[0], title: "Fix the login", updated_at: "t1" }]);
    assert.equal(patched[0]?.title, "Fix the login");
    assert.notEqual(patched, rows);
  });

  it("replaces the row when the snippet changes inside the same age label", () => {
    const rows = [{ ...chat("a1", "Fix the login"), preview: "old line", updated_at: "2026-09-16T12:00:10.000Z" }];
    const patched = patchSidebarConversations(rows, [{ ...rows[0], preview: "new line", updated_at: "2026-09-16T12:00:20.000Z" }], now);
    assert.equal(patched[0]?.preview, "new line");
  });
});

describe("renameConversationInGroups", () => {
  it("renames the chat in its own project and does not copy it into another", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1", "New chat")], journeys: [] },
        "/app/beta": { conversations: [chat("b1", "Beta")], journeys: [] },
      },
    );
    const renamed = renameConversationInGroups(groups, "a1", { title: "Fix the login" });
    assert.equal(renamed.found, true);
    assert.equal(renamed.groups[0].conversations[0]?.title, "Fix the login");
    assert.deepEqual(
      renamed.groups[1].conversations.map((row) => row.id),
      ["b1"],
    );
    const missing = renameConversationInGroups(groups, "nope", { title: "x" });
    assert.equal(missing.found, false);
    assert.equal(missing.groups, groups);
    const shared = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
      ],
      [],
      {
        "/app/alpha": { conversations: [chat("a1", "Alpha")], journeys: [] },
        "/app/beta": { conversations: [chat("a1", "Beta")], journeys: [] },
      },
    );
    const one = renameConversationInGroups(shared, "a1", { title: "Only alpha" }, "/app/alpha");
    assert.equal(one.groups[0].conversations[0]?.title, "Only alpha");
    assert.equal(one.groups[1].conversations[0]?.title, "Beta");
  });
});

describe("moveProjectGroup", () => {
  it("moves a project in front of another and ignores a missing path", () => {
    const groups = buildProjectGroups(
      [
        { name: "alpha", path: "/app/alpha" },
        { name: "beta", path: "/app/beta" },
        { name: "gamma", path: "/app/gamma" },
      ],
      [],
      {},
    );
    const next = moveProjectGroup(groups, "/app/gamma/", "/app/alpha");
    assert.deepEqual(
      next.map((row) => row.name),
      ["gamma", "alpha", "beta"],
    );
    assert.equal(moveProjectGroup(groups, "/app/alpha", "/missing"), groups);
    assert.equal(moveProjectGroup(groups, "/app/alpha", "/app/alpha"), groups);
  });
});

describe("removeProjectGroup", () => {
  it("drops the matching project and keeps the others", () => {
    const groups = buildProjectGroups(
      [
        { name: "demo", path: "/app/projects/demo" },
        { name: "idle", path: "/app/projects/idle" },
      ],
      [],
      {},
    );
    const next = removeProjectGroup(groups, "/app/projects/Demo/");
    assert.deepEqual(
      next.map((row) => row.path),
      ["/app/projects/idle"],
    );
  });
});

describe("conversationForOpen", () => {
  const left = { id: "same", model: "grok-4.7" };
  const opened = { id: "same", model: "claude-sonnet-4-6" };
  const groups = [
    { path: "/repos/backrooms", conversations: [left] },
    { path: "/repos/apple", conversations: [opened, { id: "lava", model: "minimax-m2" }] },
  ];

  it("uses the live row while staying in the open project", () => {
    const live = [{ id: "same", model: "gpt-6.1-sol" }];
    assert.equal(conversationForOpen("same", "/repos/apple", "/repos/apple", live, groups)?.model, "gpt-6.1-sol");
    assert.equal(conversationForOpen("missing", "/repos/apple", "/repos/apple", live, groups), undefined);
  });

  it("reads the other project instead of the list being left", () => {
    const current = [left, { id: "lava", model: "gpt-6.1-sol" }];
    assert.equal(
      conversationForOpen("lava", "/repos/apple", "/repos/backrooms", current, groups)?.model,
      "minimax-m2",
    );
    assert.equal(
      conversationForOpen("same", "/repos/apple/", "/repos/backrooms", current, groups)?.model,
      "claude-sonnet-4-6",
    );
    assert.equal(conversationForOpen("lava", "/repos/missing", "/repos/backrooms", current, groups), undefined);
  });
});

describe("prependChatInGroups", () => {
  it("puts a new chat above that project and leaves the others alone", () => {
    const groups = buildProjectGroups(
      [
        { name: "api", path: "/app/api" },
        { name: "web", path: "/app/web" },
      ],
      [],
      {
        "/app/api": {
          conversations: [{ id: "old", title: "Old", created_at: "t", updated_at: "t" }],
          journeys: [],
        },
      },
    );
    const created = { id: "new", title: "Handoff", created_at: "t2", updated_at: "t2" };
    const next = prependChatInGroups(groups, "/app/api/", created);
    assert.deepEqual(
      next[0].conversations.map((row) => row.id),
      ["new", "old"],
    );
    assert.deepEqual(next[1].conversations, []);
    assert.equal(prependChatInGroups(next, "/app/api", created), next);
    assert.equal(prependChatInGroups(groups, "/missing", created), groups);
    assert.deepEqual(
      prependProjectChat([{ id: "old", title: "Old", created_at: "t", updated_at: "t" }], created).map((row) => row.id),
      ["new", "old"],
    );
  });
});

describe("sidebarProjects", () => {
  it("keeps saved projects, including folders outside the default directory, and drops duplicate paths", () => {
    const rows = sidebarProjects(
      [
        { name: "demo", path: "/Users/me/twanagent-dev/projects/demo" },
        { name: "release", path: "/Users/me/twanagent/projects/release" },
        { name: "outside", path: "/Users/me/code/outside" },
        { name: "again", path: "/Users/me/twanagent-dev/projects/Demo" },
      ],
      "/Users/me/twanagent-dev/projects",
    );
    assert.deepEqual(
      rows.map((row) => row.name),
      ["demo", "release", "outside"],
    );
    assert.deepEqual(sidebarProjects([], ""), []);
  });
});

describe("nextTopSort", () => {
  it("puts a new row above the current top", () => {
    assert.equal(nextTopSort([]), 0);
    assert.equal(nextTopSort([0, 1, 2]), -1);
    assert.equal(nextTopSort([-3, 0, 4]), -4);
    assert.equal(nextTopSort([undefined, 2]), -1);
  });
});

describe("isAppProject", () => {
  it("is true only for a direct child of the app projects folder", () => {
    assert.equal(isAppProject("/app/projects/demo", "/app/projects"), true);
    assert.equal(isAppProject("/app/projects/demo/", "/app/Projects"), true);
    assert.equal(isAppProject("/app/projects", "/app/projects"), false);
    assert.equal(isAppProject("/app/projects/demo/src", "/app/projects"), false);
    assert.equal(isAppProject("/Users/me/code", "/app/projects"), false);
    assert.equal(isAppProject("/app/projects/demo", ""), false);
  });
});

describe("archived conversations", () => {
  it("hides archived chats until the archive is open", () => {
    const rows = [
      chat("live"),
      { ...chat("old"), archived: true },
      { ...chat("gone"), archived: true },
    ];
    assert.deepEqual(
      visibleConversations(rows, false).map((row) => row.id),
      ["live"],
    );
    assert.deepEqual(
      visibleConversations(rows, true).map((row) => row.id),
      ["old", "gone"],
    );
    assert.equal(projectHasArchived(rows), true);
    assert.equal(projectHasArchived([chat("live")]), false);
  });

  it("hides bots and their background tasks", () => {
    const rows = [
      chat("live"),
      { ...chat("bot"), kind: "bot" },
      { ...chat("task"), parent_id: "bot" },
      { ...chat("child"), kind: "subagent" },
      { ...chat("issue-chat"), kind: "issue" },
    ];
    assert.deepEqual(
      visibleConversations(rows, false).map((row) => row.id),
      ["live"],
    );
    assert.equal(isProjectChat({ ...chat("issue-chat"), kind: "issue" }), false);
    assert.equal(isProjectChat(chat("live")), true);
    assert.equal(isProjectChat({ ...chat("bot"), kind: "bot" }), false);
    assert.equal(isProjectChat({ ...chat("task"), parent_id: "bot" }), false);
  });
});

describe("adoptSavedProject", () => {
  const path = "/data/mounts/8830-id";
  const groups = [{ name: "8830-id", path, conversations: [], journeys: [] }];
  const remotes = [{ mount_path: path, remote_path: "/home/dev/projects/demo", machine_id: "m1", name: "demo" }];
  const machines = [{ id: "m1", name: "box", host: "box.local", user: "dev", port: 22 }];

  it("names a new cloud project and marks its server", () => {
    const [row] = adoptSavedProject(groups, path, [{ name: "demo", path }], remotes, machines);
    assert.equal(row.name, "demo");
    assert.equal(row.remote, true);
    assert.equal(row.server?.machineName, "box");
    assert.equal(adoptSavedProject(groups, path, [], remotes, [])[0].name, "demo");
  });

  it("leaves unchanged and removed rows alone", () => {
    assert.equal(adoptSavedProject(groups, path, [{ name: "8830-id", path }], [], []), groups);
    assert.equal(adoptSavedProject(groups, "/gone", [{ name: "x", path: "/gone" }], [], []), groups);
  });
});

describe("withRemoteServers", () => {
  it("marks a cloud mount and its chats before SSH answers", () => {
    const rows = withRemoteServers(
      [{ name: "5cb4c05d", path: "/Mounts/ascii-train-map" }],
      [
        {
          mount_path: "/mounts/ascii-train-map",
          remote_path: "/home/twanluttik/projects/ascii-train-map",
          machine_id: "m1",
          name: "ascii-train-map",
        },
      ],
      [{ id: "m1", name: "Testsss", host: "100.127.137.60", user: "twanluttik", port: 22 }],
    );
    assert.equal(rows[0]?.remote, true);
    assert.equal(rows[0]?.server?.host, "100.127.137.60");
    assert.equal(rows[0]?.server?.remotePath, "/home/twanluttik/projects/ascii-train-map");
    const threads = sidebarThreads([
      {
        ...rows[0],
        name: "ascii-train-map",
        conversations: [{ id: "b0def786-8d22-4814-b97b-1cc04df09d27", title: "train" }],
      },
    ]);
    assert.equal(threads[0]?.server, "Testsss");
    assert.deepEqual(threads[0]?.machine, { host: "100.127.137.60", port: 22, online: true });
  });

  it("does not mark a folder that is not a cloud mount", () => {
    const rows = withRemoteServers(
      [{ name: "local", path: "/work/local", missing: true }],
      [{ mount_path: "/mounts/other", remote_path: "/srv/other", machine_id: "m1" }],
      [{ id: "m1", name: "box", host: "10.0.0.1", user: "me", port: 22 }],
    );
    assert.equal(rows[0]?.remote, undefined);
    assert.equal(rows[0]?.server, undefined);
    assert.equal(rows[0]?.missing, true);
  });

  it("does not treat a cloud mount as a deleted folder", () => {
    const rows = withRemoteServers(
      [{ name: "5cb4c05d", path: "/Mounts/ascii-train-map", missing: true }],
      [
        {
          mount_path: "/mounts/ascii-train-map",
          remote_path: "/home/twanluttik/projects/ascii-train-map",
          machine_id: "m1",
        },
      ],
      [{ id: "m1", name: "Testsss", host: "100.127.137.60", user: "twanluttik", port: 22 }],
    );
    assert.equal(rows[0]?.remote, true);
    assert.equal(rows[0]?.missing, false);
  });
});

describe("applyProjectPresence", () => {
  it("saves a deleted folder on the project and clears it when the folder is back", () => {
    const groups = [
      { name: "Demo", path: "/work/Demo", missing: false, conversations: [], journeys: [] },
      { name: "Other", path: "/work/other", conversations: [], journeys: [] },
    ];
    const gone = applyProjectPresence(groups, [
      { path: "/work/demo", missing: true },
      { path: "/work/other", missing: false },
    ]);
    assert.equal(gone[0]?.missing, true);
    assert.equal(gone[1]?.missing, undefined);
    assert.equal(gone[0]?.conversations, groups[0]?.conversations);
    const back = applyProjectPresence(gone, [
      { path: "/work/demo", missing: false },
      { path: "/work/other" },
    ]);
    assert.equal(back[0]?.missing, false);
    assert.equal(applyProjectPresence(back, [{ path: "/work/demo", missing: false }]), back);
    assert.equal(applyProjectPresence([], [{ path: "/work/demo", missing: true }]).length, 0);
  });
});

describe("relocateProjectGroup", () => {
  it("keeps the chats and drops the missing mark when the folder moves", () => {
    const groups = [
      {
        name: "Demo",
        path: "/old/Demo",
        missing: true,
        conversations: [chat("c1")],
        journeys: [],
      },
      { name: "Other", path: "/work/other", conversations: [], journeys: [] },
    ];
    const moved = relocateProjectGroup(groups, "/old/demo", { path: "/new/Demo", name: "Demo" });
    assert.equal(moved[0]?.path, "/new/Demo");
    assert.equal(moved[0]?.missing, false);
    assert.equal(moved[0]?.conversations[0]?.id, "c1");
    assert.equal(moved[1]?.path, "/work/other");
    assert.equal(relocateProjectGroup(groups, "/missing", { path: "/new/Demo", name: "Demo" }), groups);
  });
});

describe("sidebar threads", () => {
  it("lists chats from every project, newest first, and skips bots and archived chats", () => {
    const groups = [
      {
        name: "Orca",
        path: "/work/orca",
        conversations: [
          { ...chat("old"), title: "Old", updated_at: "2026-01-01T00:00:00Z" },
          { ...chat("bot"), kind: "bot", title: "Ada" },
          { ...chat("gone"), title: "Gone", archived: true },
        ],
      },
      {
        name: "Notes",
        path: "/work/notes",
        conversations: [{ ...chat("new"), title: "New", updated_at: "2026-02-01T00:00:00Z", preview: "hello" }],
      },
    ];
    assert.deepEqual(
      sidebarThreads(groups).map((row) => row.id),
      ["new", "old"],
    );
    const tied = sidebarThreads([
      {
        name: "Orca",
        path: "/work/orca",
        conversations: [
          { ...chat("b"), title: "B", updated_at: "2026-02-01T00:00:00Z" },
          { ...chat("a"), title: "A", updated_at: "2026-02-01T00:00:00Z" },
        ],
      },
    ]);
    assert.deepEqual(
      tied.map((row) => row.id),
      ["a", "b"],
    );
    assert.deepEqual(sidebarThreads(groups)[0], {
      id: "new",
      title: "New",
      path: "/work/notes",
      project: "Notes",
      branch: "",
      updatedAt: "2026-02-01T00:00:00Z",
      preview: "hello",
      model: "",
      modelsUsed: [],
      server: "",
      homes: ["/work/notes"],
    });
  });

  it("lists the same id under each project, and does not let one archive hide the other", () => {
    const rows = sidebarThreads([
      {
        name: "Orca",
        path: "/work/orca",
        conversations: [{ ...chat("shared"), title: "On Orca", archived: true }],
      },
      {
        name: "Notes",
        path: "/work/notes",
        conversations: [{ ...chat("shared"), title: "On Notes", updated_at: "2026-02-01T00:00:00Z" }],
      },
    ]);
    assert.deepEqual(
      rows.map((row) => [row.path, row.title]),
      [["/work/notes", "On Notes"]],
    );
  });

  it("keeps a running chat and anything updated inside the recent window", () => {
    const now = Date.parse("2026-04-10T00:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const rows = [
      { id: "fresh", updatedAt: new Date(now - day).toISOString() },
      { id: "edge", updatedAt: new Date(now - 2 * day).toISOString() },
      { id: "old", updatedAt: new Date(now - 2 * day - 1).toISOString() },
      { id: "running", updatedAt: new Date(now - 20 * day).toISOString() },
      { id: "blank", updatedAt: "" },
    ];
    assert.deepEqual(
      recentSidebarThreads(rows, { now, days: 2, activeIds: new Set(["running"]) }).map((row) => row.id),
      ["fresh", "edge", "running"],
    );
  });

  it("keeps older chats in a past section, and can bring one back or leave it active", () => {
    const now = Date.parse("2026-04-10T00:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const rows = [
      { id: "fresh", updatedAt: new Date(now - day).toISOString() },
      { id: "old", updatedAt: new Date(now - 10 * day).toISOString() },
    ];
    const empty = { stay: [], returned: {}, parked: {} };
    assert.deepEqual(
      sidebarAgeSections(rows, { now, days: 2, hold: empty }).past.map((row) => row.id),
      ["old"],
    );
    const stayed = sidebarStay(empty, "old", true);
    assert.deepEqual(sidebarAgeSections(rows, { now, days: 2, hold: stayed }).active.map((row) => row.id), [
      "fresh",
      "old",
    ]);
    const brought = sidebarMoveBack(empty, "old", now);
    assert.deepEqual(sidebarAgeSections(rows, { now, days: 2, hold: brought }).active.map((row) => row.id), [
      "fresh",
      "old",
    ]);
    assert.deepEqual(
      sidebarAgeSections(rows, { now: now + 3 * day, days: 2, hold: brought }).past.map((row) => row.id),
      ["fresh", "old"],
    );
    const parked = sidebarMoveToPast(empty, "fresh", now);
    assert.deepEqual(sidebarAgeSections(rows, { now, days: 2, hold: parked }).past.map((row) => row.id), [
      "fresh",
      "old",
    ]);
  });

  it("marks a captain thread so the sidebar can lift it out of the chat list", () => {
    const rows = sidebarThreads([
      {
        name: "Notes",
        path: "/work/notes",
        conversations: [
          { ...chat("talk"), title: "Talk" },
          { ...chat("lead"), title: "Lead", kind: "captain" },
        ],
      },
    ]);
    assert.equal(rows.find((row) => row.id === "lead")?.kind, "captain");
    assert.equal(rows.find((row) => row.id === "talk")?.kind, undefined);
  });

  it("keeps the model and whether the project is on a server", () => {
    const rows = sidebarThreads([
      {
        name: "Cloud",
        path: "/remote/app",
        remote: true,
        server: { machineName: "build-box", host: "10.0.0.8" },
        conversations: [{ ...chat("one"), title: "One", model: "grok-4", models_used: ["grok-4", " "] }],
      },
    ]);
    assert.equal(rows[0]?.server, "build-box");
    assert.deepEqual(rows[0]?.machine, { host: "10.0.0.8", port: 22, online: true });
    assert.equal(rows[0]?.model, "grok-4");
    assert.deepEqual(rows[0]?.modelsUsed, ["grok-4"]);
  });

  it("keeps a chat on its project when a worktree lists the same id", () => {
    const groups = [
      {
        name: "Orca",
        path: "/work/orca",
        conversations: [{ ...chat("shared"), title: "Shared", updated_at: "2026-01-01T00:00:00Z" }],
      },
    ];
    const extra = [
      {
        name: "Orca",
        path: "/work/orca-login",
        branch: "login",
        conversations: [{ ...chat("shared"), title: "Shared", updated_at: "2026-03-01T00:00:00Z" }],
      },
      {
        name: "Orca",
        path: "/work/orca-login",
        branch: "login",
        conversations: [{ ...chat("only"), title: "Only there", updated_at: "2026-03-02T00:00:00Z" }],
      },
    ];
    const rows = sidebarThreads(groups, extra);
    assert.equal(rows.find((row) => row.id === "shared")?.path, "/work/orca");
    assert.equal(rows.find((row) => row.id === "shared")?.updatedAt, "2026-03-01T00:00:00Z");
    assert.equal(rows.find((row) => row.id === "shared")?.title, "Shared");
    assert.deepEqual(rows.find((row) => row.id === "shared")?.homes, ["/work/orca", "/work/orca-login"]);
    assert.equal(threadOpenPath(rows.find((row) => row.id === "shared")!, "/work/orca-login"), "/work/orca-login");
    assert.equal(threadOpenPath(rows.find((row) => row.id === "shared")!, "/work/other"), "/work/orca");
    assert.equal(rows.find((row) => row.id === "only")?.branch, "login");
  });

  it("keeps a settled chat out even when a worktree still lists it", () => {
    const groups = [
      {
        name: "Orca",
        path: "/work/orca",
        conversations: [{ ...chat("shared"), title: "Shared", archived: true }],
      },
    ];
    const extra = [
      {
        name: "Orca",
        path: "/work/orca-login",
        branch: "login",
        conversations: [{ ...chat("shared"), title: "Shared" }],
      },
    ];
    assert.deepEqual(sidebarThreads(groups, extra), []);
    const both = sidebarThreads(
      [
        {
          name: "Orca",
          path: "/work/orca",
          conversations: [{ ...chat("shared"), title: "Orca" }],
        },
        {
          name: "Notes",
          path: "/work/notes",
          conversations: [{ ...chat("shared"), title: "Notes" }],
        },
      ],
      extra,
    );
    assert.deepEqual(
      both.map((row) => [row.path, row.title]),
      [
        ["/work/orca", "Orca"],
        ["/work/notes", "Notes"],
      ],
    );
  });
});

describe("chat selection", () => {
  const order: ChatSelection[] = [
    { path: "/work/orca", id: "a" },
    { path: "/work/orca", id: "b" },
    { path: "/work/notes", id: "a" },
    { path: "/work/notes", id: "c" },
  ];

  it("keeps the same chat id in two projects apart", () => {
    assert.notEqual(chatSelectionKey("/work/Orca/", "a"), chatSelectionKey("/work/notes", "a"));
    const next = nextChatSelection([], null, order[2], order, { toggle: true, range: false });
    assert.deepEqual(next.selected, [{ path: "/work/notes", id: "a" }]);
    const both = nextChatSelection(next.selected, next.anchor, order[0], order, { toggle: true, range: false });
    assert.deepEqual(
      both.selected.map((row) => chatSelectionKey(row.path, row.id)),
      [chatSelectionKey("/work/notes", "a"), chatSelectionKey("/work/orca", "a")],
    );
  });

  it("extends a shift range across projects and toggles a row back out", () => {
    const ranged = nextChatSelection([order[0]], order[0], order[3], order, { toggle: false, range: true });
    assert.deepEqual(ranged.selected, order);
    assert.deepEqual(ranged.anchor, order[0]);
    const dropped = nextChatSelection(ranged.selected, ranged.anchor, order[2], order, {
      toggle: true,
      range: false,
    });
    assert.deepEqual(
      dropped.selected.map((row) => row.id + "@" + row.path),
      ["a@/work/orca", "b@/work/orca", "c@/work/notes"],
    );
  });

  it("archives the selection only when the clicked chat is already in it", () => {
    assert.deepEqual(
      archiveTargets([order[0], order[2]], order[2]).map((row) => row.path),
      ["/work/orca", "/work/notes"],
    );
    assert.deepEqual(archiveTargets([order[0], order[2]], order[1]), [order[1]]);
  });
});

describe("collapsed projects", () => {
  it("toggles and expands using normalized keys", () => {
    const on = toggleCollapsedProject([], "/app/Demo/");
    assert.deepEqual(on, ["/app/demo"]);
    assert.equal(isProjectCollapsed(on, "/APP/demo"), true);
    assert.deepEqual(toggleCollapsedProject(on, "/app/demo"), []);
    assert.deepEqual(expandCollapsedProject(["/app/demo", "/app/other"], "/app/Demo/"), [
      "/app/other",
    ]);
  });
});

describe("nestGroupedProjects", () => {
  const projects = [
    { path: "/work/api", name: "api" },
    { path: "/work/web", name: "web" },
    { path: "/work/notes", name: "notes" },
    { path: "/work/apps", name: "apps" },
  ];
  const groups: ProjectGroupRow[] = [
    {
      path: "/work/apps",
      name: "apps",
      members: [
        { path: "/work/web", alias: "web", name: "web" },
        { path: "/work/api", alias: "api", name: "api" },
        { path: "/work/missing", alias: "missing", name: "missing" },
      ],
    },
  ];

  it("lists a group's children under the group, including a search hit", () => {
    assert.deepEqual(
      projectMenuRows(projects, groups).map((row) => `${row.depth}:${row.row.name}`),
      ["0:notes", "0:apps", "1:web", "1:api"],
    );
    assert.deepEqual(
      projectMenuRows(projects, groups, "api").map((row) => `${row.depth}:${row.row.name}`),
      ["0:apps", "1:api"],
    );
    assert.deepEqual(
      projectMenuRows(projects, groups, "apps").map((row) => row.row.name),
      ["apps", "web", "api"],
    );
  });

  it("does not treat the home folder in every path as a match", () => {
    const home = [
      { path: "/Users/twanluttik/projects/ascii-train-map", name: "ascii-train-map" },
      { path: "/Users/twanluttik/projects/TwanAgent", name: "TwanAgent" },
      { path: "/Users/twanluttik/projects/backrooms-sim", name: "backrooms-sim" },
    ];
    assert.deepEqual(
      projectMenuRows(home, [], "Twan").map((row) => row.row.name),
      ["TwanAgent"],
    );
    assert.deepEqual(
      projectMenuRows(home, [], "projects/ascii").map((row) => row.row.name),
      ["ascii-train-map"],
    );
  });

  it("hides members from the top and keeps their stored order", () => {
    const nested = nestGroupedProjects(projects, groups);
    assert.deepEqual(
      nested.top.map((row) => row.path),
      ["/work/notes", "/work/apps"],
    );
    assert.deepEqual(
      nested.byGroup.get("/work/apps")?.map((row) => row.path),
      ["/work/web", "/work/api"],
    );
  });

  it("toggles a project only while cmd is held", () => {
    const one = toggleProjectSelection([], "/work/api", true);
    assert.deepEqual(one, ["/work/api"]);
    const both = toggleProjectSelection(one, "/work/web", true);
    assert.deepEqual(both, ["/work/api", "/work/web"]);
    assert.deepEqual(toggleProjectSelection(both, "/work/API/", true), ["/work/web"]);
    assert.deepEqual(toggleProjectSelection(both, "/work/notes", false), []);
  });

  it("refuses a change that spans two repositories", () => {
    const members = groups[0].members;
    assert.deepEqual(oneGroupRepo(members, ["api/src/a.rs"]), {
      path: "/work/api",
      paths: ["src/a.rs"],
    });
    const mixed = oneGroupRepo(members, ["api/a.rs", "web/b.rs"]);
    assert.equal("error" in mixed, true);
  });
});
