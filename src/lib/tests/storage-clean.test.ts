import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStorageCache, type StorageProject } from "../storage-cache.ts";
import {
  arrangeStorage,
  cleanPlan,
  pickable,
  pickState,
  savingsByKind,
  storageLists,
  togglePicked,
} from "../storage-clean.ts";
import type { CleanableFolder, CleanableKind } from "../tauri.ts";

const none = new Set<CleanableKind>();
const folder = (path: string, bytes: number, kind: CleanableKind = "deps", worktree?: string): CleanableFolder => ({
  path,
  rel: path.split("/").pop()!,
  kind,
  bytes,
  ...(worktree ? { worktree } : {}),
});
const stored = (name: string, repo: number, cleanable: CleanableFolder[] = [], extra: Partial<StorageProject> = {}): StorageProject => ({
  name,
  path: `/work/${name}`,
  bytes: repo + 10,
  split: { repo, chatData: 10, attachments: 0 },
  chats: 1,
  worktrees: [],
  cleanable,
  ...extra,
});
const source = (name: string, chats: { id: string; kind?: string; updated_at?: string }[] = []) => ({
  name,
  path: `/work/${name}`,
  conversations: chats,
});
const groups = [
  {
    path: "/work/suite",
    name: "suite",
    members: ["api", "web"].map((name) => ({ path: `/work/${name}`, alias: name, name })),
  },
];
const local = [
  stored("suite", 0),
  stored("api", 100, [folder("/work/api/target", 80, "rust")]),
  stored("web", 300, [folder("/work/web/node_modules", 50), folder("/work/web/dist", 20, "build")]),
  stored("solo", 200),
];
const sources = ["suite", "api", "web", "solo"].map((name) => source(name));

describe("storage grouping", () => {
  it("nests members under their group and sorts by the group's total", () => {
    const rows = storageLists(sources, local, [], { groups }).local;
    const items = arrangeStorage(rows, { groups });
    assert.deepEqual(items.map((item) => [item.row.name, item.depth]), [["suite", 0], ["web", 1], ["api", 1], ["solo", 0]]);
    assert.equal(items[0].totals.split?.repo, 400);
    assert.equal(items[0].totals.savings, 150);
    assert.equal(items[0].members?.length, 2);
    const bySavings = arrangeStorage(rows, { groups, sort: "savings" });
    assert.deepEqual(bySavings.map((item) => item.row.name), ["suite", "api", "web", "solo"]);
  });

  it("keeps the group above a matching member", () => {
    const rows = storageLists(sources, local, [], { groups }).local;
    const items = arrangeStorage(rows, { groups, query: "api" });
    assert.deepEqual(items.map((item) => item.row.name), ["suite", "api"]);
    assert.deepEqual(pickable(items[0].shown!, none), ["/work/api"]);
  });

  it("keeps cloud mounts out of the local list before the sidebar loads", () => {
    const cloud = [{ id: "c", name: "remote", path: "/srv/remote", host: "dev@example", mount: "/work/solo", chats: 3 }];
    const lists = storageLists([], local, cloud);
    assert.ok(!lists.local.some((row) => row.path === "/work/solo"));
    assert.equal(lists.cloud[0].machine, "dev@example");
    assert.equal(lists.cloud[0].chats, 3);
    assert.equal(lists.local[0].chats, 1);
  });
});

describe("storage cleaning", () => {
  it("adds up the selected projects and kinds", () => {
    const rows = storageLists(sources, local, [], { groups }).local;
    const keys = pickable(rows, none);
    assert.deepEqual(keys, ["/work/api", "/work/web"]);
    let picked = togglePicked(new Set(), ["/work/api"]);
    assert.equal(pickState(keys, picked), "some");
    assert.equal(cleanPlan(rows, picked, none).bytes, 80);
    picked = togglePicked(picked, keys);
    assert.equal(pickState(keys, picked), "all");
    const plan = cleanPlan(rows, picked, none);
    assert.equal(plan.bytes, 150);
    assert.equal(plan.folders, 3);
    const noRust = cleanPlan(rows, picked, new Set<CleanableKind>(["rust"]));
    assert.deepEqual(noRust.jobs.map((job) => job.name), ["web"]);
    assert.equal(noRust.bytes, 70);
    assert.equal(togglePicked(picked, keys).size, 0);
    assert.deepEqual(savingsByKind(rows).map((kind) => [kind.id, kind.bytes]), [["deps", 50], ["rust", 80], ["build", 20]]);
  });

  it("leaves projects alone while a chat works in them, their worktree, or their group", () => {
    const tree = { path: "/trees/feat", branch: "feat", bytes: 5 };
    const withTree = local.map((row) => (row.name === "web" ? { ...row, worktrees: [tree] } : row));
    const busyTree = storageLists(sources, withTree, [], {
      groups,
      worktreeChats: () => [{ id: "t", kind: "subagent" }],
      running: (id) => id === "t",
    }).local;
    assert.deepEqual(pickable(busyTree, none), ["/work/api"]);
    const busyGroup = storageLists([source("suite", [{ id: "g" }]), ...sources.slice(1)], local, [], {
      groups,
      running: (id) => id === "g",
    }).local;
    assert.deepEqual(pickable(busyGroup, none), []);
  });

  it("scans saved rows once and keeps the figures after a cleanup", async () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    store.setItem(
      "twanagent.storageCache.v1",
      JSON.stringify({
        local: [{ name: "a", path: "/work/a", bytes: 7, split: { repo: 7, chatData: 0, attachments: 0 }, chats: 1, worktrees: [], at: 1000 }],
      }),
    );
    const folders = [folder("/work/a/node_modules", 60), folder("/trees/f/dist", 30, "build", "/trees/f")];
    let scans = 0;
    const cache = createStorageCache(
      {
        listProjects: async () => [{ path: "/work/a", name: "a" }],
        scan: async () => {
          scans++;
          return {
            size: { project: 200, worktrees: 0, app: 0, worktree_count: 1, app_managed: true, worktree_sizes: [{ path: "/trees/f", bytes: 50 }] },
            cleanable: folders,
            branches: [],
            chats: 0,
            measured_at: 2000,
          };
        },
        loadCloud: async () => [],
      },
      store,
      () => 2000,
    );
    await cache.sync();
    await cache.sync();
    assert.equal(scans, 1);
    assert.equal(cache.get().local?.[0].cleanable?.length, 2);

    await cache.cleaned([{ path: "/work/a", report: { freed: 35, removed: ["/trees/f/dist"], failed: [] } }]);
    await cache.sync();
    const row = cache.get().local![0];
    assert.equal(row.bytes, 170);
    assert.equal(row.worktrees[0].bytes, 20);
    assert.equal(row.cleanable?.length, 1);
    assert.equal(scans, 1);
    assert.equal(JSON.parse(data.get("twanagent.storageCache.v1")!).local[0].bytes, 170);

    // A failed removal leaves the figures uncertain, so that project is measured again.
    await cache.cleaned([{ path: "/work/a", report: { freed: 0, removed: [], failed: [{ path: "/work/a/node_modules", error: "no" }] } }]);
    assert.equal(scans, 2);
    assert.equal(cache.get().local?.[0].bytes, 200);
  });
});
