import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capJobs, cornerBar, cornerClear, cornerFit, cornerShift, cornerSummary, cornerTop, CORNER_EDGE, CORNER_TOP, CORNER_WIDTH, FEED_TOP, jobDetail, macroJobs, memberJobs, openAskKey, planStepsNow } from "../captain-corner.ts";
import type { MacroRun } from "../captain-macros.ts";
import { currentPlan, planView } from "../captain-progress.ts";
import { buildFeed, type FeedItem } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";

let n = 0;
const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const post = (id: string, name: string, content: string): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name });
function tool(name: string, args: unknown, result: string): ChatMessage[] {
  const id = `c${++n}`;
  return [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: JSON.stringify(args) }] }, { role: "tool", tool_call_id: id, content: result }];
}
const plan = (steps: [string, string, string?][]) => tool("set_plan", { title: "Ship", steps: steps.map(([text, status, member]) => ({ text, status, member })) }, "Plan shown: x");
const start = (id: string, name: string) => [...tool("assign", { role: "builder", task: "Do it", name }, `${name} started.\nMember id: ${id}`), post(id, name, "Working.")];
const live = (id: string, name: string, status = "Thinking") => ({ id, name, status });
function view(rows: ChatMessage[], members: ReturnType<typeof live>[], busy = false) {
  const { items } = buildFeed(rows);
  return planView(items, currentPlan(items)!, { busy, live: members, waiting: [] });
}

describe("corner placement", () => {
  it("uses the full card only where the feed keeps a readable width", () => {
    assert.equal(cornerFit({ stage: 1400, pad: 24 }), "full");
    assert.equal(cornerFit({ stage: 900, pad: 24 }), "full");
    assert.equal(cornerFit({ stage: 700, pad: 24 }), "compact");
    assert.equal(cornerFit({ stage: 0, pad: 24 }), "full");
  });

  it("leaves the feed alone in a wide pane and moves it clear otherwise", () => {
    assert.equal(cornerShift({ stage: 1600, pad: 24 }), null);
    for (let stage = 700; stage <= 1600; stage += 10) {
      const room = { stage, pad: 24 };
      if (cornerFit(room) !== "full") continue;
      const width = Math.min(720, stage);
      const box = cornerShift(room) ?? { left: (stage - width) / 2, width };
      assert.ok(box.left >= 0);
      assert.ok(box.left + box.width - 24 <= stage - CORNER_EDGE - CORNER_WIDTH, `feed under the card at ${stage}`);
    }
  });

  it("drops a one-row card below a name it would cover", () => {
    assert.equal(cornerTop(1000, 200, 150, 38), CORNER_TOP);
    assert.equal(cornerTop(500, 200, 150, 38), 46);
    assert.equal(cornerTop(500, 200, 0, 0), CORNER_TOP);
    assert.equal(cornerClear(CORNER_TOP), FEED_TOP);
    assert.ok(cornerClear(46) > 46 + 32);
  });

  it("drops labels before leaving the row", () => {
    assert.deepEqual(cornerBar(1000, 280, 80, 120, 38), { top: CORNER_TOP, tight: false });
    assert.deepEqual(cornerBar(640, 280, 80, 120, 38), { top: CORNER_TOP, tight: true });
    assert.deepEqual(cornerBar(450, 280, 80, 120, 38), { top: 46, tight: false });
    assert.deepEqual(cornerBar(280, 280, 80, 120, 38), { top: 46, tight: true });
  });
});

describe("corner jobs", () => {
  const rows = [user("go"), ...plan([["Look", "done"], ["Build", "active", "Bo"], ["Think", "active"], ["Docs", "active", "Cy"], ["Polish", "todo", "Bo"]]), ...start("a", "Bo"), ...start("b", "Cy")];

  it("gives every live member a row, with its plan step", () => {
    const members = [live("c", "Di", "Queued"), live("a", "Bo"), live("b", "Cy")];
    const v = view(rows, members);
    const jobs = memberJobs(members, v, ["b"]);
    assert.deepEqual(jobs.map((j) => [j.member.id, j.state, j.step]), [["b", "waiting", "Docs"], ["a", "working", "Build"], ["c", "queued", ""]]);
    assert.deepEqual(planStepsNow(v, members).map((s) => s.step.text), ["Think"]);
    assert.equal(memberJobs(members, null, []).length, 3);
  });

  it("prefers the member's own step", () => {
    assert.equal(jobDetail({ state: "working", step: "Build" }, "Write code", "Thinking"), "Write code");
    assert.equal(jobDetail({ state: "working", step: "Build" }, "", "Thinking"), "Build");
    assert.equal(jobDetail({ state: "working", step: "" }, "", "Thinking"), "Thinking");
    assert.equal(jobDetail({ state: "queued", step: "" }, "", "x"), "Queued");
    assert.equal(jobDetail({ state: "waiting", step: "Build" }, "own", "x"), "Needs your approval");
  });

  it("caps long lists", () => {
    assert.deepEqual(capJobs([1, 2, 3, 4], false), { shown: [1, 2, 3, 4], hidden: 0, capped: false });
    assert.deepEqual(capJobs([1, 2, 3, 4, 5], false), { shown: [1, 2, 3], hidden: 2, capped: true });
    assert.equal(capJobs([1, 2, 3, 4, 5], true).shown.length, 5);
  });

  it("lists this captain's live macros", () => {
    const run = (id: string, status: string, captain_id = "cap") =>
      ({ id, name: "Release", status, captain_id, started_at: 5, steps: [{ title: "Build", status: "done" }, { title: "Ship", status: "pending" }] }) as unknown as MacroRun;
    const jobs = macroJobs([run("1", "running"), run("2", "done"), run("3", "running", "other"), run("4", "waiting")], "cap");
    assert.deepEqual(jobs.map((j) => [j.id, j.state, j.text, j.startedAt]), [["1", "working", "Ship", 5], ["4", "waiting", "Needs your approval", 0]]);
    assert.equal(jobs[0].key, "m:1");
    assert.equal(jobs[0].plan?.done, 1);
    assert.equal(jobs[0].plan?.steps[1].status, "active");
  });

  it("finds the open question", () => {
    const ask = (key: string, open: boolean) => ({ kind: "captain", key, ask: { open } }) as unknown as FeedItem;
    assert.equal(openAskKey([ask("a", false), ask("b", true)]), "b");
    assert.equal(openAskKey([ask("a", false)]), "");
  });

  it("sums up a folded card", () => {
    const members = [live("a", "Bo")];
    const v = view(rows, members);
    assert.equal(cornerSummary(v, [], false, false).count, "1/5");
    assert.equal(cornerSummary(v, [], true, false).text, "Waiting for your answer");
    assert.equal(cornerSummary(v, [], true, false).state, "waiting");
    assert.equal(cornerSummary(view(rows, []), [], false, false).state, "paused");
    const two = cornerSummary(null, [{ state: "queued", name: "A" }, { state: "queued", name: "B" }], false, false);
    assert.deepEqual([two.state, two.count, two.text], ["queued", "2", "2 active"]);
  });
});
