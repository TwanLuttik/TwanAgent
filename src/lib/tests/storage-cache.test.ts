import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STORAGE_MAX_AGE_MS, createStorageCache, expireStoredSize, measuredLabel, splitTotal, sumSplits, type StorageSource } from "../storage-cache.ts";

function setup() {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  const world = { projects: ["/work/a", "/work/b"], measured: [] as string[], now: 1_000_000_000_000, fail: false, failList: false };
  const source: StorageSource = {
    listProjects: async () => {
      if (world.failList) throw new Error("down");
      return world.projects.map((path) => ({ path, name: "" }));
    },
    listConversations: async () => [1, 2],
    projectRemoval: async (path) => {
      world.measured.push(path);
      if (world.fail) throw new Error("gone");
      const sizes = path === "/work/a" ? [{ path: "/work/a-feat", bytes: 10 }] : [];
      return { project: 100, worktrees: 0, app: 0, worktree_count: sizes.length, app_managed: true, worktree_sizes: sizes };
    },
    gitWorktrees: async () => [{ path: "/work/a-feat", branch: "feat", bare: false, detached: false, main: false }],
    loadCloud: async () => [{ id: "c", name: "c", path: "/srv/c", host: "dev@example", chats: 1 }],
  };
  return { store, world, data, source, open: () => createStorageCache(source, store, () => world.now) };
}

describe("storage cache", () => {
  it("reuses saved values after a restart", async () => {
    const t = setup();
    const first = t.open();
    assert.equal(first.get().local, null);
    await Promise.all([first.sync(), first.sync()]);
    assert.equal(t.world.measured.length, 2);
    const again = t.open();
    assert.equal(again.get().local?.[0].worktrees[0].branch, "feat");
    assert.equal(again.get().cloud?.length, 1);
    await again.sync();
    assert.equal(t.world.measured.length, 2);
  });

  it("measures only new projects and drops removed ones", async () => {
    const t = setup();
    const cache = t.open();
    await cache.sync();
    t.world.measured = [];
    t.world.projects = ["/work/a", "/work/new", "/work/a-feat"];
    await cache.sync();
    assert.deepEqual(t.world.measured, ["/work/new", "/work/a-feat"]);
    assert.deepEqual(cache.get().local?.map((row) => row.name), ["a", "new"]);
  });

  it("measures again when asked, when stale, or when folders changed", async () => {
    const t = setup();
    const cache = t.open();
    await cache.sync();
    t.world.measured = [];
    expireStoredSize(["/elsewhere", "/work/a-feat"], t.store);
    await cache.sync();
    assert.deepEqual(t.world.measured, ["/work/a"]);
    t.world.measured = [];
    t.world.now += STORAGE_MAX_AGE_MS;
    await cache.sync();
    assert.equal(t.world.measured.length, 2);
    assert.equal(cache.get().measuredAt, t.world.now);
    await Promise.all([cache.sync(), cache.sync(true)]);
    assert.equal(t.world.measured.length, 4);
    assert.equal(cache.get().measuring, false);
  });

  it("keeps saved values when a refresh fails", async () => {
    const t = setup();
    const cache = t.open();
    await cache.sync();
    t.world.fail = true;
    await cache.sync(true);
    assert.equal(cache.get().local?.[0].bytes, 100);
    t.world.failList = true;
    await cache.sync(true);
    assert.equal(cache.get().local?.length, 2);
    assert.equal(cache.get().measuring, false);
    t.data.clear();
    const empty = t.open();
    await empty.sync();
    assert.deepEqual(empty.get().local, []);
  });

  it("splits repo data from TwanAgent data", async () => {
    const t = setup();
    const plain = t.source.projectRemoval;
    t.source.projectRemoval = async (path) => ({ ...(await plain(path)), breakdown: { repo: 150, chats: 20, attachments: 5 } });
    const cache = t.open();
    await cache.sync();
    const rows = cache.get().local ?? [];
    assert.equal(rows[0].bytes, 175);
    assert.deepEqual(splitTotal(sumSplits(rows)!), { repo: 300, app: 50, total: 350 });
    assert.equal(sumSplits([]), null);
  });

  it("measures again rows saved before the split", async () => {
    const t = setup();
    t.store.setItem(
      "twanagent.storageCache.v1",
      JSON.stringify({ local: [{ name: "a", path: "/work/a", bytes: 7, chats: 1, worktrees: [], at: t.world.now }] }),
    );
    t.world.projects = ["/work/a"];
    const cache = t.open();
    assert.equal(cache.get().local?.[0].bytes, 7);
    await cache.sync();
    assert.deepEqual(t.world.measured, ["/work/a"]);
    assert.equal(cache.get().local?.[0].split?.repo, 100);
  });

  it("labels the age", () => {
    assert.equal(measuredLabel(null), "");
    assert.equal(measuredLabel(0, 1000), "Updated just now");
    assert.equal(measuredLabel(0, 5 * 60_000), "Updated 5m ago");
    assert.equal(measuredLabel(0, 3 * 3_600_000), "Updated 3h ago");
    assert.equal(measuredLabel(0, 50 * 3_600_000), "Updated 2d ago");
  });
});
