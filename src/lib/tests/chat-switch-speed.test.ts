import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guessedRowHeight, rowsForHeight } from "../chat-window.ts";
import type { ChatMessage } from "../core.ts";
import { createPathBatcher, createTextCache } from "../markdown-cache.ts";
import { parsedStamp } from "../relative-time.ts";
import { TRANSCRIPT_FRESH_MS, confirmTranscript, doubtTranscript, transcriptCheck } from "../transcript-open.ts";
import { refreshTranscript, transcriptEndsWith } from "../turn.ts";

const row = (role: ChatMessage["role"], content: string): ChatMessage => ({ role, content });
const chat = () => [row("user", "one"), row("assistant", "two"), row("user", "three"), row("assistant", "four")];

describe("progressive transcript mount", () => {
  const reply = { kind: "assistant", content: "x".repeat(1000) };
  const user = { kind: "user", content: "hi" };

  it("guesses taller rows for longer replies", () => {
    assert.ok(guessedRowHeight(reply) > guessedRowHeight({ kind: "assistant", content: "short" }));
  });

  it("mounts only the end of a long turn", () => {
    const tail = [user, ...Array.from({ length: 20 }, () => reply)];
    const rows = rowsForHeight([], tail, 0, 500, 48);
    assert.ok(rows > 1 && rows < tail.length);
    assert.ok(rowsForHeight([], tail, rows, 500, 48) > rows);
  });

  it("mounts finished turns whole", () => {
    const turn = { user, rest: [reply, reply] };
    assert.equal(rowsForHeight([turn, turn, turn], [user], 0, 100, 48), 4);
  });

  it("returns the cap when everything fits", () => {
    assert.equal(rowsForHeight([{ user, rest: [reply] }], [user, reply], 0, 10_000, 48), 48);
  });
});

describe("cached transcripts", () => {
  it("trusts a confirmed list for a while, then checks its end", () => {
    const list = chat();
    assert.equal(transcriptCheck("a", list, 0), "full");
    confirmTranscript("a", list, 1000);
    assert.equal(transcriptCheck("a", list, 2000), "none");
    assert.equal(transcriptCheck("a", list, 1000 + TRANSCRIPT_FRESH_MS), "tail");
    assert.equal(transcriptCheck("a", chat(), 2000), "full");
    assert.equal(transcriptCheck("b", list, 2000), "full");
    doubtTranscript("a");
    assert.equal(transcriptCheck("a", list, 2000), "full");
  });

  it("keeps the same list when a reread changes nothing", () => {
    const list = chat();
    assert.equal(refreshTranscript(list, chat()), list);
    const grown = refreshTranscript(list, [...chat(), row("user", "five")]);
    assert.equal(grown.length, 5);
    assert.equal(grown[0], list[0]);
  });

  it("compares the end of a list", () => {
    assert.ok(transcriptEndsWith(chat(), chat().slice(-2)));
    assert.ok(!transcriptEndsWith(chat(), [row("assistant", "four"), row("user", "five")]));
    assert.ok(!transcriptEndsWith(chat(), []));
  });
});

describe("markdown caches", () => {
  it("reuses parsed text and drops the oldest past its budget", () => {
    const cache = createTextCache<object>(40);
    const first = cache.get("aaaaaaaaaa", () => ({}));
    assert.equal(cache.get("aaaaaaaaaa", () => ({})), first);
    for (const key of ["b", "c", "d", "e"]) cache.get(key.repeat(10), () => ({}));
    assert.notEqual(cache.get("aaaaaaaaaa", () => ({})), first);
  });

  it("asks once for paths looked up in the same tick", async () => {
    const asked: string[][] = [];
    const look = createPathBatcher(async (_ws, paths) => {
      asked.push(paths);
      return paths.filter((path) => path !== "gone");
    });
    const [a, b] = await Promise.all([look("/w", ["a", "gone"]), look("/w", ["a", "b"])]);
    assert.deepEqual(asked, [["a", "gone", "b"]]);
    assert.deepEqual([...a], ["a"]);
    assert.deepEqual([...b], ["a", "b"]);
  });

  it("parses timestamps like Date.parse", () => {
    const iso = "2026-01-02T03:04:05Z";
    assert.equal(parsedStamp(iso), Date.parse(iso));
    assert.equal(parsedStamp(iso), Date.parse(iso));
    assert.ok(Number.isNaN(parsedStamp(undefined)));
  });
});
