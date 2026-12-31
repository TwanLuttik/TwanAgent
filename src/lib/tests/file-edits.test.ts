import assert from "node:assert/strict";
import { it } from "node:test";
import { planTextFromMessages } from "../plan.ts";
import { toolFileChange, toolSummary } from "../tool-text.ts";

const call = (name: string, args: unknown) => ({ id: "1", name, arguments: JSON.stringify(args) });

it("counts every edit in a multi-edit call", () => {
  const edits = [
    { old_string: "a", new_string: "b\nc" },
    { old_string: "d", new_string: "" },
  ];
  for (const value of [edits, JSON.stringify(edits)]) {
    const change = toolFileChange(call("edit_file", { path: "x.ts", edits: value }));
    assert.equal(change?.additions, 2);
    assert.equal(change?.deletions, 2);
  }
});

it("applies multi-edits and replace_all to the plan", () => {
  const text = planTextFromMessages([
    {
      role: "assistant",
      tool_calls: [
        call("write_file", { path: "plan.md", contents: "a a b" }),
        call("edit_file", {
          path: "plan.md",
          edits: [
            { old_string: "a", new_string: "A", replace_all: true },
            { old_string: "b", new_string: "$&" },
          ],
        }),
      ],
    },
  ]);
  assert.equal(text, "A A $&");
});

it("names a skill companion file", () => {
  assert.equal(toolSummary("load_skill", { name: "pdf", file: "refs/forms.md" }), "Skill pdf: forms.md");
});
