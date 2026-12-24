import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GitWorktree } from "../tauri.ts";
import {
  chatCheckout,
  chatLookupOrder,
  findStoredChat,
  storedChatFolder,
  forgetChatCheckout,
  groupProjectsByWorktree,
  moveChatRecord,
  placeEditingChat,
  publishWorktreeLists,
  rememberChatCheckout,
  withoutLinkedWorktrees,
} from "../worktree.ts";

function tree(path: string, branch: string | null, main = false): GitWorktree {
  return {
    path,
    head: "abc",
    branch,
    bare: false,
    detached: branch == null,
    main,
  };
}

const main = tree("/work/billing", "main", true);
const opened = "/work/billing/worktrees/wip-chat1";
const linked = tree(opened, "wip-chat1");

function harness(listed: GitWorktree[]) {
  const calls: { workspace: string; branch: string }[] = [];
  const deps = {
    list: async () => listed,
    add: async (workspace: string, branch: string) => {
      calls.push({ workspace, branch });
      const created = tree(`${workspace}/worktrees/${branch.replace(/\//g, "-")}`, branch);
      return { worktrees: [...listed.filter((row) => row.branch !== branch), created], opened: created.path };
    },
    branch: "wip-chat1",
  };
  return { calls, deps };
}

function reset() {
  publishWorktreeLists({});
  forgetChatCheckout("chat-1");
}

describe("placeEditingChat", () => {
  it("stays on the open checkout and does not create a worktree", async () => {
    reset();
    const { calls, deps } = harness([main]);
    const placed = await placeEditingChat(
      { workspace: main.path, permission: "ask" },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, main.path);
    reset();
  });

  it("does not create a worktree for a read-only send", async () => {
    reset();
    const { calls, deps } = harness([main]);
    const placed = await placeEditingChat(
      { workspace: main.path, permission: "read-only" },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, main.path);
    reset();
  });

  it("keeps a non-git folder and does not create a worktree", async () => {
    reset();
    const folder = "/work/notes";
    const { calls, deps } = harness([]);
    const placed = await placeEditingChat(
      { workspace: folder, permission: "ask" },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, folder);
    reset();
  });

  it("does not create a worktree for a later message in the same chat", async () => {
    reset();
    rememberChatCheckout("chat-1", opened);
    const { calls, deps } = harness([main, linked]);
    const placed = await placeEditingChat(
      {
        workspace: main.path,
        permission: "approve-all",
        chatWorkspace: chatCheckout("chat-1"),
      },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, opened);
    const readOnlyLater = await placeEditingChat(
      {
        workspace: main.path,
        permission: "read-only",
        chatWorkspace: chatCheckout("chat-1"),
      },
      deps,
    );
    assert.equal(readOnlyLater.created, false);
    assert.equal(readOnlyLater.workspace, opened);
    assert.deepEqual(calls, []);
    reset();
  });

  it("stays on the open linked checkout instead of creating another", async () => {
    reset();
    const { calls, deps } = harness([main, linked]);
    const placed = await placeEditingChat(
      { workspace: opened, permission: "ask" },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, opened);
    const owned = await placeEditingChat(
      { workspace: opened, permission: "ask", chatWorkspace: opened },
      deps,
    );
    assert.equal(owned.created, false);
    assert.equal(owned.workspace, opened);
    assert.deepEqual(calls, []);
    reset();
  });

  it("keeps this chat's checkout when the worktree list fails", async () => {
    reset();
    let added = false;
    const placed = await placeEditingChat(
      { workspace: main.path, permission: "ask", chatWorkspace: opened },
      {
        list: async () => {
          throw new Error("git failed");
        },
        add: async () => {
          added = true;
          throw new Error("should not add");
        },
      },
    );
    assert.equal(added, false);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, opened);
    reset();
  });

  it("does not file a read-only send on someone else's checkout", async () => {
    reset();
    const { calls, deps } = harness([main, linked]);
    const placed = await placeEditingChat(
      { workspace: opened, permission: "read-only" },
      deps,
    );
    assert.deepEqual(calls, []);
    assert.equal(placed.created, false);
    assert.equal(placed.workspace, main.path);
    reset();
  });

  it("nests a linked checkout under the main project", () => {
    publishWorktreeLists({ [main.path]: [main, linked] });
    const projects = [
      { name: "Billing", path: main.path },
      { name: "wip-chat1", path: opened },
    ];
    const grouped = groupProjectsByWorktree(projects, { [main.path]: [main, linked] });
    assert.deepEqual(
      grouped.map((row) => row.path),
      [main.path],
    );
    assert.deepEqual(
      grouped[0]?.children.map((child) => child.path),
      [opened],
    );
    assert.deepEqual(
      withoutLinkedWorktrees(projects).map((row) => row.path),
      [main.path],
    );
    publishWorktreeLists({});
  });
});

describe("storedChatFolder", () => {
  const linkedRow = { path: linked.path, known: true, hasChat: true };
  const otherRow = { path: "/work/billing/worktrees/wip-other", known: true, hasChat: false };

  it("uses the open folder when the list is in and no linked checkout has the chat", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        openHasChat: true,
        listsLoaded: true,
        linked: [otherRow],
      }),
      main.path,
    );
  });

  it("uses the one linked checkout that already lists the chat", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        openHasChat: true,
        listsLoaded: true,
        linked: [linkedRow, otherRow],
      }),
      linked.path,
    );
  });

  it("does not guess while a linked list is still missing", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        openHasChat: true,
        listsLoaded: true,
        linked: [{ ...otherRow, known: false }],
      }),
      "",
    );
  });

  it("does not guess before the worktree list has loaded", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        openHasChat: true,
        listsLoaded: false,
        linked: [],
      }),
      "",
    );
  });

  it("keeps a remembered checkout only when that list still has the chat", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        remembered: linked.path,
        openHasChat: true,
        listsLoaded: true,
        linked: [linkedRow],
      }),
      linked.path,
    );
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        remembered: linked.path,
        openHasChat: true,
        listsLoaded: true,
        linked: [otherRow],
      }),
      "",
    );
  });

  it("does not pick one checkout when two linked lists have the chat", () => {
    assert.equal(
      storedChatFolder({
        id: "chat-1",
        open: main.path,
        openHasChat: false,
        listsLoaded: true,
        linked: [linkedRow, { ...otherRow, hasChat: true }],
      }),
      "",
    );
  });
});

describe("findStoredChat", () => {
  const other = tree("/work/billing/worktrees/wip-other", "wip-other");

  it("finds a linked checkout before the open main folder", async () => {
    const probed: string[] = [];
    const found = await findStoredChat(
      { id: "chat-1", open: main.path, worktrees: [main, linked] },
      async (path) => {
        probed.push(path);
        return path === linked.path;
      },
    );
    assert.equal(found, linked.path);
    assert.deepEqual(probed, [linked.path]);
  });

  it("keeps looking when the open linked folder is not this chat", async () => {
    const found = await findStoredChat(
      { id: "chat-1", open: opened, worktrees: [main, linked, other] },
      async (path) => path === main.path,
    );
    assert.equal(found, main.path);
  });

  it("uses the saved tab home before scanning other checkouts", async () => {
    const probed: string[] = [];
    const found = await findStoredChat(
      {
        id: "chat-1",
        open: main.path,
        tabHome: other.path,
        worktrees: [main, linked, other],
      },
      async (path) => {
        probed.push(path);
        return path === other.path;
      },
    );
    assert.equal(found, other.path);
    assert.deepEqual(probed, [other.path]);
    assert.deepEqual(chatLookupOrder({ open: main.path, tabHome: other.path, worktrees: [main, linked, other] }), [
      other.path,
      linked.path,
      main.path,
    ]);
  });

  it("prefers a linked copy when the tab home is still the main folder", async () => {
    const probed: string[] = [];
    const found = await findStoredChat(
      { id: "chat-1", open: main.path, tabHome: main.path, worktrees: [main, linked] },
      async (path) => {
        probed.push(path);
        return true;
      },
    );
    assert.equal(found, linked.path);
    assert.equal(probed[0], linked.path);
  });

  it("returns nothing when no checkout has the row", async () => {
    const found = await findStoredChat(
      { id: "chat-1", open: main.path, worktrees: [main, linked] },
      async () => false,
    );
    assert.equal(found, "");
  });
});

describe("moveChatRecord", () => {
  const record = {
    id: "chat-1",
    messages: [{ role: "user", content: "keep me" }],
    compaction: { summary: "earlier", through: 1 },
    context_usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };

  it("saves the full record before deleting the source", async () => {
    const saved: { path: string; record: typeof record }[] = [];
    const removed: string[] = [];
    const error = await moveChatRecord(main.path, opened, "chat-1", record, {
      save: async (path, row) => {
        saved.push({ path, record: row });
      },
      remove: async (path) => {
        removed.push(path);
      },
    });
    assert.equal(error, "");
    assert.deepEqual(saved, [{ path: opened, record }]);
    assert.deepEqual(removed, [main.path]);
  });

  it("does not delete or report success when the save fails", async () => {
    let removed = false;
    const error = await moveChatRecord(main.path, opened, "chat-1", record, {
      save: async () => {
        throw new Error("disk full");
      },
      remove: async () => {
        removed = true;
      },
    });
    assert.equal(error, "disk full");
    assert.equal(removed, false);
  });

  it("reports a delete failure after a successful save", async () => {
    let saved = false;
    const error = await moveChatRecord(main.path, opened, "chat-1", record, {
      save: async () => {
        saved = true;
      },
      remove: async () => {
        throw new Error("row is busy");
      },
    });
    assert.equal(saved, true);
    assert.equal(error, "row is busy");
  });
});
