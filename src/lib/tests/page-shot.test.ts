import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatImage, ChatMessage } from "../chat-types.ts";
import { fitShot, foldedShots, parseShotResult, sameImages, sameShotInfo, shotAddress, shotInfoFor, SHOTS_SHOWN } from "../page-shot.ts";
import { finishedToolCounts, summaryChips } from "../tool-line.ts";
import { shareTranscriptTurns, splitLiveTranscript, transcriptItems } from "../transcript.ts";

const image = (id: string, width = 1280, height = 800): ChatImage => ({
  id,
  path: `/shots/${id}.png`,
  name: "localhost.png",
  mime: "image/png",
  width,
  height,
  resized: false,
});

const history = (): ChatMessage[] => [
  { role: "user", content: "look" },
  { role: "assistant", content: "", tool_calls: [{ id: "a", name: "browser_screenshot", arguments: '{"url":"http://localhost:3000/"}' }] },
  { role: "tool", tool_call_id: "a", content: "Captured http://localhost:3000/ (1280×800).", images: [image("one")] },
];

function tools(items: ReturnType<typeof transcriptItems>) {
  const row = items.find((item) => item.kind === "tools");
  assert.ok(row?.kind === "tools");
  return row;
}

describe("page shots", () => {
  it("reads the address and problems from a result", () => {
    assert.deepEqual(parseShotResult("Captured https://example.com/a (800×600)."), { url: "https://example.com/a", warning: "", notes: [] });
    const bad = parseShotResult(
      "Captured http://localhost:3000/ (800×600).\nRedirected to http://localhost:3000/login\nThe screenshot is blank: the page rendered nothing.\nPage errors:\n- TypeError: boom",
    );
    assert.equal(bad.url, "http://localhost:3000/login");
    assert.equal(bad.warning, "Blank page");
    assert.equal(bad.notes.length, 3);
    assert.equal(bad.notes[2], "TypeError: boom");
    assert.equal(parseShotResult("Captured https://x.dev (1×1).\nThe server answered HTTP 404.\nThe screenshot is blank: x").warning, "HTTP 404");
    assert.equal(parseShotResult("Captured https://x.dev (1×1).\nPage errors:\n- a\n- b").warning, "2 page errors");
    assert.equal(parseShotResult("something else", "https://x.dev").url, "https://x.dev");
    assert.equal(parseShotResult("something else", "javascript:alert(1)").url, "");
  });

  it("splits an address for the caption", () => {
    assert.deepEqual(shotAddress("https://www.example.com/"), { host: "example.com", rest: "" });
    assert.deepEqual(shotAddress("http://localhost:3000/a%20b?c=1#d"), { host: "localhost:3000", rest: "/a b?c=1#d" });
  });

  it("keeps the shape of a shot", () => {
    assert.deepEqual(fitShot(image("a"), "medium", false), { width: 440, height: 275 });
    const tall = fitShot(image("a", 390, 780), "medium", false);
    assert.deepEqual(tall, { width: 150, height: 300 });
    assert.deepEqual(fitShot(image("a", 100, 80), "large", false), { width: 100, height: 80 });
    assert.equal(fitShot(image("a", 390, 780), "medium", true).height, fitShot(image("b"), "medium", true).height);
    assert.deepEqual(fitShot(image("a", 0, 0), "medium", false), { width: 440, height: 275 });
    assert.equal(fitShot(image("a", 1000, 20000), "medium", false).width, 150);
  });

  it("folds a long run of shots", () => {
    assert.equal(foldedShots(SHOTS_SHOWN + 1, false), SHOTS_SHOWN + 1);
    assert.equal(foldedShots(20, false), SHOTS_SHOWN);
    assert.equal(foldedShots(20, true), 20);
  });

  it("keeps shots while the next tool runs", () => {
    const messages = history();
    const before = tools(splitLiveTranscript(messages, "", [], "", 50).tail);
    for (const thought of ["", "hmm"]) {
      const during = tools(splitLiveTranscript(messages, "", [{ label: "Run tests", change: null, callId: "b" }], thought, 50).tail);
      assert.equal(during.labels.length, 2);
      assert.equal(during.shots, before.shots);
      assert.equal(during.shotInfo, before.shotInfo);
    }
  });

  it("treats a reread copy as the same pictures", () => {
    const first = tools(transcriptItems(history()));
    const again = tools(transcriptItems(history()));
    assert.ok(sameImages(first.shots!, again.shots!));
    assert.ok(sameShotInfo(first.shotInfo, again.shotInfo));
    assert.ok(!sameImages(first.shots!, [image("two")]));
    const a = splitLiveTranscript(history(), "", [], "", 50);
    const shared = shareTranscriptTurns(a, splitLiveTranscript(history(), "", [], "", 50));
    assert.equal(tools(shared.tail), tools(a.tail));
  });

  it("counts screenshots apart from web searches", () => {
    const chips = summaryChips(finishedToolCounts(["Web example.com", "Web page", "Web search: rust"]));
    assert.deepEqual(chips.map((chip) => chip.label), ["Web search", "2 screenshots"]);
  });

  it("finds info for shots gathered elsewhere", () => {
    const info = shotInfoFor([image("one"), image("none")], history());
    assert.deepEqual(info.map((row) => row.url), ["http://localhost:3000/", ""]);
  });
});
