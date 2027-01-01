import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findHeldTop, heldRows, holdTop, type HeldTop } from "../chat-hold.ts";
import { TRANSCRIPT_PAGE_MESSAGES, visibleTranscriptEnd } from "../chat-window.ts";
import type { ChatMessage } from "../core.ts";
import { rowBudgetKeeping, splitLiveTranscript, transcriptTurnStarts, type TranscriptItem } from "../transcript.ts";

const step = (i: number): ChatMessage[] => [
  { role: "assistant", content: `step ${i}`, reasoning: `think ${i}`, tool_calls: [{ id: `c${i}`, name: "read_file", arguments: `{"path":"f${i}.ts"}` }] },
  { role: "tool", tool_call_id: `c${i}`, content: "ok" },
];

function history(turns: number, steps: number): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let t = 0; t < turns; t++) {
    out.push({ role: "user", content: `prompt ${t}` });
    for (let i = 0; i < steps; i++) out.push(...step(t * 100 + i));
  }
  return out;
}

/** The same steps ChatTranscript takes on each render. */
function frame(messages: ChatMessage[], held: HeldTop | null, stream = "", rows = TRANSCRIPT_PAGE_MESSAGES) {
  const at = held ? findHeldTop(messages, held) : -1;
  const budget = rowBudgetKeeping(messages, rows, at);
  const split = splitLiveTranscript(messages, stream, [], "", budget);
  const starts = transcriptTurnStarts(messages, budget);
  const sizes = [...split.settled.map((turn) => (turn.user ? 1 : 0) + turn.rest.length), split.tail.length];
  assert.equal(starts.length, sizes.length);
  let mounted = held && at >= 0 ? heldRows(held, at, starts, sizes) : -1;
  let top = held;
  if (mounted < 0) {
    mounted = rows;
    top = holdTop(messages, starts, sizes, mounted);
  }
  const view = visibleTranscriptEnd(split.settled, split.tail, mounted);
  const first: TranscriptItem | undefined = view.settled[0]?.rest[0] ?? view.tail[0];
  return { top, mounted, view, first: first && "content" in first ? first.content : first?.kind };
}

describe("held transcript window", () => {
  it("finds where each parsed turn begins", () => {
    const messages = history(10, 5);
    const starts = transcriptTurnStarts(messages, 48);
    assert.ok(starts[0]! > 0);
    assert.equal(messages[starts[starts.length - 1]!]!.content, "prompt 9");
    for (const at of starts) assert.equal(messages[at]!.role, "user");
    assert.deepEqual(transcriptTurnStarts([...step(1), { role: "user", content: "a" }], 48), [0, 2]);
  });

  for (const [name, turns, steps] of [["one long turn", 1, 30], ["several turns", 8, 4], ["a short chat", 2, 3]] as const) {
    it(`keeps the first row in place while ${name} grows`, () => {
      let messages = history(turns, steps);
      const opened = frame(messages, null);
      for (let i = 0; i < 30; i++) {
        assert.equal(frame(messages, opened.top, `live ${i}`).first, opened.first);
        messages = [...messages.map((m) => ({ ...m })), ...step(5000 + i)];
        assert.equal(frame(messages, opened.top).first, opened.first);
      }
      messages = [...messages, { role: "user", content: "next" }, ...step(9000)];
      const later = frame(messages, opened.top);
      assert.equal(later.first, opened.first);
      assert.equal(later.view.tail[0]!.kind, "user");
    });
  }

  it("does not creep upward when a live row comes and goes", () => {
    const messages = history(1, 12);
    const opened = frame(messages, null, "", 10);
    for (let i = 0; i < 5; i++) {
      assert.equal(frame(messages, opened.top, "live", 10).mounted, 11);
      assert.equal(frame(messages, opened.top, "", 10).mounted, 10);
    }
  });

  it("follows a shifted prompt and lets go of other history", () => {
    const messages = history(3, 2);
    const held = holdTop(messages, [0, 5, 10], [7, 7, 7], 10)!;
    assert.equal(held.at, 5);
    assert.equal(heldRows(held, 5, [0, 5, 10], [7, 7, 7]), 10);
    assert.equal(findHeldTop([{ role: "system", content: "x" }, ...messages], held), 6);
    assert.equal(findHeldTop([{ role: "user", content: "other" }], held), -1);
  });
});
