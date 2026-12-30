import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buffersAfterRefresh, buffersWithRead, minimalChange, type EditorBuffers } from "../editor-buffer.ts";

const clean = (path: string, text: string) => ({ path, original: text, draft: text, error: null });

describe("editor buffers", () => {
  it("keeps the open file and unsaved edits through a refresh", () => {
    const before: EditorBuffers = {
      a: clean("a", "one"),
      b: clean("b", "two"),
      c: { ...clean("c", "three"), draft: "edited" },
    };
    const after = buffersAfterRefresh(before, "a");
    assert.deepEqual(Object.keys(after), ["a", "c"]);
    assert.equal(after.a, before.a);
    assert.equal(buffersAfterRefresh(after, "a"), after);
  });

  it("leaves state alone when the file on disk did not change", () => {
    const before: EditorBuffers = { a: clean("a", "one") };
    assert.equal(buffersWithRead(before, "a", { text: "one" }), before);
    assert.deepEqual(buffersWithRead(before, "a", { text: "two" }).a, clean("a", "two"));
  });

  it("never replaces an unsaved edit and recovers from an error", () => {
    const edited: EditorBuffers = { a: { ...clean("a", "one"), draft: "mine" } };
    assert.equal(buffersWithRead(edited, "a", { text: "two" }), edited);
    assert.equal(buffersWithRead(edited, "a", { error: "gone" }), edited);
    const failed = buffersWithRead({}, "a", { error: "gone" });
    assert.equal(buffersWithRead(failed, "a", { error: "gone" }), failed);
    assert.deepEqual(buffersWithRead(failed, "a", { text: "" }).a, clean("a", ""));
  });

  it("replaces only the part that changed", () => {
    assert.deepEqual(minimalChange("a\nold\nz", "a\nnew\nz"), { from: 2, to: 5, insert: "new" });
    for (const [before, after] of [["aa", "aaa"], ["aaa", "a"], ["", "x"], ["x", ""], ["😀", "😁"], ["\u{1F600}", "\u{1F200}"]]) {
      const { from, to, insert } = minimalChange(before, after);
      assert.equal(before.slice(0, from) + insert + before.slice(to), after);
      assert.doesNotThrow(() => encodeURIComponent(insert));
    }
  });
});
