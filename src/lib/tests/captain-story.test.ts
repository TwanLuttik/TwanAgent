import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TeamMember } from "../captain.ts";
import { cadence, memoryGroups, memorySources, routineAgenda, routineState, untilLabel } from "../captain-agenda.ts";
import { findingsRequest } from "../captain-cards.ts";
import type { CaptainRoutine } from "../captain-settings.ts";
import { buildStories, requestTitle } from "../captain-story.ts";
import { opensItself, searchStories, shareStories, storyDays, storyMeta, storyOrder, storyRows, storyViews, weekActivity, type StoryNow } from "../captain-story-view.ts";
import { briefFor, headline, readTeamSummary, summaryUnsupported, totals, type RunBrief } from "../captain-summary.ts";
import { buildFeed, sharedFeed, withLiveRuns } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";

let n = 0;
const T = (min: number) => new Date(2026, 4, 14, 10, min).toISOString();
const user = (content: string, at?: string): ChatMessage => ({ role: "user", content, author_kind: "user", ...(at ? { finishedAt: at } : {}) });
const say = (content: string): ChatMessage => ({ role: "assistant", content });
const auto = (kind: string, body: string, name = "", id = "", head = "[Automatic]"): ChatMessage => ({ role: "user", content: `${head}\n\n${body}`, author_kind: kind, author_name: name, author_id: id });
const wake = (body = "Bo has finished.") => auto("wake", body);
const post = (id: string, name: string, content: string, at = T(0)): ChatMessage => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name, finishedAt: at });
function tool(name: string, args: unknown, result: string): ChatMessage[] {
  const id = `c${++n}`;
  return [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: JSON.stringify(args) }] }, { role: "tool", tool_call_id: id, content: result }];
}
const assign = (id: string, name: string, goal?: string, role = "builder") => tool("assign", { role, task: `Do ${name}`, name, ...(goal ? { goal } : {}) }, `${name} started. You will be woken.\nMember id: ${id}`);
const again = (id: string, name: string, message: string, goal?: string) => tool("message_member", { name, message, ...(goal ? { goal } : {}) }, `${name} started. You will be woken.\nMember id: ${id}`);
const plan = (title: string, steps: [string, string, string?][]) => tool("set_plan", { title, steps: steps.map(([text, status, member]) => ({ text, status, member })) }, "Plan shown: ok");
const member = (id: string, patch: Partial<TeamMember> = {}): TeamMember => ({ id, name: id, role: "scout", roleLabel: "Scout", preview: "", model: "", createdAt: "", updatedAt: "", status: "waiting", ...patch });
const idle: StoryNow = { busy: false, live: [], waiting: [], children: {}, macros: {} };

const stories = (rows: ChatMessage[], members: TeamMember[] = []) => buildStories(rows, buildFeed(rows).items, members);
const shape = (rows: ChatMessage[]) => stories(rows).map((s) => [s.title, s.entries.map((e) => e.name).join(",")]);
const views = (rows: ChatMessage[], now: Partial<StoryNow> = {}) => {
  const items = buildFeed(rows).items;
  return storyViews(buildStories(rows, items), items, { ...idle, ...now });
};

describe("story titles", () => {
  it("shortens hand-written requests", () => {
    assert.equal(requestTitle("Hey, can you please fix the flaky upload test? It fails on CI."), "Fix the flaky upload test");
    assert.equal(requestTitle("Hi!\n\n**Add search** to settings. Thanks"), "Add search to settings");
    assert.equal(requestTitle("yes please"), "");
    assert.ok(requestTitle("word ".repeat(40)).endsWith("…"));
  });

  it("prefers the plan, then the goal, then the request, then the members", () => {
    assert.deepEqual(shape([user("please make it offline"), ...plan("Offline mode", [["Build", "active"]]), ...assign("a", "Bo", "Goal")]), [["Offline mode", "Bo"]]);
    assert.deepEqual(shape([user("rambling text here"), ...assign("a", "Bo", "Ship offline")]), [["Ship offline", "Bo"]]);
    assert.deepEqual(shape([user("fix the login bug"), ...assign("a", "Bo")]), [["Fix the login bug", "Bo"]]);
    assert.deepEqual(shape([user("ok"), ...assign("a", "Bo"), ...assign("b", "Cy")]), [["Bo and Cy", "Bo,Cy"]]);
    const asked = findingsRequest({ title: "Review", action: "Fix" }, [{ title: "Leak", detail: "", severity: "high", path: "" }]);
    assert.equal(stories([user(asked), ...assign("a", "Bo")])[0].title, "Fix: Leak");
  });
});

describe("story grouping", () => {
  it("puts a reused member under each request", () => {
    const rows = [user("Build the page"), ...assign("a", "Bo"), post("a", "Bo", "Built."), user("Now add a footer to it"), ...again("a", "Bo", "Footer"), post("a", "Bo", "Added.")];
    assert.deepEqual(shape(rows), [["Build the page", "Bo"], ["Now add a footer to it", "Bo"]]);
  });

  it("sends follow-ups back to the request they continue", () => {
    const rows = [user("First request"), ...assign("a", "Bo"), post("a", "Bo", "Working."), user("Second request"), ...assign("b", "Cy"), post("b", "Cy", "Working."), post("a", "Bo", "Done one."), wake(), ...assign("c", "Di")];
    assert.deepEqual(shape(rows), [["First request", "Bo,Di"], ["Second request", "Cy"]]);
  });

  it("keeps answers, nods, and repeated goals with their request", () => {
    const rows = [user("Rework the sidebar"), ...assign("a", "Bo", "Sidebar rework"), post("a", "Bo", "Ok."), user("go ahead"), ...assign("b", "Cy"), user("Also make the icons bigger"), ...assign("c", "Di", "sidebar rework")];
    assert.deepEqual(shape(rows), [["Sidebar rework", "Bo,Cy,Di"]]);
    const asked = [user("Migrate the database"), ...tool("ask_user", { question: "Which one?", options: ["A"] }, "The staging one"), say("Which one?"), user("The staging one"), ...assign("a", "Bo")];
    assert.deepEqual(shape(asked), [["Migrate the database", "Bo"]]);
  });

  it("groups routines, handoffs, and retries", () => {
    const rows = [auto("routine", 'Routine "CI check": look', "CI check"), ...assign("a", "Bo"), auto("routine", 'Routine "CI check": look', "CI check", "", "[Retry requested by the user.]"), ...assign("b", "Cy"), auto("handoff", "Review the release notes", "Bea", "b1"), ...assign("c", "Di")];
    const got = stories(rows);
    assert.deepEqual(got.map((s) => [s.source, s.title, s.entries.length]), [["routine", "CI check", 2], ["handoff", "Review the release notes", 1]]);
    assert.ok(got[0].card.startsWith("t:"));
  });

  it("joins a later turn that carries on a plan", () => {
    const rows = [user("Ship it all today"), ...plan("Ship", [["Build", "active", "Bo"], ["Test", "todo"]]), ...assign("a", "Bo"), post("a", "Bo", "Built."), user("The build looks odd, check tests"), ...assign("b", "Cy"), ...plan("Ship", [["Build", "done", "Bo"], ["Test", "active", "Cy"]])];
    assert.deepEqual(shape(rows), [["Ship", "Bo,Cy"]]);
  });

  it("handles work no request accounts for", () => {
    const rows = [post("x", "Old", "Earlier report.", T(1)), wake("Old has finished."), ...assign("y", "Next"), user("Build the page", T(5)), ...assign("a", "Bo"), post("a", "Bo", "Working.", T(5)), post("a", "Bo", "Built.", T(9)), user("Unrelated question"), say("Answer."), post("a", "Bo", "Working.", T(20))];
    const got = stories(rows, [member("gone", { createdAt: T(3) }), member("a")]);
    assert.deepEqual(got.map((s) => [s.source, s.title, s.entries.length]), [["auto", "Old and Next", 2], ["loose", "gone", 1], ["user", "Build the page", 2]]);
  });

  it("includes child captains", () => {
    const rows = [user("Get ready for beta"), ...tool("create_child_captain", { name: "Docs", task: "Refresh docs", goal: "Beta prep" }, "Started child captain Docs.\nChild id: k1"), user("Something else entirely"), say("No."), wake("Docs finished as your child captain (k1): Refreshed."), ...assign("a", "Bo")];
    const got = buildStories(rows, buildFeed(rows).items, [], [{ id: "k2", name: "Lost kid", task: "", summary: "", at: 0 }]);
    assert.deepEqual(got.map((s) => [s.title, s.entries.map((e) => e.kind)]), [["Beta prep", ["child", "member"]], ["Lost kid", ["child"]]]);
  });

  it("builds the feed once per transcript", () => {
    const rows = [user("hi")];
    assert.equal(sharedFeed(rows), sharedFeed(rows));
  });
});

describe("story views", () => {
  const rows = [user("First request"), ...assign("a", "Bo"), post("a", "Bo", "Working.", T(0)), user("Second request"), ...assign("b", "Cy"), post("b", "Cy", "Working.", T(2)), post("b", "Cy", "Failed: boom", T(17))];

  it("lifts active work and reads outcomes", () => {
    const got = views(rows, { live: [{ id: "a", name: "Bo", status: "Thinking" }] });
    assert.deepEqual(got.map((v) => [v.title, v.active, v.entries[0].state]), [["First request", true, "working"], ["Second request", false, "failed"]]);
    assert.equal(storyMeta(got[1]), "1 member · 15m");
    assert.ok(opensItself(got[1], true) && !opensItself(got[1], false));
    assert.equal(views(rows, { waiting: ["a"] })[0].entries[0].state, "waiting");
    assert.equal(views(rows)[1].entries[0].state, "lost");
    assert.deepEqual(storyOrder(got), ["a", "b"]);
  });

  it("puts work that needs approval on top", () => {
    const both = rows.slice(0, -1);
    const live = [{ id: "a", name: "Bo", status: "Thinking" }, { id: "b", name: "Cy", status: "Thinking" }];
    assert.deepEqual(views(both, { live }).map((v) => v.title), ["Second request", "First request"]);
    assert.deepEqual(views(both, { live, waiting: ["a"] }).map((v) => v.title), ["First request", "Second request"]);
  });

  it("keeps unchanged stories", () => {
    const a = views(rows);
    assert.equal(shareStories(a, views(rows)), a);
  });

  it("shows a live member the transcript lacks", () => {
    const live = [{ id: "z", name: "Zed", role: "scout", status: "Queued", started_at: Date.now() }];
    const items = withLiveRuns(buildFeed(rows).items, live);
    const [top] = storyViews(buildStories(rows, items), items, { ...idle, live });
    assert.deepEqual([top.title, top.entries[0].state], ["Zed", "queued"]);
  });

  it("unfolds along the plan", () => {
    const steps: [string, string, string?][] = [["Look", "done"], ["Build", "active", "Bo"], ["Polish", "todo", "Bo"], ["Ship", "todo"]];
    const r = [user("go build"), ...plan("P", steps), ...assign("a", "Bo"), ...assign("b", "Extra")];
    const [v] = views(r, { live: [{ id: "a", name: "Bo", status: "x" }] });
    const { rows: out, next, ahead } = storyRows(v);
    assert.deepEqual(out.map((row) => (row.kind === "step" ? row.text : `${row.entry.name}:${row.step}`)), ["Look", "Bo:Build", "Extra:"]);
    assert.deepEqual([next, ahead], ["Polish", 2]);
  });

  it("searches, groups by day, and counts the week", () => {
    const got = views(rows);
    assert.deepEqual(searchStories(got, "boom").map((v) => v.title), ["Second request"]);
    assert.equal(searchStories(got, "first")[0].entries.length, 1);
    assert.equal(searchStories(got, "nothing").length, 0);
    const now = Date.parse(T(30));
    assert.deepEqual(storyDays(got, now).map((d) => [d.label, d.stories.length]), [["Today", 2]]);
    const week = weekActivity(got, now);
    assert.deepEqual([week.length, week[6].count, week[6].share, week[6].target], [7, 2, 1, got[0].key]);
  });
});

describe("team summaries", () => {
  const brief = (patch: Partial<RunBrief>): RunBrief => ({ task: "", report: null, steps: 0, files: 0, read: 0, additions: 0, deletions: 0, findings: 0, checks: [], ...patch });

  it("reads replies defensively", () => {
    assert.equal(readTeamSummary({ ok: true }), null);
    const got = readTeamSummary({ members: { a: { role: "builder", runs: [{ task: "t", report: "r", outcome: "failed", files: 2, additions: -1, checks: [{ kind: "tests", ok: true, label: "3 tests passed" }, { kind: "?" }] }] } } })!;
    const [run] = got.get("a")!.runs;
    assert.deepEqual([run.report?.outcome, run.files, run.additions, run.checks.length], ["failed", 2, 0, 1]);
    assert.ok(summaryUnsupported("unknown captain action team_summary"));
  });

  it("matches runs and sums them", () => {
    const task = "😀".repeat(100);
    const run = { ...buildFeed([user("x"), ...assign("a", "Bo")]).items.flatMap((i) => (i.kind === "team" ? i.runs : []))[0], task };
    const row = brief({ task: [...task].slice(0, 160).join("") });
    assert.equal(briefFor(run, [row]), row);
    const sum = totals([brief({ findings: 2, checks: [{ kind: "tests", ok: false, label: "1 test failed" }] }), brief({ files: 1, additions: 5, checks: [{ kind: "tests", ok: true, label: "9 tests passed" }] }), null]);
    assert.deepEqual(headline(sum), { text: "9 tests passed", tone: "ok" });
    assert.deepEqual(headline(sum, "reviewer"), { text: "2 findings", tone: "" });
  });
});

describe("agenda and memory", () => {
  const now = new Date(2026, 4, 14, 10, 0).getTime();
  const H = 3_600_000;
  const routine = (id: string, patch: Partial<CaptainRoutine>): CaptainRoutine => ({ id, captain_id: "c", title: id, prompt: "p", trigger: "daily 09:00", offset: 0, enabled: true, quiet: true, next_run: 0, last_run: 0, last_status: "", ...patch });

  it("lays routines out by day", () => {
    const a = routineAgenda([
      routine("tomorrow", { next_run: now + 23 * H }),
      routine("every", { trigger: "every 2h", next_run: now + H }),
      routine("ci", { trigger: "ci_failed" }),
      routine("off", { enabled: false }),
      routine("over", { trigger: "once 2026-05-01 09:00", enabled: false, last_run: now - H }),
      routine("unset", {}),
    ], "", now);
    assert.deepEqual(a.days.map((d) => [d.label, d.rows.map((r) => r.key)]), [["Today", ["every", "every+"]], ["Tomorrow", ["tomorrow"]], ["Scheduled", ["unset"]]]);
    assert.deepEqual([a.next, a.watching[0].id, a.paused[0].id, a.finished[0].id], ["every", "ci", "off", "over"]);
    assert.equal(routineAgenda([routine("x", {})], "nope", now).days.length, 0);
  });

  it("words routine state", () => {
    assert.equal(cadence("weekdays 09:00"), "Weekdays");
    assert.equal(untilLabel(now + 38 * 60_000, now), "in 38 min");
    assert.deepEqual(routineState(routine("a", { last_status: "Failed", last_run: now - 3 * H }), now), { text: "Failed 3h ago", tone: "err" });
    assert.equal(routineState(routine("a", { last_status: "Watching" }), now), null);
  });

  it("groups memories and finds where they were learned", () => {
    const mem = [{ id: "1", text: "old", updated_at: now - 400 * H }, { id: "2", text: "mid", updated_at: now - 72 * H }, { id: "3", text: "new", updated_at: now - H }];
    assert.deepEqual(memoryGroups(mem, "", "", now).map((g) => g.label), ["Today", "This week", "Earlier"]);
    assert.equal(memoryGroups(mem, "old", "3", now).length, 2);
    const feed = buildFeed([user("x"), ...tool("remember", { note: "n" }, "Saved memory m1.")]);
    assert.ok(memorySources(feed.items).get("m1")?.startsWith("e:"));
  });
});
