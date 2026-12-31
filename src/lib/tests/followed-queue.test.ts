import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bindFollowedQueue, releaseFollowedQueue } from "../followed-queue.ts";
import { chatShouldQueue, enqueuePending, takeNextPending, type PendingMessage } from "../turn.ts";

describe("messages queued behind a watched turn", () => {
  it("are sent when that turn ends", () => {
    const turns = new Map<string, AbortController>([["cap", new AbortController()]]);
    let pending: Record<string, PendingMessage[]> = {};
    const sent: string[] = [];
    bindFollowedQueue(turns, (id, workspace) => {
      const next = takeNextPending(pending, id);
      pending = next.pending;
      if (next.item) sent.push(`${workspace}:${next.item.text}`);
    });
    assert.equal(chatShouldQueue(turns, "cap"), true);
    pending = enqueuePending(pending, "cap", "hello");
    assert.equal(releaseFollowedQueue(turns, "cap", "/p", []), false);
    assert.deepEqual(sent, []);
    turns.delete("cap");
    assert.equal(releaseFollowedQueue(turns, "cap", "/p", []), true);
    assert.deepEqual(sent, ["/p:hello"]);
  });

  it("uses the latest binding and ignores unknown maps", () => {
    const turns = new Map<string, AbortController>();
    const calls: string[] = [];
    bindFollowedQueue(turns, () => calls.push("old"));
    bindFollowedQueue(turns, () => calls.push("new"));
    releaseFollowedQueue(turns, "cap", "/p", []);
    assert.deepEqual(calls, ["new"]);
    assert.equal(releaseFollowedQueue(new Map(), "cap", "/p", []), false);
    assert.equal(releaseFollowedQueue(undefined, "cap", "/p", []), false);
  });
});
