import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { ChatMessage } from "../chat-types.ts";
import { visibleTranscriptEnd } from "../chat-window.ts";
import { LIVE_CHANNEL, resetLiveStreamForTests, setLiveStream } from "../live-stream.ts";
import { thoughtHead, thoughtTail, thoughtTailStart } from "../thought-preview.ts";
import { shareTranscriptTurns, splitLiveTranscript, thoughtLayout } from "../transcript.ts";

const history = (): ChatMessage[] => [
  { role: "user", content: "first" },
  { role: "assistant", reasoning: "old idea", content: "done" },
  { role: "user", content: "second" },
  { role: "assistant", reasoning: "saved idea", content: "" },
];

describe("live thought layout", () => {
  beforeEach(() => resetLiveStreamForTests());

  it("holds the layout still while a thought grows", () => {
    setLiveStream({ streamReasoning: "a" });
    const layout = LIVE_CHANNEL.getLayout();
    setLiveStream({ streamReasoning: "a b" });
    assert.equal(LIVE_CHANNEL.getLayout(), layout);
    assert.equal(LIVE_CHANNEL.thought.get(), "a b");
    setLiveStream({ streamText: "reply" });
    assert.equal(LIVE_CHANNEL.getLayout().streamText, "reply");
  });

  it("lays out the same rows as the full thought", () => {
    const messages = history();
    for (const thought of ["", "saved idea", "new idea"]) {
      const kinds = (text: string) => splitLiveTranscript(messages, "", ["Read a.ts"], text, 48).tail.map((row) => row.kind);
      assert.deepEqual(kinds(thoughtLayout(messages, 48, thought)), kinds(thought));
    }
    assert.equal(thoughtLayout(messages, 48, "new"), thoughtLayout(messages, 48, "newer"));
  });

  it("keeps unchanged rows across a fresh copy of the history", () => {
    const prev = splitLiveTranscript(history(), "", [], "", 48);
    const next = shareTranscriptTurns(prev, splitLiveTranscript([...history(), { role: "assistant", content: "more" }], "", [], "", 48));
    assert.equal(next.settled[0], prev.settled[0]);
    assert.equal(next.tail[1], prev.tail[1]);
    assert.equal(next.tail.length, 3);
  });

  it("returns the same cut of a partly shown turn", () => {
    const settled = [{ user: "u", rest: [1, 2, 3] }];
    assert.equal(visibleTranscriptEnd(settled, [4], 3).settled[0], visibleTranscriptEnd(settled, [5], 3).settled[0]);
  });
});

describe("thought preview", () => {
  const long = "word ".repeat(2000);
  it("bounds the collapsed preview", () => {
    assert.ok(thoughtHead(long).length <= 1200);
    assert.equal(thoughtHead(" a\n b "), "a b");
  });
  it("moves the live window in steps and keeps the newest words", () => {
    assert.equal(thoughtTailStart("short", 0), 0);
    const text = `${long}newest`;
    const start = thoughtTailStart(text, 0);
    assert.ok(start > 0);
    assert.equal(thoughtTailStart(`${text} again`, start), start);
    assert.ok(thoughtTail(text, start).endsWith("newest"));
  });
});
