import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFeedTracker, holdHostWatch } from "../host-watch.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("host watch", () => {
  it("holds, renews, and releases in order", async () => {
    const calls: string[] = [];
    let renew = () => {};
    let cleared = false;
    const release = holdHostWatch(
      ["a"],
      async (_watcher, id, on) => {
        calls.push(`${id}:${on}`);
        if (calls.length === 1) throw new Error("ignored");
      },
      { set: (fn) => ((renew = fn), 1), clear: () => (cleared = true) },
    );
    renew();
    release();
    await settle();
    assert.deepEqual(calls, ["a:true", "a:true", "a:false"]);
    assert.ok(cleared);
  });

  it("polls only servers without a fresh stream", () => {
    const feeds = createFeedTracker();
    assert.equal(feeds.heard("old", null, 0), false);
    assert.equal(feeds.covered("old", 0), false);
    assert.equal(feeds.heard("a", 1, 0), false);
    assert.equal(feeds.heard("a", 1, 2_000), false);
    assert.ok(feeds.covered("a", 5_000));
    assert.ok(!feeds.covered("a", 20_000));
  });

  it("asks for history again when the stream restarts", () => {
    const feeds = createFeedTracker();
    feeds.heard("a", 1, 0);
    assert.equal(feeds.heard("a", 2, 30_000), true);
    feeds.forget("a");
    assert.equal(feeds.heard("a", 3, 31_000), false);
  });
});
