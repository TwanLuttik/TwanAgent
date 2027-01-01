import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainShowsStream, captainTurnTranscript, withStoppedReply } from "../captain-turn.ts";
import type { ChatMessage } from "../chat-types.ts";
import { stampTurnDuration } from "../turn-prompt.ts";

const user = (content: string, finishedAt = "2027-01-01T10:00:00.000Z"): ChatMessage => ({ role: "user", content, finishedAt });
const post = (content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_name: "Scout", author_id: "m1" });
const call: ChatMessage = { role: "assistant", content: "", model: "m", tool_calls: [{ id: "c1", name: "assign", arguments: "{}" }] };
const result: ChatMessage = { role: "tool", tool_call_id: "c1", content: "Scout started." };
const reply: ChatMessage = { role: "assistant", content: "On it.", reasoning: "brief", model: "m", finishedAt: "2027-01-01T10:00:09Z" };
const history: ChatMessage[] = [user("hi", "2027-01-01T09:00:00.000Z"), { role: "assistant", content: "hello" }];
const prompt = user("look into it");
const turn = [call, result, post("Working.")];

/** Play one turn the way the app process reports it. */
function play(sent: ChatMessage[], base: number) {
  const live = captainTurnTranscript(sent);
  turn.forEach((row, i) => live.saved([row], base + i));
  live.reply("On it.");
  return { live, shown: live.saved([reply], base + turn.length) };
}

describe("local captain turn transcript", () => {
  it("shows the reply once when the store holds rows the window has not seen", () => {
    const sent = [...history, prompt];
    for (const unseen of [[], [post("Done.")], [post("Done."), post("Also done.")]]) {
      const stored = [...history, ...unseen, prompt];
      const { live, shown } = play(sent, stored.length);
      assert.deepEqual(shown, [...sent, ...turn, reply]);
      const whole = [...stored, ...turn, reply];
      assert.equal(live.finish(whole), whole);
    }
  });

  it("shows the reply once when the window holds an extra row", () => {
    const sent = [history[0]!, { role: "system", content: "Conversation compacted" } as ChatMessage, history[1]!, prompt];
    assert.deepEqual(play(sent, 3).shown, [...sent, ...turn, reply]);
  });

  it("keeps one reply whichever of the reply and its save comes first", () => {
    const live = captainTurnTranscript([prompt]);
    live.saved([reply, post("Done.")], 1);
    assert.deepEqual(live.reply("On it."), [prompt, reply, post("Done.")]);
  });

  it("does not take a member post for the reply", () => {
    const live = captainTurnTranscript([prompt]);
    const rows = live.saved([call, result, post("On it. Mostly.")], 1);
    assert.equal(captainShowsStream(rows, "On it."), false);
    assert.equal(live.reply("On it.").at(-1)?.author_kind, undefined);
    assert.equal(live.reply("On it.").length, 5);
  });

  it("follows a full save after compaction", () => {
    const live = captainTurnTranscript([prompt]);
    live.saved([call], 4);
    const folded = [...history, prompt, call];
    assert.deepEqual(live.saved(folded, 0), folded);
    assert.deepEqual(live.saved([result], folded.length), [...folded, result]);
  });

  it("does not repeat a prompt the first save carries", () => {
    const live = captainTurnTranscript([prompt]);
    assert.deepEqual(live.saved([{ ...prompt, author_kind: "user" }, result], 3).length, 2);
  });

  it("keeps the prompt on screen when the turn never stored it", () => {
    const sent = [user("again", "2027-01-01T09:00:00.000Z"), user("again")];
    assert.equal(captainTurnTranscript(sent).finish(sent.slice(0, 1)), sent);
    assert.equal(captainTurnTranscript(sent).finish([]), sent);
  });

  it("keeps stopped text once and stamps the reply, not a later post", () => {
    const partial = { text: "Half a", reasoning: "" };
    const stopped = withStoppedReply([prompt, call, result], partial);
    assert.equal(stopped.at(-1)?.content, "Half a");
    assert.equal(withStoppedReply(stopped, partial), stopped);
    const later = post("Done.");
    const stamped = stampTurnDuration([prompt, reply, later], 500, "2027-01-01T10:00:10.000Z");
    assert.equal(stamped[1]?.durationMs, 500);
    assert.equal(stamped[2], later);
  });
});
