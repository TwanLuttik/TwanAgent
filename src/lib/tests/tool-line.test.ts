import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collapsedToolRows, finishedToolLine } from "../tool-line.ts";

describe("collapsedToolRows", () => {
  it("keeps only the latest tool call", () => {
    const rows = [{ label: "Read README.md" }, { label: "Searched \\.env in e-platform" }, { label: "Edited app.ts" }];
    assert.deepEqual(collapsedToolRows(rows), [{ label: "Edited app.ts" }]);
  });

  it("returns nothing when there are no calls", () => {
    assert.deepEqual(collapsedToolRows([]), []);
  });

  it("keeps subagent cards and the latest other call", () => {
    const rows = [
      { label: "Read README.md" },
      { label: "Subagent: Find the parser" },
      { label: "Searched \\.env in e-platform" },
    ];
    assert.deepEqual(collapsedToolRows(rows), [
      { label: "Subagent: Find the parser" },
      { label: "Searched \\.env in e-platform" },
    ]);
  });

  it("leaves a trailing subagent after the one tool line", () => {
    const rows = [{ label: "Read README.md" }, { label: "Edited app.ts" }, { label: "Subagent" }];
    assert.deepEqual(collapsedToolRows(rows), [{ label: "Edited app.ts" }, { label: "Subagent" }]);
  });
});

describe("finishedToolLine", () => {
  it("summarizes reads, code searches, and everything else", () => {
    const labels = [
      ...Array.from({ length: 7 }, (_, i) => `Read file${i}.ts`),
      ...Array.from({ length: 4 }, (_, i) => `Search pattern${i}`),
      "Edit app.ts",
      "Run tests",
    ];
    assert.equal(
      finishedToolLine(labels),
      "Read 7 files, searched code 4 times, and performed 2 other actions",
    );
  });

  it("uses singular words and joins two groups with and", () => {
    assert.equal(finishedToolLine(["Read a.ts"]), "Read 1 file");
    assert.equal(finishedToolLine(["Search foo"]), "Searched code 1 time");
    assert.equal(finishedToolLine(["Edit a.ts"]), "Performed 1 other action");
    assert.equal(
      finishedToolLine(["Read a.ts", "Read b.ts", "Edit a.ts"]),
      "Read 2 files and performed 1 other action",
    );
  });

  it("counts find with search and skips subagents", () => {
    assert.equal(finishedToolLine(["Find *.ts", "Search foo", "Subagent: look"]), "Searched code 2 times");
    assert.equal(finishedToolLine(["Subagent"]), "");
    assert.equal(finishedToolLine([]), "");
  });
});
