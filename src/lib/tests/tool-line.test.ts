import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collapsedToolRows,
  finishedChipLabel,
  finishedCountLine,
  finishedToolCounts,
  finishedToolLine,
  fitSummaryChips,
  fitSummaryVisible,
  summaryChips,
  toolMatchesChip,
} from "../tool-line.ts";

describe("collapsedToolRows", () => {
  it("keeps the latest three tool calls", () => {
    const rows = [
      { label: "Read README.md" },
      { label: "Searched \\.env in e-platform" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
    ];
    assert.deepEqual(collapsedToolRows(rows), [
      { label: "Searched \\.env in e-platform" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
    ]);
  });

  it("keeps a short trail whole", () => {
    const rows = [{ label: "Read README.md" }, { label: "Edited app.ts" }];
    assert.deepEqual(collapsedToolRows(rows), rows);
  });

  it("returns nothing when there are no calls", () => {
    assert.deepEqual(collapsedToolRows([]), []);
  });

  it("keeps subagent cards and the latest three other calls", () => {
    const rows = [
      { label: "Read README.md" },
      { label: "Subagent: Find the parser" },
      { label: "Searched src" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
    ];
    assert.deepEqual(collapsedToolRows(rows), [
      { label: "Subagent: Find the parser" },
      { label: "Searched src" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
    ]);
  });

  it("leaves a trailing subagent after the latest calls", () => {
    const rows = [
      { label: "Read README.md" },
      { label: "Searched src" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
      { label: "Subagent" },
    ];
    assert.deepEqual(collapsedToolRows(rows), [
      { label: "Searched src" },
      { label: "Edited app.ts" },
      { label: "Ran tests" },
      { label: "Subagent" },
    ]);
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
      "Read 7 files, edited 1 file, searched code 4 times, and ran 1 command",
    );
  });

  it("uses singular words and joins two groups with and", () => {
    assert.equal(finishedToolLine(["Read a.ts"]), "Read 1 file");
    assert.equal(finishedToolLine(["Search foo"]), "Searched code 1 time");
    assert.equal(finishedToolLine(["Edit a.ts"]), "Edited 1 file");
    assert.equal(finishedToolLine(["Write a.ts"]), "Created 1 file");
    assert.equal(finishedToolLine(["Run tests"]), "Ran 1 command");
    assert.equal(
      finishedToolLine(["Read a.ts", "Read b.ts", "Edit a.ts"]),
      "Read 2 files and edited 1 file",
    );
  });

  it("calls out edits, new files, and commands before other actions", () => {
    assert.equal(
      finishedToolLine(["Read a.ts", "Edit a.ts", "Write b.ts", "Search foo", "Run tests", "List ."]),
      "Read 1 file, edited 1 file, created 1 file, searched code 1 time, ran 1 command, and performed 1 other action",
    );
    assert.equal(finishedToolLine(["Editing app.ts", "Editing app.ts"]), "Edited 2 files");
    assert.equal(finishedToolLine(["Create chat notes"]), "Performed 1 other action");
  });

  it("counts find with search and skips subagents", () => {
    assert.equal(finishedToolLine(["Find *.ts", "Search foo", "Subagent: look"]), "Searched code 2 times");
    assert.equal(finishedToolLine(["Subagent"]), "");
    assert.equal(finishedToolLine([]), "");
  });
});

describe("finishedCountLine", () => {
  it("uses the same words as the summary line", () => {
    assert.equal(finishedCountLine({ type: "Read", title: "Read", count: 2 }), "Read 2 files");
    assert.equal(finishedCountLine({ type: "Edit", title: "Edit", count: 21 }), "Edited 21 files");
    assert.equal(finishedCountLine({ type: "Write", title: "New file", count: 1 }), "Created 1 file");
    assert.equal(finishedCountLine({ type: "Search", title: "Search", count: 1 }), "Searched code 1 time");
    assert.equal(finishedCountLine({ type: "Find", title: "Find", count: 3 }), "Found 3 patterns");
    assert.equal(finishedCountLine({ type: "$", title: "Run", count: 1 }), "Ran 1 command");
    assert.equal(finishedCountLine({ type: "Web", title: "Web search", count: 1 }), "Web search");
    assert.equal(finishedCountLine({ type: "List", title: "List", count: 2 }), "List 2");
  });
});

describe("summary chips", () => {
  it("names each kind in a few words", () => {
    assert.equal(finishedChipLabel({ type: "Read", title: "Read", count: 10 }), "Read 10 files");
    assert.equal(finishedChipLabel({ type: "Read", title: "Read", count: 1 }), "Read 1 file");
    assert.equal(finishedChipLabel({ type: "Edit", title: "Edit", count: 2 }), "Edited 2 files");
    assert.equal(finishedChipLabel({ type: "Write", title: "New file", count: 1 }), "Created 1 file");
    assert.equal(finishedChipLabel({ type: "Search", title: "Search", count: 8 }), "8 searches");
    assert.equal(finishedChipLabel({ type: "$", title: "Run", count: 21 }), "21 commands");
    assert.equal(finishedChipLabel({ type: "$", title: "Run", count: 1 }), "1 command");
    assert.equal(finishedChipLabel({ type: "Web", title: "Web search", count: 1 }), "Web search");
    assert.equal(finishedChipLabel({ type: "List", title: "List", count: 1 }), "List");
    assert.equal(finishedChipLabel({ type: "List", title: "List", count: 2 }), "List 2");
  });

  it("leads with what changed and folds find into search", () => {
    const chips = summaryChips(
      finishedToolCounts([
        "Read a.ts",
        "Read b.ts",
        "Search foo",
        "Find *.ts",
        "Write c.ts",
        "Run tests",
        "List .",
      ]),
    ).map(({ key, label, count }) => ({ key, label, count }));
    assert.deepEqual(chips, [
      { key: "Write", label: "Created 1 file", count: 1 },
      { key: "Read", label: "Read 2 files", count: 2 },
      { key: "$", label: "1 command", count: 1 },
      { key: "Search", label: "2 searches", count: 2 },
      { key: "List", label: "List", count: 1 },
    ]);
  });

  it("keeps whole chips and reserves room for the rest", () => {
    assert.equal(fitSummaryChips([40, 40, 40], 28, 8, 136), 3);
    assert.equal(fitSummaryChips([40, 40, 40], 28, 8, 124), 2);
    assert.equal(fitSummaryChips([40, 40, 40], 28, 8, 100), 1);
    assert.equal(fitSummaryChips([80], 28, 8, 10), 1);
    assert.equal(fitSummaryChips([], 28, 8, 100), 0);
  });

  it("sizes the more chip for the clauses it actually hides", () => {
    const more = (firstHidden: number) => (3 - firstHidden === 1 ? 20 : 70);
    assert.equal(fitSummaryVisible([40, 40, 40], 0, 120, more), 3);
    assert.equal(fitSummaryVisible([40, 40, 40], 0, 100, more), 2);
    assert.equal(fitSummaryVisible([40, 40, 40], 0, 90, more), 1);
    assert.equal(fitSummaryVisible([], 0, 40, more), 0);
  });
});

describe("finishedToolCounts", () => {
  it("counts each kind, merging edits and naming creates and commands", () => {
    assert.deepEqual(
      finishedToolCounts([
        "Read a.ts",
        "Read b.ts",
        "Edit a.ts",
        "Editing b.ts",
        "Write c.ts",
        "Search foo",
        "Find *.ts",
        "Run tests",
        "List .",
        "Web search: rust",
        "Subagent: look",
        "Skill brainstorming",
      ]).map(({ type, title, count }) => ({ type, title, count })),
      [
        { type: "Read", title: "Read", count: 2 },
        { type: "Edit", title: "Edit", count: 2 },
        { type: "Write", title: "New file", count: 1 },
        { type: "Search", title: "Search", count: 1 },
        { type: "Find", title: "Find", count: 1 },
        { type: "$", title: "Run", count: 1 },
        { type: "List", title: "List", count: 1 },
        { type: "Web", title: "Web search", count: 1 },
        { type: "Skill", title: "Skill", count: 1 },
      ],
    );
  });

  it("uses the tool icon and skips empty batches", () => {
    const counts = finishedToolCounts(["Write notes.md", "Run bun test"]);
    assert.equal(counts[0]?.icon, "square.and.arrow.down");
    assert.equal(counts[1]?.icon, "terminal");
    assert.deepEqual(finishedToolCounts(["Subagent", ""]), []);
  });

  it("keeps a short detail for the hovered count", () => {
    const counts = finishedToolCounts([
      "Read src/App.tsx",
      "Read src/main.tsx",
      "Read src/extra.ts",
      "Edit app.ts",
      "Run bun test",
      "Web search: rust fmt",
      "List .",
    ]);
    const detail = (type: string) => counts.find((row) => row.type === type)?.detail;
    assert.equal(detail("Read"), "src/App.tsx, src/main.tsx +1");
    assert.equal(detail("Edit"), "app.ts");
    assert.equal(detail("$"), "bun test");
    assert.equal(detail("Web"), "rust fmt");
    assert.equal(detail("List"), "");
  });
});

describe("toolMatchesChip", () => {
  it("lights the rows a summary chip counts", () => {
    assert.equal(toolMatchesChip("Read package.json", ["Read"]), true);
    assert.equal(toolMatchesChip("Run bun test", ["$"]), true);
    assert.equal(toolMatchesChip("Search socket", ["Search"]), true);
    assert.equal(toolMatchesChip("Find 1 pattern", ["Search"]), true);
    assert.equal(toolMatchesChip("Find 1 pattern", ["Find"]), true);
    assert.equal(toolMatchesChip("Web search: rust", ["Web"]), true);
    assert.equal(toolMatchesChip("Web localhost:3000", ["Screenshot"]), true);
    assert.equal(toolMatchesChip("Editing page.tsx", ["Edit"]), true);
    assert.equal(toolMatchesChip("Skill using-superpowers", ["List", "Skill"]), true);
    assert.equal(toolMatchesChip("Read package.json", ["$"]), false);
    assert.equal(toolMatchesChip("Subagent: look", ["Read"]), false);
    assert.equal(toolMatchesChip("", ["Read"]), false);
  });
});
