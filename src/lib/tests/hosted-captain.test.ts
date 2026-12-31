import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { channelItems, pendingAsk } from "../captain.ts";
import type { ChatMessage } from "../chat-types.ts";
import { finishedCaptainTranscript, hostedCaptainTranscript, isCaptainChannel, isHostedCaptain } from "../hosted-captain.ts";

const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const typed = (content: string): ChatMessage => ({ role: "user", content });
const reply = (content: string): ChatMessage => ({ role: "assistant", content });
const report = (content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_name: "Scout", author_id: "m1" });
const asked: ChatMessage[] = [
  user("save it"),
  { role: "assistant", content: "", tool_calls: [{ id: "q1", name: "ask_user", arguments: JSON.stringify({ question: "Where?", options: ["A", "B"] }) }] },
  { role: "assistant", content: "Where?", author_kind: "captain" },
];

describe("hosted captain transcript", () => {
  it("recognizes a channel by its rows, kind, or profile", () => {
    assert.equal(isCaptainChannel(asked), true);
    assert.equal(isCaptainChannel([typed("hi"), reply("hello")]), false);
    assert.equal(isCaptainChannel([{ role: "user", content: "look", author_kind: "captain" }]), false);
    assert.equal(isHostedCaptain("captain", false), true);
    assert.equal(isHostedCaptain("chat", true), true);
    assert.equal(isHostedCaptain(undefined, false, [], [report("done")]), true);
    assert.equal(isHostedCaptain("chat", false, [typed("hi")]), false);
  });

  it("takes the server copy whole", () => {
    const taken = hostedCaptainTranscript([typed("save it")], asked);
    assert.equal(taken, asked);
    assert.equal(pendingAsk(taken)?.id, "q1");
    const last = channelItems(taken).at(-1);
    assert.deepEqual(last?.kind === "captain" ? last.options : [], ["A", "B"]);
  });

  it("replaces a longer copy that has no authors or calls", () => {
    const old = [typed("save it"), reply("one"), reply("two"), reply("three")];
    assert.equal(hostedCaptainTranscript(old, asked), asked);
  });

  it("ignores a copy from before the message on screen", () => {
    const shown = [...asked, typed("A")];
    assert.equal(hostedCaptainTranscript(shown, asked), shown);
    assert.equal(hostedCaptainTranscript(shown, [...asked, { role: "user", content: "go", author_kind: "wake" }]), shown);
    assert.equal(hostedCaptainTranscript(shown, []), shown);
  });

  it("ignores a replayed copy without later reports", () => {
    const shown = [...asked, report("Found it")];
    assert.equal(hostedCaptainTranscript(shown, asked), shown);
  });

  it("does not count a painted notice", () => {
    const shown: ChatMessage[] = [{ role: "system", content: "notice" }, ...asked];
    assert.equal(hostedCaptainTranscript(shown, asked), asked);
  });

  it("recovers after a message the server never got", () => {
    const shown = [user("one"), reply("ok"), typed("lost"), typed("two")];
    const done = [user("one"), reply("ok"), user("two"), reply("fine")];
    assert.equal(finishedCaptainTranscript(shown, done, "two"), done);
    assert.equal(finishedCaptainTranscript(shown, [user("one"), reply("ok")], "two"), shown);
    const again = [user("go"), reply("ok"), typed("go")];
    assert.equal(finishedCaptainTranscript(again, [user("go"), reply("ok")], "go"), again);
  });
});
