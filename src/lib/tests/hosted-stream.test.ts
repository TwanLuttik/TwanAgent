import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatMessage } from "../chat-types.ts";
import { liveAfterEvent, liveFromSnapshot, noteSettled, promptArrived, readPredatesSettle, recoveredDraft, serverTranscript, sharedReads, withoutLostPrompt, withLateReports, settledTranscript, type HostedStreamFrame } from "../hosted-stream.ts";

const user = (content: string): ChatMessage => ({ role: "user", content });
const reply = (content: string): ChatMessage => ({ role: "assistant", content });
const call = { id: "t1", name: "run_command", arguments: JSON.stringify({ command: "ls" }) };
const frame = (extra: Partial<HostedStreamFrame>): HostedStreamFrame => ({ stream_id: "s", conversation_id: "c", kind: "snapshot", ...extra });

describe("hosted stream", () => {
  it("paints a snapshot and continues from it", () => {
    let live = liveFromSnapshot([], frame({ messages: [user("hi")], text: "Let", tools: [call], status: "Running ls" }));
    assert.equal(live.streamText, "Let");
    assert.equal(live.liveTools[0]?.callId, "t1");
    live = liveAfterEvent(live, { kind: "tool", tool: call });
    assert.equal(live.liveTools.length, 1);
    live = liveAfterEvent(live, { kind: "delta", text: " me" });
    assert.equal(live.streamText, "Let me");
    const saved: ChatMessage[] = [user("hi"), { role: "assistant", content: "Let me", tool_calls: [call] }, { role: "tool", tool_call_id: "t1", content: "ok" }];
    live = liveAfterEvent(live, { kind: "saved", saved: { messages: saved }, open: { text: "", reasoning: "", tools: [] } });
    assert.equal(live.messages.length, 3);
    assert.equal(live.streamText, "");
    assert.equal(live.liveTools.length, 0);
  });

  it("a second snapshot after a reconnect replaces the first", () => {
    const first = liveFromSnapshot([], frame({ messages: [user("hi")], text: "abc", tools: [call] }));
    const again = liveFromSnapshot(first.messages, frame({ messages: [user("hi")], text: "abcd", tools: [call] }));
    assert.equal(again.streamText, "abcd");
    assert.equal(again.liveTools.length, 1);
    assert.equal(again.messages, first.messages);
  });

  it("takes the server copy even when it is shorter", () => {
    const shown = [user("a"), { ...reply("b"), finishedAt: "2026-01-01T00:00:00Z" }, user("c")];
    const next = serverTranscript(shown, [user("a"), reply("b")]);
    assert.equal(next.length, 2);
    assert.equal(next[1], shown[1]);
    assert.equal(serverTranscript(next, [user("a"), reply("edited")])[1]?.content, "edited");
  });

  it("settles without losing an unsent prompt or doubling a reply", () => {
    const sent = user("new");
    const live = { messages: [user("a"), sent], streamText: "", streamReasoning: "", liveTools: [], activity: null };
    assert.equal(settledTranscript({ live, stored: [user("a")], sent, began: false, stopped: false, failed: true }), live.messages);
    const done = settledTranscript({ live: { ...live, streamText: "ok" }, stored: [user("a"), sent, reply("ok then")], sent, began: true, stopped: true });
    assert.equal(done.length, 3);
  });

  it("shows late member reports once", () => {
    const report = (content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_name: "Bo" });
    const stream = [user("go"), reply("working")];
    const stored = [user("go"), report("done"), reply("working")];
    assert.deepEqual(withLateReports(stream, stored), [...stream, report("done")]);
    const taken = [...stream, { ...report("done"), author_id: "" }];
    assert.equal(withLateReports(taken, stored), taken);
    assert.equal(withLateReports(stream, [user("go"), reply("other")]), stream);
  });

  it("judges a shared read by when it started", async () => {
    const reads = sharedReads<object>();
    let finish: (row: object) => void = () => {};
    const first = reads("k", "shared", () => new Promise((r) => (finish = r)));
    const joined = reads("k", "shared", async () => ({}));
    assert.equal(joined, first);
    noteSettled("shared", Date.now());
    const later = Date.now() + 1000;
    finish({});
    assert.equal(readPredatesSettle("shared", later), false);
    assert.equal(readPredatesSettle("shared", later, await joined), true);

    const stale = reads("k2", "shared2", () => new Promise(() => {}));
    noteSettled("shared2");
    assert.notEqual(reads("k2", "shared2", async () => ({})), stale);
  });

  it("tells a lost prompt from one that ran while away", () => {
    const before = [user("again"), reply("ok")];
    assert.equal(promptArrived(before, before, "again"), false);
    assert.equal(promptArrived(before, [...before, user("again"), reply("done")], "again"), true);
    assert.equal(promptArrived([], [], "hi"), false);
    assert.equal(promptArrived([user("hi")], [user("hi"), reply("yo")], "hi"), true);
    const auto = { role: "user", content: "hi", author_kind: "system" } as ChatMessage;
    assert.equal(promptArrived(before, [...before, auto], "hi"), false);
    assert.deepEqual(withoutLostPrompt(before, null), before);
    assert.equal(recoveredDraft(["lost"], "typed since"), "lost\n\ntyped since");
    const sent = user("new");
    const live = { messages: [user("a"), sent], streamText: "", streamReasoning: "", liveTools: [], activity: null };
    assert.equal(settledTranscript({ live, stored: [user("a")], sent, began: false, stopped: false, taken: true }).length, 1);
  });
});
