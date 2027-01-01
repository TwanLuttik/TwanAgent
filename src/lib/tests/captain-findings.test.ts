import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findingsRequest, type Finding } from "../captain-cards.ts";
import { pickedFindings } from "../captain-findings.ts";
import { buildFeed, type MemberRun } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";

let n = 0;
const user = (content: string): ChatMessage => ({ role: "user", content });
const wake = (): ChatMessage => ({ role: "user", content: "[Automatic follow-up]\n\nSam has finished.", author_kind: "wake" });
const post = (id: string, name: string, content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name });
function tool(name: string, args: unknown, result: string): ChatMessage[] {
  const id = `c${++n}`;
  return [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: JSON.stringify(args) }] }, { role: "tool", tool_call_id: id, content: result }];
}
const assign = (id: string, name: string, role: string) => tool("assign", { role, task: "Go", name }, `${name} started.\nMember id: ${id}`);
const runs = (rows: ChatMessage[]): MemberRun[] => buildFeed(rows).items.flatMap((item) => (item.kind === "team" ? item.runs : []));

const finding = (title: string, path = ""): Finding => ({ title, detail: "", severity: "high", path });
const card = { title: "Risks", action: "Fix", findings: [finding("Leak", "a.rs:3"), finding("Race"), finding("Typo")] };

describe("captain findings", () => {
  const scouted = [user("go"), ...assign("s", "Sam", "scout"), post("s", "Sam", "Working."), post("s", "Sam", "Found risks."), wake()];

  it("tells open findings from ones the captain took on itself", () => {
    assert.equal(runs(scouted)[0].after?.state, "open");
    assert.equal(runs([...scouted, ...assign("r", "Rev", "reviewer")])[0].after?.state, "open");
    assert.equal(runs([...scouted, ...tool("assign", { role: "builder", task: "Fix" }, "Error: not started.")])[0].after?.state, "open");
    assert.equal(runs([...scouted, ...assign("b", "Bo", "builder"), user("thanks")])[0].after?.state, "taken");
    assert.equal(runs([...scouted, user("do it"), ...assign("b", "Bo", "builder")])[0].after?.state, "answered");
  });

  it("counts a builder the captain continued", () => {
    const rows = [user("go"), ...assign("b", "Bo", "builder"), post("b", "Bo", "Built."), wake(), ...assign("r", "Rev", "reviewer"), post("r", "Rev", "Leak."), wake(),
      ...tool("message_member", { name: "Bo", message: "Fix" }, "Bo started.\nMember id: b")];
    assert.equal(runs(rows)[1].after?.state, "taken");
  });

  it("does not count a tester as builder work", () => {
    const rows = [...scouted, ...assign("t", "Tess", "tester"), post("t", "Tess", "2 tests failed."), wake(),
      ...tool("message_member", { name: "Tess", message: "Again", verify: "light" }, "Tess started.\nMember id: t")];
    assert.equal(runs(rows)[0].after?.state, "open");
    assert.equal(runs(rows)[1].role, "tester");
    const fixed = [...rows, ...tool("assign", { role: "builder", task: "Fix", verify: "light" }, "Builder started.\nMember id: b")];
    assert.equal(runs(fixed)[1].after?.state, "taken");
  });

  it("remembers what was picked", () => {
    const sent = findingsRequest(card, card.findings.slice(0, 2), "Sam");
    const picks = runs([...scouted, user("hello"), user(sent)])[0].after!.picks;
    assert.deepEqual(picks, [sent]);
    assert.deepEqual(pickedFindings(card, "Sam", picks), ["Leak", "Race"]);
    assert.deepEqual(pickedFindings(card, "Sam", [findingsRequest(card, [card.findings[2]], "Sam")]), ["Typo"]);
    assert.equal(pickedFindings(card, "Other", picks), null);
  });
});
