import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { channelItems, RETRY_HEAD } from "../captain.ts";
import { captainRetry, CONTINUE_TEXT } from "../captain-retry.ts";
import { buildFeed } from "../captain-timeline.ts";
import { TURN_FAILURE_PREFIX, type ChatMessage } from "../chat-types.ts";

const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const say = (content: string): ChatMessage => ({ role: "assistant", content });
const fail: ChatMessage = { role: "assistant", content: `${TURN_FAILURE_PREFIX}overloaded`, error: true };
const auto = (kind: string, name: string, body: string, head = "[Automatic.]"): ChatMessage => ({ role: "user", content: `${head}\n\n${body}`, author_kind: kind, author_name: name, author_id: "r1" });
const call = (name: string, result: string): ChatMessage[] => [
  { role: "assistant", content: "", tool_calls: [{ id: "c1", name, arguments: "{}" }] },
  { role: "tool", tool_call_id: "c1", content: result },
];
const earlier = [user("Deploy to production"), say("Deployed.")];

describe("captain retry", () => {
  it("replays a failed routine instead of an older message", () => {
    const routine = auto("routine", "Briefing", 'Routine "Briefing": Summarize.');
    const retry = captainRetry([...earlier, routine, fail]);
    assert.equal(retry?.auto, routine.content);
    assert.equal(retry?.text, 'Please run "Briefing" again.');
    assert.equal(retry?.title, 'Run routine "Briefing" again');
  });

  it("replays failed follow-ups and handoffs, even with no earlier message", () => {
    for (const row of [auto("wake", "Bo", "Bo has finished."), auto("handoff", "Ada", "Check CI")]) {
      const retry = captainRetry([row, { role: "assistant", content: "Done.", author_kind: "teammate" }, fail]);
      assert.equal(retry?.auto, row.content);
      assert.ok(retry?.text);
    }
  });

  it("resends the user's own message with its quote", () => {
    const asked = "> **Ada:** Done\n\nWhy?";
    assert.deepEqual(captainRetry([user(asked), ...call("read_file", "ok"), fail]), { auto: "", text: asked, title: "Send this message again" });
  });

  it("continues instead of repeating answers, attachments, and started work", () => {
    const [ask, answer] = call("ask_user", "Yes");
    assert.equal(captainRetry([...earlier, ask, say("Sure?"), user("Yes"), answer, fail])?.text, CONTINUE_TEXT);
    assert.equal(captainRetry([...earlier, { ...user(""), images: [{ id: "i" } as never] }, fail])?.text, CONTINUE_TEXT);
    assert.equal(captainRetry([user("Build it"), ...call("assign", "Bo started."), fail])?.text, CONTINUE_TEXT);
    assert.equal(captainRetry([user("Build it"), ...call("assign", "Error: no"), fail])?.text, "Build it");
    assert.equal(captainRetry([fail])?.text, CONTINUE_TEXT);
  });

  it("offers nothing once the chat moved on", () => {
    assert.equal(captainRetry(earlier), null);
    assert.equal(captainRetry([user("a"), fail, user("b")]), null);
    assert.equal(captainRetry([user("a"), fail, auto("routine", "B", "x"), say("NO_UPDATE")]), null);
  });

  it("shows a replayed turn as one short note", () => {
    const again = auto("handoff", "Ada", "Check CI", `${RETRY_HEAD} Handoff from Ada.]`);
    assert.deepEqual(channelItems([again]), [{ kind: "note", name: "Ada", text: "Retrying handoff from Ada" }]);
    const [item] = buildFeed([again]).items;
    assert.equal(item.kind === "note" && item.detail, "");
  });
});
