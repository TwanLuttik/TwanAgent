import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainActivityLabel, captainCanUseTool, channelItems, teammateCanUseTool } from "../captain.ts";
import { chartValue, findingsRequest, pickedChoices, readAsk, readCard, readPlan, splitPathLine } from "../captain-cards.ts";
import { commandCheck, directFollowUps, memberAssignment, memberRuns, memberWork, reportLead, runSummary } from "../captain-member.ts";
import { isEventTrigger, readTrigger, triggerLabel, writeTrigger } from "../captain-settings.ts";
import { buildFeed, firstUnread, summaryFor, withLiveRuns, seenMark, splitQuote, stepsSummary, withQuote, type FeedItem } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";

let n = 0;
const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const say = (content: string): ChatMessage => ({ role: "assistant", content });
const wake = (): ChatMessage => ({ role: "user", content: "[Automatic follow-up]\n\nBo has finished.", author_kind: "wake" });
const post = (id: string, name: string, content: string, at = "2026-01-01T10:00:00Z"): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name, finishedAt: at });
function tool(name: string, args: unknown, result?: string): ChatMessage[] {
  const id = `c${++n}`;
  const rows: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: JSON.stringify(args) }] }];
  if (result !== undefined) rows.push({ role: "tool", tool_call_id: id, content: result });
  return rows;
}
const assign = (id: string, name: string, role = "builder") => tool("assign", { role, task: `Do ${name}`, name }, `${name} started. You will be woken.\nMember id: ${id}`);
const kinds = (rows: ChatMessage[]) => buildFeed(rows).items.map((item) => item.kind);
function only<K extends FeedItem["kind"]>(rows: ChatMessage[], kind: K) {
  return buildFeed(rows).items.filter((item): item is Extract<FeedItem, { kind: K }> => item.kind === kind);
}

describe("captain timeline", () => {
  it("lets the report of final work stand on its own", () => {
    const record: ChatMessage = { role: "user", content: "[Recorded by the app. Done.]\n\nBo has finished.", author_kind: "wake" };
    const rows = [user("go"), ...assign("a", "Bo"), say("On it."), post("a", "Bo", "Fixed it."), record, say("NO_UPDATE")];
    assert.deepEqual(kinds(rows), ["user", "team", "captain"]);
    assert.equal(only(rows, "team")[0].runs[0].stands, true);
  });

  it("keeps the closing reply when the app updates the plan after it", () => {
    const plan = (status: string) => ({ title: "Ship", steps: [{ text: "Build", status, member: "Bo" }] });
    const app: ChatMessage[] = [
      { role: "assistant", content: "", tool_calls: [{ id: "app_1", name: "set_plan", arguments: JSON.stringify(plan("done")) }] },
      { role: "tool", tool_call_id: "app_1", content: "Plan shown: 1 of 1 steps done.\nMarked it done." },
    ];
    const record: ChatMessage = { role: "user", content: "[Recorded by the app. Done.]\n\nBo has finished.", author_kind: "wake" };
    const rows = [user("go"), ...tool("set_plan", plan("active"), "Plan shown: 0 of 1 steps done."), ...assign("a", "Bo"), post("a", "Bo", "Fixed it."), say("On it."), ...app];
    assert.deepEqual(kinds(rows), ["user", "plan", "team", "captain"]);
    assert.deepEqual(kinds([...rows, wake(), say("All done.")]), ["user", "plan", "team", "captain", "captain"]);
    assert.equal(channelItems(rows).at(-1)?.kind, "captain");
    const run = only([...rows, record, say("NO_UPDATE")], "team")[0].runs[0];
    assert.ok(run.stands && run.fresh);
  });

  it("shows a tiny edit the captain made itself", () => {
    const rows = [user("fix the typo"), ...tool("edit_file", { path: "src/a.ts", old_string: "a", new_string: "b" }, "Edited src/a.ts"), say("Fixed.")];
    const [steps] = only(rows, "steps");
    assert.equal(steps.steps.summary, "Made 1 edit");
    assert.equal(memberWork([...steps.steps.messages, { role: "user", content: "" }]).steps.length, 1);
    assert.match(stepsSummary(["read_file", "read_file", "grep", "grep", "edit_file"]), /^Made 1 edit/);
  });

  it("folds a member's posts into one card and groups parallel members", () => {
    const rows = [user("go"), ...assign("a", "Bo"), post("a", "Bo", "Working."), ...assign("b", "Cy", "scout"), post("b", "Cy", "Working."), say("On it."), post("a", "Bo", "Needs approval: ls"), post("a", "Bo", "Approved: ls"), post("a", "Bo", "Fixed it.", "2026-01-01T10:02:00Z")];
    assert.deepEqual(kinds(rows), ["user", "team", "captain"]);
    const [team] = only(rows, "team");
    assert.equal(team.runs.length, 2);
    const [bo, cy] = team.runs;
    assert.equal(bo.report?.text, "Fixed it.");
    assert.equal(bo.fresh, true);
    assert.deepEqual(bo.decisions, [{ allowed: true, what: "ls" }]);
    assert.equal(cy.role, "scout");
    assert.equal(cy.report, null);
    assert.equal(only([...rows, wake(), say("Done.")], "team")[0].runs[0].fresh, false);
  });

  it("matches older calls by name and keeps posts without a call", () => {
    const rows = [user("go"), ...tool("assign", { role: "scout", task: "look" }, "Scout started. Tell the user."), post("x", "Scout", "Working."), post("x", "Scout", "Found."), post("y", "Old", "Earlier report.")];
    const runs = only(rows, "team").flatMap((item) => item.runs);
    assert.deepEqual(runs.map((run) => [run.id, run.task, run.report?.text]), [["x", "look", "Found."], ["y", "", "Earlier report."]]);
    assert.deepEqual(kinds([user("go"), ...tool("assign", { role: "scout", task: "look" }, "busy"), say("Later.")]), ["user", "steps", "captain"]);
  });

  it("shows a pending call and binds its early post", () => {
    const rows = [user("go"), ...tool("assign", { role: "scout", task: "look", name: "Bo" })];
    assert.equal(only(rows, "team")[0].runs[0].id, "");
    assert.equal(only([...rows, post("a", "Bo", "Working.")], "team")[0].runs.length, 1);
  });

  it("separates steering from resuming", () => {
    const rows = [user("go"), ...assign("a", "Bo"), post("a", "Bo", "Working."), ...tool("message_member", { name: "Bo", message: "faster" }, "Bo will read this before their next step.\nMember id: a"), post("a", "Bo", "Ok."), wake(), ...tool("message_member", { name: "a", message: "again" }, "Bo started. You will be woken.\nMember id: a"), post("a", "Bo", "Working."), post("a", "Bo", "Ok 2."), post("a", "Bo", "Working.", "2026-01-01T11:00:00Z")];
    const runs = only(rows, "team").flatMap((item) => item.runs);
    assert.deepEqual(runs.map((run) => [run.resumed, run.later, run.role]), [[false, 2, "builder"], [true, 1, "builder"], [true, 0, "builder"]]);
    assert.deepEqual(runs[0].notes, ["faster"]);
    assert.equal(runs[1].task, "again");
  });

  it("adds cards for members continued outside the transcript", () => {
    const feed = buildFeed([user("go"), ...assign("a", "Bo"), post("a", "Bo", "Working."), post("a", "Bo", "Ok.")]);
    const end = Date.parse("2026-01-01T10:00:00Z");
    const live = (started_at: number) => [{ id: "a", name: "Bo", role: "builder", started_at }];
    assert.equal(withLiveRuns(feed.items, live(end - 5000)), feed.items);
    const runs = withLiveRuns(feed.items, live(end + 9000)).flatMap((item) => (item.kind === "team" ? item.runs : []));
    assert.deepEqual(runs.map((run) => [run.resumed, run.later]), [[false, 1], [true, 0]]);
    const old = { task: "Do Bo", report: { text: "Ok.", outcome: "done" as const } };
    assert.equal(summaryFor(runs[0], [old]), old);
    assert.equal(summaryFor(runs[1], [old]), null);
    const next = { task: "more", report: null };
    assert.equal(summaryFor(runs[1], [old, next]), next);
  });

  it("collects steps and holds trailing ones back", () => {
    const rows = [user("go"), ...tool("read_file", { path: "a" }, "x"), ...tool("read_file", { path: "b" }, "y")];
    assert.equal(buildFeed(rows).trailing?.summary, "Looked at 2 files");
    assert.deepEqual(kinds([...rows, say("Here.")]), ["user", "steps", "captain"]);
    assert.equal(stepsSummary(["grep", "run_command", "web_search"]), "Ran 1 search, searched the web, 1 more");
  });

  it("turns captain actions into events", () => {
    const rows = [user("go"), ...tool("remember", { note: "Use pnpm" }, "Saved memory abc123."), ...tool("follow_up", {}, 'Follow-up r1 "Check "CI"" is set: once 2026-01-02 09:00.'), ...tool("handoff", { message: "hi" }, "Handed to Grace. You will hear back when they finish."), ...tool("set_job", { job: "x" }, "Error: no"), say("Ok")];
    const events = only(rows, "event").map((item) => item.event);
    assert.deepEqual(events[0], { type: "memory", id: "abc123", note: "Use pnpm", updated: false });
    assert.deepEqual(events[1], { type: "routine", id: "r1", title: 'Check "CI"', trigger: "once 2026-01-02 09:00", once: true });
    assert.equal(events.length, 3);
  });

  it("updates a plan in place", () => {
    const plan = (status: string) => tool("set_plan", { title: "Ship", steps: [{ text: "Build", status }] }, "Plan shown: 0 of 1 steps done.");
    const rows = [user("go"), ...plan("active"), say("Going."), wake(), ...plan("done"), say("Shipped.")];
    assert.deepEqual(kinds(rows), ["user", "plan", "captain", "captain"]);
    assert.equal(only(rows, "plan")[0].plan.finished, true);
  });

  it("keeps questions and folds picked answers into them", () => {
    const asked = [...tool("ask_user", { question: "Which?", options: ["A", "B"], details: ["fast", "safe"], recommended: "b" })];
    const id = asked[0].tool_calls![0].id;
    const rows = [user("go"), ...asked, { ...say("Which?"), author_kind: "captain" }];
    const open = buildFeed(rows);
    assert.equal(open.asking, true);
    const ask = only(rows, "captain")[0].ask!;
    assert.deepEqual(ask.choices[1], { label: "B", detail: "safe", recommended: true });
    const done = [...rows, user("B"), { role: "tool" as const, tool_call_id: id, content: "B" }, say("B it is.")];
    assert.deepEqual(kinds(done), ["user", "captain", "captain"]);
    assert.deepEqual(only(done, "captain")[0].ask?.picked, ["B"]);
    assert.deepEqual(kinds([...rows, user("Neither")]), ["user", "captain", "user"]);
    assert.equal(buildFeed([...rows, user("Neither")]).asking, false);
  });

  it("offers replies only under the newest answer", () => {
    const rows = [user("go"), ...tool("suggest_replies", { replies: ["Ship it", "Ship it"] }, "They will appear under your reply. Now write that reply.")];
    assert.deepEqual(buildFeed(rows).replies, []);
    assert.deepEqual(buildFeed([...rows, say("Ready.")]).replies, ["Ship it"]);
    assert.deepEqual(buildFeed([...rows, say("Ready."), user("no")]).replies, []);
  });

  it("hides quiet routines and names follow-ups", () => {
    const routine = (content: string): ChatMessage => ({ role: "user", content: `[x]\n\n${content}`, author_kind: "routine", author_name: "CI" });
    assert.deepEqual(kinds([routine('Routine "CI": look'), ...tool("git_log", {}, "log"), say("NO_UPDATE")]), []);
    const [note] = only([routine('Follow-up "CI": look again'), say("Green.")], "note");
    assert.equal(note.text, "Follow-up: CI");
    assert.equal(note.detail, "look again");
    assert.equal(channelItems([routine('Routine "CI": look')])[0].text, "Routine: CI");
  });

  it("round-trips quotes and finds unread items", () => {
    const sent = withQuote({ who: "Ada", text: "two\nlines" }, "why?");
    assert.deepEqual(splitQuote(sent), { quote: { who: "Ada", text: "two lines" }, body: "why?" });
    assert.equal(splitQuote("> plain").quote, null);
    const before = [user("go"), say("Hi")];
    const after = [...before, wake(), say("News")];
    const feed = buildFeed(after);
    assert.equal(firstUnread(after, feed.items, seenMark(before)), feed.items[2].key);
    assert.equal(firstUnread(before, buildFeed(before).items, seenMark(before)), "");
    assert.equal(firstUnread([...after, user("ok")], feed.items, seenMark(before)), "");
  });
});

describe("captain cards", () => {
  it("reads cards defensively", () => {
    assert.equal(readPlan("{}"), null);
    assert.equal(readCard(JSON.stringify({ kind: "chart", title: "t", points: [{ label: "a", value: 1 }] })), null);
    const card = readCard(JSON.stringify({ kind: "findings", title: "Review", findings: [{ title: "Leak", severity: "huge", path: "a.ts:3" }] }));
    assert.ok(card?.kind === "findings");
    assert.equal(card.findings[0].severity, "info");
    assert.equal(findingsRequest(card, card.findings, "Bo"), 'Fix this from "Review" (Bo):\n- Leak (a.ts:3)');
    assert.deepEqual(splitPathLine("src/a.ts:42"), { path: "src/a.ts", line: "42" });
    assert.equal(chartValue(12500, "ms"), "12.5Kms");
    assert.equal(chartValue(3, "$"), "$3");
  });

  it("reads multi-choice answers", () => {
    const ask = readAsk({ id: "1", name: "ask_user", arguments: JSON.stringify({ question: "q", options: [{ label: "A", description: "d" }, "B"], multiple: true }) })!;
    assert.equal(ask.choices[0].detail, "d");
    assert.deepEqual(pickedChoices(ask, "A\nB"), ["A", "B"]);
    assert.deepEqual(pickedChoices(ask, "A\nC"), []);
  });

  it("knows the new tools", () => {
    assert.ok(captainCanUseTool("message_member") && captainCanUseTool("show_card"));
    assert.ok(teammateCanUseTool("scout", "set_plan") && !teammateCanUseTool("builder", "follow_up"));
    assert.equal(captainActivityLabel("Ada", "set_plan"), "Ada is updating the plan");
  });

  it("reads one-time triggers", () => {
    for (const trigger of ["once 2026-03-04 09:30", "once ci_failed"]) assert.equal(writeTrigger(readTrigger(trigger)), trigger);
    assert.ok(isEventTrigger("once new_pr"));
    assert.equal(triggerLabel("once ci_failed"), "Once, when CI fails");
  });
});

describe("member runs", () => {
  const steer = (content: string, kind = "steer_user"): ChatMessage => ({ role: "user", content, author_kind: kind, author_name: kind === "steer" ? "Ada" : "" });
  const rows: ChatMessage[] = [
    { role: "user", content: "Fix", author_kind: "captain" },
    ...tool("set_plan", { title: "P", steps: [{ text: "a", status: "done" }] }, "Plan shown: 1 of 1 steps done."),
    ...tool("edit_file", { path: "src/a.ts", old_string: "a", new_string: "b\nc" }, "Edited"),
    steer("hurry", "steer"),
    ...tool("run_command", { command: "npm test" }, "ℹ pass 3\nℹ fail 1\nexit 1"),
    ...tool("run_command", { command: "npm test" }, "ℹ pass 4\nℹ fail 0"),
    say("Fixed."),
    steer("more"),
  ];

  it("splits runs and summarizes each", () => {
    const runs = memberRuns(rows);
    assert.equal(runs.length, 2);
    const first = runSummary(runs[0]);
    assert.equal(first.toolCount, 3);
    assert.deepEqual(first.notes, [{ text: "hurry", from: "Ada" }]);
    assert.deepEqual(first.checks.map((check) => check.label), ["4 tests passed"]);
    assert.equal(first.plan?.title, "P");
    assert.equal(first.changed.length, 1);
    const second = runSummary(runs[1]);
    assert.deepEqual([second.task, second.from, second.notes.length, second.report], ["more", "", 0, null]);
    assert.equal(memberWork(rows).steps.filter((step) => step.kind === "steer").length, 2);
  });

  it("recognizes checks", () => {
    assert.equal(commandCheck("cargo test", "test result: ok. 5 passed; 0 failed\ntest result: ok. 2 passed; 0 failed")?.label, "7 tests passed");
    assert.equal(commandCheck("pytest | tail", "1 failed, 3 passed in 1s")?.label, "1 test failed");
    assert.equal(commandCheck("npx tsc --noEmit", "x\nexit 2")?.label, "Type check failed");
    assert.equal(commandCheck("ls tests", ""), null);
    assert.equal(commandCheck("npm install vitest", ""), null);
  });

  it("shortens reports", () => {
    assert.deepEqual(reportLead("Done here."), { lead: "Done here.", more: false });
    const long = `## Result\n\nThe fix works.\n\n${"- detail line\n".repeat(40)}`;
    assert.deepEqual(reportLead(long), { lead: "The fix works.", more: true });
  });

  it("finds assignments by id and offers direct follow-ups", () => {
    const calls = [...assign("a", "Bo"), ...tool("assign", { role: "scout", task: "other", name: "Bo" }, "Bo started.\nMember id: b")];
    assert.equal(memberAssignment(calls, { id: "a", name: "Bo" }, [])?.task, "Do Bo");
    assert.equal(directFollowUps({ name: "Bo", role: "builder" }, "stopped", null)[0].direct, true);
  });
});
