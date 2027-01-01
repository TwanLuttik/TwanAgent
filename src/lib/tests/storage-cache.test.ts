import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SCAN_CANCELLED,
  STORAGE_MAX_AGE_MS,
  createStorageCache,
  expireStoredSize,
  measuredLabel,
  rowAgeLabel,
  splitTotal,
  sumSplits,
  type StorageSource,
} from "../storage-cache.ts";
import { STORAGE_ACTIVE_GAP_MS, STORAGE_CHECK_EVERY_MS } from "../storage-schedule.ts";
import type { ProjectStorageScan } from "../tauri.ts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  const world = {
    projects: ["/work/a", "/work/b"],
    measured: [] as string[],
    modes: [] as string[],
    now: 1_000_000_000_000,
    fail: false,
    failList: false,
    hold: false,
    activity: new Map<string, number>(),
    gates: new Map<string, { open: () => void; fail: (err: string) => void }>(),
  };
  const source: StorageSource = {
    listProjects: async () => {
      if (world.failList) throw new Error("down");
      return world.projects.map((path) => ({ path, name: "" }));
    },
    scan: async (path, mode) => {
      world.measured.push(path);
      world.modes.push(mode);
      if (world.fail) throw new Error("gone");
      if (world.hold) await new Promise<void>((open, fail) => world.gates.set(path, { open, fail }));
      const sizes = path === "/work/a" ? [{ path: "/work/a-feat", bytes: 10 }] : [];
      return {
        size: { project: 100, worktrees: 0, app: 0, worktree_count: sizes.length, app_managed: true, worktree_sizes: sizes },
        cleanable: [],
        branches: [{ path: "/work/a-feat", branch: "feat", bare: false, detached: false, main: false }],
        chats: 2,
        measured_at: world.now,
      };
    },
    cancel: async () => {
      for (const gate of world.gates.values()) gate.fail(SCAN_CANCELLED);
    },
    activity: async () => world.activity,
    loadCloud: async () => [{ id: "c", name: "c", path: "/srv/c", host: "dev@example", chats: 1 }],
  };
  return { store, world, data, source, open: () => createStorageCache(source, store, () => world.now, async () => {}) };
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
    assert.equal(again.get().local?.[0].chats, 2);
    assert.equal(again.get().local?.[0].measuredAt, t.world.now);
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
    assert.equal(t.open().get().local?.[0].measuredAt, t.world.now);
    await cache.sync();
    assert.deepEqual(t.world.measured, ["/work/a"]);
    t.world.measured = [];
    t.world.modes = [];
    t.world.now += STORAGE_MAX_AGE_MS;
    await cache.sync();
    assert.equal(t.world.measured.length, 2);
    assert.equal(cache.get().measuredAt, t.world.now);
    await Promise.all([cache.sync(), cache.sync(true)]);
    assert.deepEqual(t.world.modes, ["auto", "auto", "force", "force"]);
    assert.equal(cache.get().measuring, false);
  });

  it("publishes and saves each project as it finishes", async () => {
    const t = setup();
    t.world.projects = ["/work/a", "/work/b", "/work/c"];
    t.world.hold = true;
    const cache = t.open();
    const done = cache.sync();
    await flush();
    assert.equal(t.world.gates.size, 2);
    assert.equal(cache.get().scanning.size, 3);
    t.world.gates.get("/work/b")!.open();
    await flush();
    assert.deepEqual(cache.get().local?.map((row) => row.path), ["/work/b"]);
    assert.equal(cache.get().measuring, true);
    assert.equal(cache.get().scanning.has("/work/b"), false);
    // Quitting now keeps that result.
    assert.deepEqual(t.open().get().local?.map((row) => row.path), ["/work/b"]);
    t.world.gates.get("/work/a")!.open();
    t.world.gates.get("/work/c")!.open();
    await done;
    assert.equal(cache.get().local?.length, 3);
    assert.equal(cache.get().scanning.size, 0);
  });

  it("cancels a batch and keeps finished rows", async () => {
    const t = setup();
    t.world.projects = ["/work/a", "/work/b", "/work/c", "/work/d"];
    t.world.hold = true;
    const cache = t.open();
    const done = cache.sync();
    await flush();
    t.world.gates.get("/work/a")!.open();
    t.world.gates.delete("/work/a");
    await flush();
    cache.cancel();
    await done;
    assert.deepEqual(cache.get().local?.map((row) => row.path), ["/work/a"]);
    assert.equal(t.world.measured.length, 3);
    assert.equal(cache.get().measuring, false);
    assert.equal(cache.get().scanning.size, 0);
  });

  it("refreshes one row in full", async () => {
    const t = setup();
    const cache = t.open();
    await cache.sync();
    t.world.measured = [];
    t.world.modes = [];
    await Promise.all([cache.refresh("/work/b"), cache.refresh("/work/b")]);
    assert.deepEqual(t.world.measured, ["/work/b"]);
    assert.deepEqual(t.world.modes, ["force"]);
  });

  it("does not let an older scan undo a cleanup", async () => {
    const t = setup();
    const cache = t.open();
    await cache.sync();
    t.world.hold = true;
    const scan = cache.refresh("/work/b");
    await cache.cleaned([{ path: "/work/b", report: { freed: 40, removed: ["/work/b/dist"], failed: [] } }]);
    t.world.gates.get("/work/b")!.open();
    await scan;
    assert.equal(cache.get().local?.[1].bytes, 60);
  });

  it("checks in the background one project at a time", async () => {
    const t = setup();
    t.world.hold = true;
    const cache = t.open();
    const pass = cache.background();
    await flush();
    assert.deepEqual(t.world.measured, ["/work/a"]);
    assert.equal(cache.get().measuring, false);
    t.world.hold = false;
    t.world.gates.get("/work/a")!.open();
    await pass;
    assert.deepEqual(t.world.modes, ["background", "background"]);

    // A restart soon after measures nothing.
    t.world.measured = [];
    await t.open().background();
    assert.deepEqual(t.world.measured, []);

    // Activity on a worktree counts for its project.
    t.world.activity.set("/work/a-feat", t.world.now + 1000);
    t.world.now += STORAGE_ACTIVE_GAP_MS;
    await cache.background();
    assert.deepEqual(t.world.measured, ["/work/a"]);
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

  it("retries a project without a size at the next check", async () => {
    const t = setup();
    t.world.fail = true;
    const cache = t.open();
    await cache.sync();
    t.world.fail = false;
    t.world.measured = [];
    await cache.background();
    assert.equal(t.world.measured.length, 0);
    t.world.now += STORAGE_CHECK_EVERY_MS;
    await cache.background();
    assert.equal(cache.get().local?.[0].bytes, 100);
  });

  it("splits repo data from TwanAgent data", async () => {
    const t = setup();
    const plain = t.source.scan;
    t.source.scan = async (path, mode): Promise<ProjectStorageScan> => {
      const scan = await plain(path, mode);
      return { ...scan, size: { ...scan.size, breakdown: { repo: 150, chats: 20, attachments: 5 } } };
    };
    const cache = t.open();
    await cache.sync();
    const rows = cache.get().local ?? [];
    assert.equal(rows[0].bytes, 175);
    assert.deepEqual(splitTotal(sumSplits(rows)!), { repo: 300, app: 50, total: 350 });
    assert.equal(sumSplits([]), null);
  });

  it("measures again rows saved before the split or expired the old way", async () => {
    const t = setup();
    t.store.setItem(
      "twanagent.storageCache.v1",
      JSON.stringify({
        local: [
          { name: "a", path: "/work/a", bytes: 7, chats: 1, worktrees: [], at: t.world.now },
          { name: "b", path: "/work/b", bytes: 7, split: { repo: 7, chatData: 0, attachments: 0 }, cleanable: [], chats: 1, worktrees: [], at: 0 },
        ],
      }),
    );
    const cache = t.open();
    assert.equal(cache.get().local?.[0].bytes, 7);
    assert.equal(cache.get().local?.[1].measuredAt, undefined);
    await cache.sync();
    assert.deepEqual(t.world.measured, ["/work/a", "/work/b"]);
    assert.equal(cache.get().local?.[0].split?.repo, 100);
  });

  it("labels the age", () => {
    assert.equal(measuredLabel(null), "");
    assert.equal(measuredLabel(0, 1000), "Updated just now");
    assert.equal(measuredLabel(0, 5 * 60_000), "Updated 5m ago");
    assert.equal(measuredLabel(0, 3 * 3_600_000), "Updated 3h ago");
    assert.equal(measuredLabel(0, 50 * 3_600_000), "Updated 2d ago");
    assert.equal(rowAgeLabel(undefined), "");
    assert.equal(rowAgeLabel(0, 3 * 3_600_000), "Measured 3h ago");
  });
});
