import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { outcomeOf, runSummaries } from "../captain-member.ts";
import { currentPlan, looseMembers, planInPlay, planView } from "../captain-progress.ts";
import { buildFeed } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";

let n = 0;
const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const say = (content: string): ChatMessage => ({ role: "assistant", content });
const post = (id: string, name: string, content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name });
function tool(name: string, args: unknown, result: string): ChatMessage[] {
  const id = `c${++n}`;
  return [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: JSON.stringify(args) }] }, { role: "tool", tool_call_id: id, content: result }];
}
const plan = (steps: [string, string, string?][], title = "Ship") => tool("set_plan", { title, steps: steps.map(([text, status, member]) => ({ text, status, member })) }, "Plan shown: x");
const start = (id: string, name: string) => [...tool("assign", { role: "builder", task: "Do it", name }, `${name} started.\nMember id: ${id}`), post(id, name, "Working.")];
const live = (id: string, name: string, status = "Thinking") => ({ id, name, status });

function view(rows: ChatMessage[], now: { busy?: boolean; live?: ReturnType<typeof live>[]; waiting?: string[] } = {}) {
  const { items } = buildFeed(rows);
  return planView(items, currentPlan(items)!, { busy: false, live: [], waiting: [], ...now });
}
const states = (v: ReturnType<typeof view>) => v.steps.map((s) => s.state);

describe("captain progress", () => {
  const rows = [user("go"), ...plan([["Build", "active", "Bo"], ["Docs", "active", "Cy"], ["Polish", "todo", "Bo"], ["Review", "todo"]]), ...start("a", "Bo"), ...start("b", "Cy"), say("On it.")];

  it("reads each step against its member", () => {
    const v = view(rows, { live: [live("a", "Bo"), live("b", "Cy", "Queued")] });
    assert.deepEqual(states(v), ["working", "queued", "todo", "todo"]);
    assert.equal(v.moving, true);
    assert.deepEqual(v.now.map((s) => s.step.text), ["Build", "Docs"]);
    assert.equal(states(view(rows, { live: [live("a", "Bo")], waiting: ["a"] }))[0], "waiting");
  });

  it("shows failures and results being checked", () => {
    const ended = [...rows, post("a", "Bo", "Couldn't continue: boom"), post("b", "Cy", "Wrote them.")];
    assert.deepEqual(states(view(ended, { busy: true })).slice(0, 2), ["failed", "checking"]);
    const idle = view(ended);
    assert.deepEqual(states(idle).slice(0, 2), ["failed", "paused"]);
    assert.equal(idle.moving, false);
  });

  it("follows the plan updated last", () => {
    const two = [user("go"), ...plan([["A", "todo"]], "One"), ...plan([["B", "todo"]], "Two"), ...plan([["A", "active"]], "One")];
    assert.equal(currentPlan(buildFeed(two).items)?.plan.title, "One");
    assert.equal(currentPlan(buildFeed([...two, ...plan([["A", "done"]], "One")]).items), null);
  });

  it("leaves an abandoned plan out of later work", () => {
    const later = buildFeed([...rows, post("a", "Bo", "ok"), post("b", "Cy", "ok"), say("Paused."), user("something else")]).items;
    assert.equal(planInPlay(later, currentPlan(later)!, []), false);
    assert.equal(planInPlay(later, currentPlan(later)!, [live("a", "Bo")]), true);
    const { items } = buildFeed(rows);
    assert.equal(planInPlay(items, currentPlan(items)!, []), true);
  });

  it("lists members outside the plan", () => {
    const all = [live("a", "Bo"), live("z", "Zed")];
    assert.deepEqual(looseMembers(all, view(rows, { live: all })).map((m) => m.id), ["z"]);
  });

  it("treats a run cut short by its step limit as stopped", () => {
    assert.equal(outcomeOf({ content: "Stopped early at the step limit (300 steps).\n\nHalf done." }), "stopped");
  });

  it("keeps a continued member's open plan", () => {
    const runs = runSummaries([{ role: "user", content: "Do it" }, ...plan([["A", "done"], ["B", "todo"]]), say("Stopped."), { role: "user", content: "go on", author_kind: "steer" }]);
    assert.equal(runs[1].plan?.done, 1);
  });
});
