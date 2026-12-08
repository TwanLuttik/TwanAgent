import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMPACTION_EVENT_TEXT,
  insertCompactionEvent,
  isCompactionEvent,
  isCompactionSummary,
  keepCompaction,
} from "../compact.ts";
import type { ChatMessage } from "../core.ts";

function user(content: string): ChatMessage {
  return { role: "user", content };
}
function assistant(content: string, tools?: ChatMessage["tool_calls"]): ChatMessage {
  return { role: "assistant", content, tool_calls: tools };
}
function tool(id: string, content: string): ChatMessage {
  return { role: "tool", tool_call_id: id, content };
}

const thread: ChatMessage[] = [
  user("fix the login bug"),
  assistant("", [{ id: "1", name: "read_file", arguments: '{"path":"src/login.ts"}' }]),
  tool("1", "export function login() {}"),
  assistant("Found it in src/login.ts."),
  user("also add a test"),
  assistant("Added the test."),
  user("now compact the list"),
  assistant("Working on the list."),
];

describe("isCompactionSummary", () => {
  it("recognizes the summary tag the screen and the prompt share", () => {
    assert.equal(
      isCompactionSummary({
        role: "system",
        content: "<compaction_summary>\nFixed login.\n</compaction_summary>",
      }),
      true,
    );
    assert.equal(isCompactionSummary(user("no")), false);
  });
});

describe("insertCompactionEvent", () => {
  it("marks the boundary and leaves the stored messages in place", () => {
    const next = insertCompactionEvent(thread, 4);
    assert.equal(isCompactionEvent(next[4]), true);
    assert.equal(next[4]?.content, COMPACTION_EVENT_TEXT);
    assert.equal(next[3]?.content, "Found it in src/login.ts.");
    assert.equal(next[5]?.content, "also add a test");
    assert.equal(next.length, thread.length + 1);
    assert.equal(insertCompactionEvent(next, 4), next);
  });

  it("keeps an earlier notice when compaction happens again", () => {
    const once = insertCompactionEvent(thread, 4);
    const again = insertCompactionEvent(once, 6);
    assert.equal(again.filter(isCompactionEvent).length, 2);
    assert.equal(isCompactionEvent(again[4]), true);
    assert.equal(isCompactionEvent(again[6]), true);
    assert.equal(again[5]?.content, "also add a test");
    assert.equal(again[7]?.content, "Added the test.");
    assert.equal(insertCompactionEvent(again, 6), again);
  });
});

describe("keepCompaction", () => {
  it("keeps a summary saved during the turn ahead of the one from the start", () => {
    const held = { summary: "Fixed login.", through: 4 };
    assert.deepEqual(
      keepCompaction(held, { summary: " Read the first files. ", through: 5.2 }),
      { summary: "Read the first files.", through: 5 },
    );
    assert.deepEqual(keepCompaction(held, null), held);
    assert.deepEqual(keepCompaction(held, { summary: " ", through: 8 }), held);
    assert.equal(keepCompaction(null, { summary: "Kept", through: 0 }), null);
  });
});
