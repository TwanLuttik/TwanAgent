import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  captainActivityLabel,
  captainCanUseTool,
  captainRemovalIds,
  channelItems,
  channelPost,
  channelShell,
  memberStatus,
  parseAskUserArgs,
  parseAssignArgs,
  shellOnRow,
  splitCaptainRows,
  teamMembers,
  teammateCanUseTool,
  teammateRole,
} from "../captain.ts";

describe("splitCaptainRows", () => {
  it("keeps captains out of the main list without reordering either group", () => {
    const rows = [
      { id: "a", kind: "chat" },
      { id: "cap", kind: "captain" },
      { id: "b", kind: null },
      { id: "lead", kind: "captain" },
    ];
    assert.deepEqual(splitCaptainRows(rows), {
      captains: [
        { id: "cap", kind: "captain" },
        { id: "lead", kind: "captain" },
      ],
      chats: [
        { id: "a", kind: "chat" },
        { id: "b", kind: null },
      ],
    });
  });
});

describe("parseAssignArgs", () => {
  it("rejects an unknown role", () => {
    const parsed = parseAssignArgs(JSON.stringify({ role: "leader", task: "Look around" }));
    assert.deepEqual(parsed, { error: "role must be scout, builder, tester, or reviewer" });
  });

  it("reads testers and check levels", () => {
    const parse = (args: object) => parseAssignArgs(JSON.stringify({ role: "tester", task: "Test", ...args }));
    assert.deepEqual(parse({}), { role: "tester", task: "Test", name: "Tester" });
    assert.deepEqual(parse({ verify: "" }), parse({}));
    assert.deepEqual(parse({ verify: "full" }), { role: "tester", task: "Test", name: "Tester", verify: "full" });
    assert.deepEqual(parse({ role: "scout", verify: "full" }), { role: "scout", task: "Test", name: "Scout" });
    assert.deepEqual(parse({ verify: "max" }), { error: "verify must be none, light, or full" });
    assert.deepEqual(teammateRole("role:tester"), { id: "tester", label: "Tester" });
    assert.deepEqual(teammateRole("role:builder\nverify:light"), { id: "builder", label: "Builder" });
    const row = { id: "m", kind: "teammate", parent_id: "cap", title: "Bo", instructions: "role:builder", preview: "Only docs (Check level: none)" };
    assert.equal(teamMembers([row], "cap", [], new Set())[0].preview, "Only docs");
  });

  it("rejects a missing task", () => {
    const parsed = parseAssignArgs(JSON.stringify({ role: "scout", task: "   " }));
    assert.deepEqual(parsed, { error: "task is required" });
  });

  it("defaults the name to the role title", () => {
    assert.deepEqual(parseAssignArgs(JSON.stringify({ role: "builder", task: "Add the map" })), {
      role: "builder",
      task: "Add the map",
      name: "Builder",
    });
  });

  it("keeps a custom name", () => {
    assert.deepEqual(
      parseAssignArgs(JSON.stringify({ role: "scout", task: "Find the canvas", name: "Ada" })),
      { role: "scout", task: "Find the canvas", name: "Ada" },
    );
  });
});

describe("parseAskUserArgs", () => {
  it("reads a question and trims option strings", () => {
    assert.deepEqual(
      parseAskUserArgs(JSON.stringify({ question: "Save where?", options: [" Local ", "", "Project"] })),
      { question: "Save where?", options: ["Local", "Project"] },
    );
  });

  it("allows an empty option list for a free-text reply", () => {
    assert.deepEqual(parseAskUserArgs(JSON.stringify({ question: "What next?" })), {
      question: "What next?",
      options: [],
    });
  });

  it("rejects a missing question", () => {
    assert.deepEqual(parseAskUserArgs("{}"), { error: "question is required" });
  });
});

describe("captain tool gate", () => {
  it("allows read, search, web, shell, assign, and ask_user", () => {
    for (const name of ["read_file", "list_dir", "grep", "glob", "web_search", "run_command", "assign", "ask_user", "stop_member"]) {
      assert.equal(captainCanUseTool(name), true, name);
    }
  });

  it("allows tiny edits but blocks writes, commit, and subagents", () => {
    assert.equal(captainCanUseTool("edit_file"), true);
    for (const name of ["write_file", "git_commit", "spawn_subagent"]) {
      assert.equal(captainCanUseTool(name), false, name);
    }
  });
});

describe("captain activity", () => {
  it("says the captain is typing or thinking instead of waiting for the model", () => {
    assert.equal(captainActivityLabel("Ada", "Waiting for the model"), "Ada is typing");
    assert.equal(captainActivityLabel("Ada", "Thinking"), "Ada is thinking");
    assert.equal(captainActivityLabel("Ada", "Thinking…"), "Ada is thinking");
    assert.equal(captainActivityLabel("", "Waiting for the model"), "Captain is typing");
    assert.equal(captainActivityLabel("Ada", "Run pnpm dev:server"), "Run pnpm dev:server");
  });
});

describe("teammate tool gate", () => {
  it("lets a scout and a reviewer read, and blocks their edits and shell", () => {
    for (const role of ["scout", "reviewer"] as const) {
      assert.equal(teammateCanUseTool(role, "read_file"), true);
      assert.equal(teammateCanUseTool(role, "grep"), true);
      assert.equal(teammateCanUseTool(role, "web_search"), true);
      assert.equal(teammateCanUseTool(role, "write_file"), false);
      assert.equal(teammateCanUseTool(role, "edit_file"), false);
      assert.equal(teammateCanUseTool(role, "run_command"), false);
    }
  });

  it("lets a builder edit and run shell", () => {
    assert.equal(teammateCanUseTool("builder", "write_file"), true);
    assert.equal(teammateCanUseTool("builder", "edit_file"), true);
    assert.equal(teammateCanUseTool("builder", "run_command"), true);
    assert.equal(teammateCanUseTool("builder", "read_file"), true);
  });

  it("lets a tester run shell and the browser, but not edit", () => {
    for (const name of ["run_command", "browser_screenshot", "read_file"]) assert.equal(teammateCanUseTool("tester", name), true, name);
    for (const name of ["write_file", "edit_file", "git_commit"]) assert.equal(teammateCanUseTool("tester", name), false, name);
  });

  it("blocks assign and ask_user for every role", () => {
    for (const role of ["scout", "builder", "tester", "reviewer"] as const) {
      assert.equal(teammateCanUseTool(role, "assign"), false);
      assert.equal(teammateCanUseTool(role, "ask_user"), false);
      assert.equal(teammateCanUseTool(role, "stop_member"), false);
      assert.equal(teammateCanUseTool(role, "spawn_subagent"), false);
    }
  });
});

describe("channelItems", () => {
  it("keeps a user post, labels the captain, and opens a teammate row", () => {
    const items = channelItems([
      { role: "user", content: "Build the map" },
      { role: "assistant", content: "I'll send a scout.", author_kind: "captain", author_name: "Captain" },
      {
        role: "assistant",
        content: "Working.",
        author_kind: "teammate",
        author_name: "Scout",
        author_id: "child-1",
      },
      { role: "tool", tool_call_id: "hidden", content: "not in the channel" },
    ]);
    assert.deepEqual(items, [
      { kind: "user", text: "Build the map" },
      { kind: "captain", text: "I'll send a scout.", options: [] },
      { kind: "teammate", id: "child-1", name: "Scout", text: "Working.", status: "working" },
    ]);
  });

  it("keeps the clock time on each post", () => {
    const items = channelItems([
      { role: "user", content: "Good evening", finishedAt: "2026-09-16T15:04:00Z" },
      {
        role: "assistant",
        content: "Good evening.",
        author_kind: "captain",
        finishedAt: "2026-09-16T15:04:12Z",
      },
    ]);
    assert.equal(items[0]?.at, "2026-09-16T15:04:00Z");
    assert.equal(items[1]?.at, "2026-09-16T15:04:12Z");
  });

  it("hides a repeated question and the tool attempts before the answer", () => {
    const items = channelItems([
      { role: "user", content: "Hey captain" },
      { role: "user", content: "Hey captain" },
      {
        role: "assistant",
        content: "I'll check the repo.",
        tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", tool_call_id: "1", content: "blocked" },
      { role: "assistant", content: "Git tools aren't available from this seat." },
      { role: "tool", tool_call_id: "2", content: "blocked" },
      { role: "assistant", content: "Shell and git tools are blocked here." },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "3", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", tool_call_id: "3", content: "package.json" },
      { role: "assistant", content: "**Open Support** is on `main`." },
    ]);
    assert.deepEqual(items, [
      { kind: "user", text: "Hey captain" },
      { kind: "captain", text: "**Open Support** is on `main`.", options: [] },
    ]);
  });

  it("puts options only on the unanswered captain question", () => {
    const items = channelItems([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "ask-1",
            name: "ask_user",
            arguments: JSON.stringify({ question: "Local or project?", options: ["Local", "Project"] }),
          },
        ],
      },
      { role: "assistant", content: "Local or project?", author_kind: "captain", author_name: "Captain" },
    ]);
    assert.deepEqual(items, [
      { kind: "captain", text: "Local or project?", options: ["Local", "Project"] },
    ]);
  });
});

describe("channelShell", () => {
  const scout = {
    kind: "teammate" as const,
    id: "child-1",
    name: "Scout",
    text: "Needs approval: npm test",
    status: "needs you" as const,
  };

  it("matches the wait to the teammate post", () => {
    const shell = channelShell([scout], [{ chatId: "child-1", command: "npm test" }]);
    assert.deepEqual(shell, { chatId: "child-1", command: "npm test" });
    assert.equal(shellOnRow(scout, shell), true);
    assert.equal(shellOnRow({ kind: "captain", text: "Wait", options: [] }, shell), false);
  });

  it("uses a child id when the approval post has not landed yet", () => {
    assert.deepEqual(channelShell([], [{ chatId: "child-1", command: "npm test" }], ["child-1"]), {
      chatId: "child-1",
      command: "npm test",
    });
  });
});

describe("teamMembers", () => {
  it("keeps only this captain's teammates, oldest first, with a role and a status", () => {
    const members = teamMembers(
      [
        {
          id: "builder-1",
          kind: "teammate",
          parent_id: "cap",
          title: "Builder",
          instructions: "role:builder",
          preview: "Done.",
          created_at: "2026-09-16T15:05:00Z",
        },
        { id: "other", kind: "teammate", parent_id: "someone-else", title: "Scout", instructions: "role:scout" },
        { id: "chat", kind: "chat", parent_id: "cap", title: "Not a member" },
        {
          id: "scout-1",
          kind: "teammate",
          parent_id: "cap",
          title: "Scout",
          instructions: "role:scout",
          preview: "Working.",
          model: "grok",
          created_at: "2026-09-16T15:04:00Z",
        },
      ],
      "cap",
      [
        { kind: "teammate", id: "scout-1", name: "Scout", text: "Working.", status: "working" },
        { kind: "teammate", id: "builder-1", name: "Builder", text: "Done.", status: "done" },
      ],
      new Set(["scout-1"]),
    );
    assert.deepEqual(
      members.map((member) => ({ id: member.id, role: member.role, status: member.status, model: member.model })),
      [
        { id: "scout-1", role: "scout", status: "working", model: "grok" },
        { id: "builder-1", role: "builder", status: "done", model: "" },
      ],
    );
  });

  it("keeps a blocked member blocked even while the turn is still running", () => {
    assert.equal(
      memberStatus(
        "scout-1",
        [{ kind: "teammate", id: "scout-1", name: "Scout", text: "Needs approval", status: "needs you" }],
        true,
      ),
      "needs you",
    );
  });

  it("shows a member from the channel before their chat is listed", () => {
    const members = teamMembers(
      [],
      "cap",
      [{ kind: "teammate", id: "scout-1", name: "Scout", text: "Working.", status: "working", at: "2026-09-16T15:04:00Z" }],
      new Set(["scout-1"]),
    );
    assert.equal(members.length, 1);
    assert.equal(members[0]?.role, "scout");
    assert.equal(members[0]?.status, "working");
    assert.equal(members[0]?.createdAt, "2026-09-16T15:04:00Z");
  });
});

describe("captainRemovalIds", () => {
  it("deletes teammates first, then the captain, once each", () => {
    assert.deepEqual(
      captainRemovalIds(
        [
          { id: "cap", kind: "captain" },
          { id: "scout-1", parent_id: "cap" },
          { id: "scout-1", parent_id: "cap" },
          { id: "other", parent_id: "else" },
          { id: "builder-1", parent_id: "cap" },
        ],
        "cap",
      ),
      ["scout-1", "builder-1", "cap"],
    );
    assert.deepEqual(captainRemovalIds([], "  "), []);
  });
});

describe("channelPost", () => {
  it("trims, collapses extra blank lines, and caps at 500 characters", () => {
    const body = `  hello\n\n\n\nthere  \n${"x".repeat(600)}`;
    const post = channelPost(body);
    assert.equal(post.startsWith("hello\n\nthere"), true);
    assert.equal(post.includes("\n\n\n"), false);
    assert.equal(post.length, 500);
  });
});
