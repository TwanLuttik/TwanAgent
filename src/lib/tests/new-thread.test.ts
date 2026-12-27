import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { threadSources } from "../new-thread.ts";
import { newThreadKind, newThreadOpen, setNewThreadOpen, takeNewThreadKind } from "../new-thread-open.ts";

describe("new thread sources", () => {
  it("names this Mac and counts the other machines", () => {
    const rows = threadSources("", 2);
    assert.deepEqual(
      rows.map((row) => row.hint),
      ["Install the GitHub App", "This Mac, 1 more", "Clone onto this Mac", "No repository yet"],
    );
    assert.equal(threadSources("", 1)[1]?.hint, "This Mac");
  });

  it("filters sources by the search", () => {
    assert.deepEqual(
      threadSources("git", 1).map((row) => row.id),
      ["github", "git"],
    );
    assert.deepEqual(threadSources("empty", 3).map((row) => row.id), ["empty"]);
  });
});

describe("new thread kind", () => {
  it("keeps captain until the chat is created", () => {
    setNewThreadOpen(true, "captain");
    assert.equal(newThreadOpen(), true);
    assert.equal(newThreadKind(), "captain");
    setNewThreadOpen(false, "keep");
    assert.equal(newThreadKind(), "captain");
    assert.equal(takeNewThreadKind(), "captain");
    assert.equal(newThreadKind(), "chat");
    setNewThreadOpen(false);
  });

  it("forgets captain when the card closes without sending", () => {
    setNewThreadOpen(true, "captain");
    setNewThreadOpen(false);
    assert.equal(newThreadKind(), "chat");
    assert.equal(newThreadOpen(), false);
  });
});
