import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { statusFromPost } from "../captain.ts";
import {
  briefMarkdown,
  directFollowUps,
  finishedAt,
  followUpMessage,
  followUps,
  formatSpan,
  memberActivity,
  memberAssignment,
  memberDecisions,
  memberReport,
  memberWork,
  plainPreview,
  projectPath,
  reportOutcomeLabel,
  runSummaries,
  shownStatus,
  type MemberPost,
} from "../captain-member.ts";
import type { ChatMessage } from "../chat-types.ts";

const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: JSON.stringify(args) });
const result = (id: string, content: string): ChatMessage => ({ role: "tool", tool_call_id: id, content });
const post = (text: string, at = ""): MemberPost => ({ kind: "teammate", id: "m", name: "M", text, status: statusFromPost(text), at });

const run: ChatMessage[] = [
  { role: "user", content: "Fix the pane." },
  { role: "assistant", content: "Looking.", reasoning: "Where is it?", model: "grok-5", tool_calls: [call("1", "read_file", { path: "src/a.ts" })] },
  result("1", "code"),
  {
    role: "assistant",
    content: "",
    reasoning: "Found it.",
    tool_calls: [
      call("2", "read_file", { path: "/repo/src/b.ts" }),
      call("3", "edit_file", { path: "src/a.ts", old_string: "x", new_string: "y\nz" }),
      call("4", "edit_file", { path: "src/c.ts", old_string: "x", new_string: "y" }),
      call("5", "run_command", { command: "npm test", description: "Run tests" }),
    ],
  },
  result("2", "code"),
  result("3", "Edited src/a.ts"),
  result("4", "Error: no match"),
  result("5", "all passed"),
];

describe("memberWork", () => {
  it("groups thoughts and calls between notes and keeps command output", () => {
    const work = memberWork(run, "/repo");
    assert.equal(work.task, "Fix the pane.");
    assert.equal(work.model, "grok-5");
    assert.equal(work.report, null);
    assert.equal(work.toolCount, 5);
    assert.equal(work.failedCount, 1);
    assert.deepEqual(work.steps.map((step) => step.kind), ["work", "note", "work"]);
    const step = work.steps[2];
    assert.ok(step.kind === "work" && step.trail);
    assert.equal(step.trail.labels.length, 5);
    assert.equal(step.trail.commands[4], "npm test\n\nall passed");
    assert.equal(step.trail.details[3], null);
    assert.match(step.trail.commands[3], /no match/);
  });

  it("lists changed and read files without failed edits", () => {
    const work = memberWork(run, "/repo");
    assert.deepEqual(work.changed.map((file) => [file.path, file.folder, file.change?.additions]), [["src/a.ts", "src", 2]]);
    assert.deepEqual(work.read.map((file) => file.open), ["src/b.ts"]);
  });

  it("takes the closing reply as the report", () => {
    const done = memberWork([...run, { role: "assistant", content: "Fixed it." }]);
    assert.deepEqual(done.report, { text: "Fixed it.", outcome: "done" });
    assert.equal(done.steps.length, 3);
    const failed = memberWork([...run, { role: "assistant", content: "Couldn't continue: boom", error: true }]);
    assert.equal(failed.report?.outcome, "failed");
    assert.equal(memberWork([...run, { role: "assistant", content: "Stopped." }]).report?.outcome, "stopped");
  });
});

describe("memberActivity", () => {
  it("shows a running tool and falls back to thinking once it is saved", () => {
    const work = memberWork(run);
    assert.equal(memberActivity("Running Run tests", work), "Thinking");
    assert.equal(memberActivity("Reading src/z.ts", work), "Reading src/z.ts");
    assert.equal(memberActivity("Using web_search", work), "Searching the web");
    assert.equal(memberActivity("Starting", null), "Thinking");
  });
});

describe("member posts", () => {
  const posts = [
    post("Working.", "t0"),
    post("Needs approval: ls", "t1"),
    post("Approved: ls", "t2"),
    post("Denied: rm x", "t3"),
    post("All good.", "t4"),
    post("Automatic follow-ups are at their limit. Message the captain to continue.", "t5"),
  ];
  it("reads decisions, the end time, and the report", () => {
    assert.deepEqual(memberDecisions(posts).map((row) => [row.allowed, row.what]), [[true, "ls"], [false, "rm x"]]);
    assert.equal(finishedAt(posts), "t4");
    assert.equal(memberReport(null, posts)?.text, "All good.");
    assert.equal(memberReport(null, posts.slice(0, 4)), null);
  });
  it("trusts a stop post over a half-written reply", () => {
    assert.equal(memberReport({ text: "I was", outcome: "done" }, [post("Stopped.")])?.outcome, "stopped");
  });
  it("lets a saved report settle a stale status", () => {
    const report = { text: "Failed: no", outcome: "failed" as const };
    assert.equal(shownStatus("waiting", false, report), "stopped");
    assert.equal(shownStatus("working", true, report), "working");
    assert.equal(reportOutcomeLabel(report, "stopped"), "Failed");
  });
});

describe("memberAssignment", () => {
  const messages: ChatMessage[] = [
    { role: "assistant", tool_calls: [call("a", "assign", { role: "scout", task: "one" }), call("b", "assign", { role: "scout", task: "skipped" }), call("c", "assign", { role: "scout", task: "two" })] },
    result("a", "Scout started."),
    result("b", "busy"),
    result("c", "Scout started."),
  ];
  const team = [{ id: "1", name: "Scout" }, { id: "2", name: "Scout" }];
  it("matches same-named members in order", () => {
    assert.equal(memberAssignment(messages, team[0], team)?.task, "one");
    assert.equal(memberAssignment(messages, team[1], team)?.task, "two");
    assert.equal(memberAssignment(messages, team[1], team, "one")?.role, "scout");
  });
});

describe("member text helpers", () => {
  it("opens only project files", () => {
    assert.equal(projectPath("./src/a.ts", "/repo"), "src/a.ts");
    assert.equal(projectPath("/repo/src/a.ts", "/repo/"), "src/a.ts");
    assert.equal(projectPath("/etc/hosts", "/repo"), "");
    assert.equal(projectPath("scratch://a.html", "/repo"), "");
    assert.equal(projectPath("../a", "/repo"), "");
  });
  it("formats spans and briefs", () => {
    assert.equal(formatSpan(42_000), "42s");
    assert.equal(formatSpan(192_000), "3m 12s");
    assert.equal(formatSpan(3_900_000), "1h 5m");
    assert.equal(briefMarkdown("a\nb\n\n```\nc\nd\n```"), "a  \nb\n\n```\nc\nd\n```");
    assert.equal(plainPreview("# Title\n\n- **Bold** `code`"), "Title Bold code");
  });
  it("hides the check level behind a captain's message", () => {
    const steer = (content: string, author_kind = "steer"): ChatMessage => ({ role: "user", content, author_kind, author_name: "Ada" });
    const marked = "Only docs\n\n(Check level: none)";
    const rows: ChatMessage[] = [{ role: "user", content: "Build" }, steer(marked), steer(marked, "steer_user"), { role: "assistant", content: "Done." }, steer(marked)];
    const [first, second] = runSummaries(rows);
    assert.deepEqual(first.notes.map((note) => note.text), ["Only docs", marked]);
    assert.equal(second.task, "Only docs");
  });
  it("suggests follow-ups that name the member", () => {
    assert.equal(followUps({ name: "fix-pane", role: "builder" }, "done", null)[0].id, "review");
    assert.equal(followUps({ name: "fix-pane", role: "builder" }, "stopped", { text: "", outcome: "failed" })[0].label, "Retry");
    for (const suggest of [followUps, directFollowUps]) {
      const options = suggest({ name: "Tess", role: "tester" }, "done", null);
      assert.deepEqual(options.map((row) => row.id), ["fix", "rerun", "explain"]);
      assert.match(options[0].draft, /Tess/);
    }
    assert.equal(followUpMessage("fix-pane", "why?"), "About fix-pane: why?");
    assert.equal(followUpMessage("fix-pane", "Stop fix-pane"), "Stop fix-pane");
  });
});
