import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DiffLine } from "../git-diff.ts";
import { buildDiffRows } from "../diff-view.ts";

function line(partial: Partial<DiffLine> & Pick<DiffLine, "kind" | "text">): DiffLine {
  return partial;
}

describe("buildDiffRows", () => {
  it("names a hunk after its function and keeps the new line range", () => {
    const rows = buildDiffRows([
      line({ kind: "hunk", text: "@@ -10,4 +12,6 @@ export function sessionClient" }),
    ]);
    assert.deepEqual(rows, [{ kind: "hunk", title: "export function sessionClient", range: "L12–17" }]);
  });

  it("highlights only the edited words inside a replacement", () => {
    const rows = buildDiffRows([
      line({ kind: "del", text: '    const host = "localhost"', oldNo: 4 }),
      line({ kind: "add", text: "    const host = req.ip", newNo: 4 }),
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.kind, "del");
    assert.equal(rows[1]?.kind, "add");
    if (rows[0]?.kind === "hunk" || rows[1]?.kind === "hunk") return;
    assert.deepEqual(
      rows[0].parts.filter((part) => part.changed).map((part) => part.text),
      ['"localhost"'],
    );
    assert.deepEqual(
      rows[1].parts.filter((part) => part.changed).map((part) => part.text),
      ["req.ip"],
    );
    assert.equal(rows[0].oldNo, 4);
    assert.equal(rows[1].newNo, 4);
  });

  it("leaves a fully rewritten line unmarked inside the row", () => {
    const rows = buildDiffRows([
      line({ kind: "del", text: "gone", oldNo: 1 }),
      line({ kind: "add", text: "brand new", newNo: 1 }),
    ]);
    if (rows[0]?.kind === "hunk" || rows[1]?.kind === "hunk") return;
    assert.deepEqual(rows[0]?.parts, [{ text: "gone", changed: false }]);
    assert.deepEqual(rows[1]?.parts, [{ text: "brand new", changed: false }]);
  });

  it("keeps surrounding context and a pure insertion", () => {
    const rows = buildDiffRows([
      line({ kind: "context", text: "before", oldNo: 1, newNo: 1 }),
      line({ kind: "add", text: "inserted", newNo: 2 }),
      line({ kind: "context", text: "after", oldNo: 2, newNo: 3 }),
    ]);
    assert.deepEqual(
      rows.map((row) => row.kind),
      ["context", "add", "context"],
    );
  });
});
