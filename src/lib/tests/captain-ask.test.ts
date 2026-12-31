import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { channelItems, pendingAsk } from "../captain.ts";
import type { ChatMessage } from "../chat-types.ts";
import { closeDanglingToolCalls, mergeFinishedTranscript, mergeSavedTranscript, UNFINISHED_TOOL } from "../turn.ts";

const ask = (id: string, question: string) => ({
  id,
  name: "ask_user",
  arguments: JSON.stringify({ question, options: ["Local", "Project"] }),
});

const waiting: ChatMessage[] = [
  { role: "user", content: "Save it" },
  { role: "assistant", content: "", tool_calls: [ask("a1", "Where?")] },
  { role: "assistant", content: "Where?", author_kind: "captain", author_name: "Captain" },
];

describe("an open captain question", () => {
  it("survives the end of the turn and the send that answers it", () => {
    assert.equal(closeDanglingToolCalls(waiting), waiting);
    const sent: ChatMessage[] = [...waiting, { role: "user", content: "Local" }];
    assert.equal(closeDanglingToolCalls(sent), sent);
    assert.equal(pendingAsk(sent)?.id, "a1");
  });

  it("still closes other calls and malformed questions", () => {
    const rows: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "bad", name: "ask_user", arguments: "{}" },
          ask("a1", "Where?"),
          ask("a2", "When?"),
          { id: "r1", name: "read_file", arguments: "{}" },
        ],
      },
    ];
    const closed = closeDanglingToolCalls(rows).filter((row) => row.role === "tool");
    assert.deepEqual(closed.map((row) => row.tool_call_id), ["bad", "a2", "r1"]);
    assert.equal(pendingAsk(rows)?.id, "a1");
  });

  it("drops its buttons once an answer is on screen", () => {
    const items = channelItems([...waiting, { role: "user", content: "Local" }]);
    assert.deepEqual(items[1], { kind: "captain", text: "Where?", options: [] });
  });

  it("stays in the channel after it was answered", () => {
    for (const tail of [
      [{ role: "user", content: "Local" }, { role: "tool", tool_call_id: "a1", content: "Local" }],
      [{ role: "tool", tool_call_id: "a1", content: "Local" }, { role: "user", content: "Local" }],
      [{ role: "tool", tool_call_id: "a1", content: UNFINISHED_TOOL }, { role: "user", content: "Local" }],
    ] as ChatMessage[][]) {
      const items = channelItems([...waiting, ...tail, { role: "assistant", content: "Saved." }]);
      assert.deepEqual(items.map((item) => item.text), ["Save it", "Where?", "Local", "Saved."]);
    }
  });

  it("keeps the recorded answer when the saved rows are merged", () => {
    const sent: ChatMessage[] = [...waiting, { role: "user", content: "Local" }];
    const saved: ChatMessage[] = [
      { role: "tool", tool_call_id: "a1", content: "Local" },
      { role: "assistant", content: "Saved." },
    ];
    const stored: ChatMessage[] = [...waiting, { role: "user", content: "Local", author_kind: "user" }, ...saved];
    const merged = mergeFinishedTranscript(mergeSavedTranscript(sent, saved, sent.length), stored);
    assert.equal(pendingAsk(merged), null);
    assert.deepEqual(channelItems(merged).map((item) => item.text), ["Save it", "Where?", "Local", "Saved."]);
  });
});
