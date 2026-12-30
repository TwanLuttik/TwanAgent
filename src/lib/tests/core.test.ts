import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMPACTION_EVENT_TEXT, isCompactionEvent, isCompactionSummary } from "../compact.ts";
import {
  activityFromToolCall,
  conversationActivityLabel,
  conversationTitleFrom,
  lastChatLine,
  latestAssistantPreview,
  moveById,
  filterProjectRows,
  folderActionEnabled,
  folderActionHint,
  folderClickAction,
  folderEnterTarget,
  folderFocusFromQuery,
  folderName,
  isExistingProjectName,
  gitChangeForPath,
  gitChangeMap,
  gitChangeTotals,
  gitChangesTree,
  gitFolderHasChanges,
  gitLineStats,
  isLiveToolTrail,
  mergeProjectRows,
  normalizeGitPath,
  pathWithSlash,
  looksLikeGitUrl,
  looksLikePath,
  needsShellConfirm,
  parseToolArgs,
  preferredFolderAction,
  repoNameFromUrl,
  sanitizeProjectName,
  toApiMessages,
  toolFileChange,
  toolSummary,
  foldToolTrailRows,
  toolDetail,
  webSearchResultSites,
  siteHost,
  toolTrailFileChanges,
  toolTrailSummary,
  toolTrailTypeCountText,
  toolTrailTypeCounts,
  toolTrailKind,
  toolTrailParts,
  sidebarActivityIcon,
  sidebarActivityText,
  toolTrailTypeIcon,
  transcriptItems,
  liveTranscriptItems,
  splitLiveTranscript,
  messageIndexForEnd,
  groupTranscriptTurns,
  backfillFinishedAt,
  replyModelId,
  stampLatestTurnModel,
  stampMissingReplyModels,
  visibleReplyModel,
  stampTurnDuration,
  systemPrompt,
  withSystem,
  worktreeCheckoutFor,
  type ChatMessage,
  type GitDecorChange,
} from "../core.ts";

describe("folderName", () => {
  it("uses the last path segment", () => {
    assert.equal(folderName("/Users/me/project"), "project");
    assert.equal(folderName("C:\\src\\app\\"), "app");
  });
});

describe("project rows", () => {
  it("puts recents first and drops duplicates", () => {
    const rows = mergeProjectRows(
      [
        { name: "demo", path: "/app/projects/demo" },
        { name: "other", path: "/app/projects/other" },
      ],
      ["/Users/me/code", "/app/projects/demo/"],
    );
    assert.deepEqual(
      rows.map((r) => r.path),
      ["/Users/me/code", "/app/projects/demo", "/app/projects/other"],
    );
    assert.equal(rows[0].name, "code");
  });

  it("filters by name or path", () => {
    const rows = [
      { name: "workspace", path: "/src/workspace" },
      { name: "notes", path: "/Users/me/notes" },
    ];
    assert.equal(filterProjectRows(rows, "WORK").length, 1);
    assert.equal(filterProjectRows(rows, "users/me").length, 1);
    assert.equal(filterProjectRows(rows, "").length, 2);
  });
});

describe("conversationTitleFrom", () => {
  it("uses the first user message", () => {
    const messages: ChatMessage[] = [
      { role: "assistant", content: "hi" },
      { role: "user", content: "  Fix the login bug  " },
    ];
    assert.equal(conversationTitleFrom(messages), "Fix the login bug");
  });

  it("truncates long titles", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "x".repeat(80) }];
    const title = conversationTitleFrom(messages);
    assert.ok(title.endsWith("…"));
    assert.ok(title.length <= 43);
  });

  it("uses the image name when the first user message has no text", () => {
    const title = conversationTitleFrom([
      {
        role: "user",
        content: "  ",
        images: [
          {
            id: "img-1",
            path: "/tmp/a.jpg",
            name: "login.png",
            mime: "image/png",
            width: 10,
            height: 10,
            resized: false,
          },
        ],
      },
    ]);
    assert.equal(title, "login.png");
  });
});

describe("moveById", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("moves an item to another index", () => {
    assert.deepEqual(moveById(rows, "a", "c").map((r) => r.id), ["b", "c", "a"]);
    assert.deepEqual(moveById(rows, "c", "a").map((r) => r.id), ["c", "a", "b"]);
  });

  it("ignores unknown or identical ids", () => {
    assert.equal(moveById(rows, "a", "a"), rows);
    assert.equal(moveById(rows, "missing", "a"), rows);
  });
});

describe("conversation activity", () => {
  it("labels a quiet turn as Thinking…", () => {
    assert.equal(conversationActivityLabel(null), "Thinking…");
    assert.equal(conversationActivityLabel({ kind: "thinking" }), "Thinking…");
  });

  it("labels an in-flight edit as Editing <file>", () => {
    assert.deepEqual(
      activityFromToolCall({ id: "1", name: "edit_file", arguments: '{"path":"src/lib/core.ts"}' }),
      { kind: "editing", path: "src/lib/core.ts" },
    );
    assert.deepEqual(
      activityFromToolCall({ id: "2", name: "write_file", arguments: '{"path":"src/new.ts"}' }),
      { kind: "editing", path: "src/new.ts" },
    );
    assert.equal(
      conversationActivityLabel({ kind: "editing", path: "src/lib/core.ts" }),
      "Editing core.ts",
    );
  });

  it("labels the current tool call", () => {
    assert.deepEqual(
      activityFromToolCall({ id: "3", name: "read_file", arguments: '{"path":"src/main.tsx"}' }),
      { kind: "tool", label: "Read src/main.tsx" },
    );
    assert.deepEqual(
      activityFromToolCall({
        id: "4",
        name: "read_file",
        arguments: '{"path":"src/app.ts","offset":10,"limit":51}',
      }),
      { kind: "tool", label: "Read src/app.ts (10 - 60)" },
    );
    assert.equal(conversationActivityLabel({ kind: "tool", label: "Read src/main.tsx" }), "Read src/main.tsx");
  });
});

describe("lastChatLine", () => {
  it("uses the latest user or assistant text and skips a blank tool row", () => {
    assert.equal(
      lastChatLine([
        { role: "user", content: "What can you see in this folder?" },
        { role: "assistant", content: "I can see a README\nand a src directory." },
        { role: "tool", content: "ok" },
      ]),
      "I can see a README and a src directory.",
    );
    assert.equal(lastChatLine([{ role: "user", content: "   " }]), "");
  });
});

describe("latestAssistantPreview", () => {
  it("prefers the live stream, then the last assistant text", () => {
    assert.equal(
      latestAssistantPreview([{ role: "assistant", content: "older" }], "  New token  "),
      "New token",
    );
    assert.equal(
      latestAssistantPreview([
        { role: "assistant", content: "first" },
        { role: "tool", content: "ok" },
        { role: "assistant", content: "final answer" },
      ]),
      "final answer",
    );
  });

  it("falls back to the latest tool or Working…", () => {
    assert.equal(latestAssistantPreview([{ role: "user", content: "go" }], "", ["Read a.rs"]), "Read a.rs");
    assert.equal(latestAssistantPreview([]), "Working…");
  });
});

describe("parseToolArgs", () => {
  it("parses objects and falls back on junk", () => {
    assert.deepEqual(parseToolArgs('{"path":"a.rs"}'), { path: "a.rs" });
    assert.deepEqual(parseToolArgs("not-json"), {});
  });
});

describe("tool helpers", () => {
  it("labels tools and flags shell confirms", () => {
    assert.equal(needsShellConfirm("run_command"), true);
    assert.equal(needsShellConfirm("read_file"), false);
    assert.equal(toolSummary("run_command", { command: "cargo test" }), "Run cargo test");
    assert.equal(
      toolSummary("run_command", { command: "npm test", description: "Run membership UI tests" }),
      "Run membership UI tests",
    );
    assert.equal(toolSummary("read_file", { path: "src/lib.rs" }), "Read src/lib.rs");
    assert.equal(
      toolSummary("read_file", { path: "src/app.ts", offset: 10, limit: 51 }),
      "Read src/app.ts (10 - 60)",
    );
    assert.equal(
      toolSummary("read_file", { path: "src/app.ts", offset: "10", limit: "51" }),
      "Read src/app.ts (10 - 60)",
    );
    assert.equal(toolSummary("read_file", { path: "src/app.ts", offset: 10 }), "Read src/app.ts (10+)");
    assert.equal(
      toolDetail({
        id: "r",
        name: "read_file",
        arguments: '{"path":"src/app.ts","offset":10,"limit":51}',
      }),
      "src/app.ts (10 - 60)",
    );
    assert.equal(toolSummary("grep", { pattern: "answer" }), "Search answer");
    assert.equal(toolSummary("glob", { pattern: "**/*.ts" }), "Find **/*.ts");
    assert.equal(
      toolDetail({ id: "g", name: "grep", arguments: '{"pattern":"answer","path":"src","glob":"*.rs"}' }),
      "answer *.rs src",
    );
    assert.equal(toolSummary("edit_file", { path: "src/lib.rs" }), "Edit lib.rs");
    assert.equal(toolSummary("spawn_subagent", { description: "Find parser" }), "Subagent: Find parser");
    assert.equal(toolSummary("web_search", { query: "  rust 2024 edition  " }), "Web search: rust 2024 edition");
    assert.equal(toolSummary("web_search", { search_term: "cargo features" }), "Web search: cargo features");
    assert.equal(toolSummary("web_search", {}), "Web search");
    assert.equal(
      toolDetail({
        id: "s",
        name: "web_search",
        arguments: JSON.stringify({ query: "donuts", allowed_domains: ["https://www.seriouseats.com/x"] }),
      }),
      "seriouseats.com",
    );
    assert.equal(toolSummary("todo_write", { todos: [{ id: "a", content: "Read", status: "pending" }] }), "Updated todos");
    assert.equal(toolSummary("load_skill", { name: "brainstorming" }), "Skill brainstorming");
    assert.equal(toolSummary("load_skill", { name: "  use-railway  " }), "Skill use-railway");
    assert.equal(toolSummary("load_skill", {}), "Skill");
    assert.equal(toolSummary("list_chats", {}), "Chats");
    assert.equal(toolSummary("list_chats", { alias: "api" }), "Chats in api");
    assert.equal(toolSummary("read_chat", { alias: "api", id: "c1" }), "Chat api c1");
    assert.equal(toolSummary("create_chat", { alias: "api" }), "Create chat api");
    assert.equal(toolSummary("create_chat", { project: "billing" }), "Create chat billing");
    assert.equal(toolSummary("send_prompt", { id: "c1" }), "Prompt c1");
    assert.equal(toolSummary("send_prompt", { alias: "api", id: "c1" }), "Prompt api c1");
    assert.equal(toolSummary("send_prompt", {}), "Prompt");
    assert.equal(toolSummary("mcp__linear__list_issues", { team: "App" }), "MCP linear list_issues");
    assert.equal(
      toolDetail({ id: "sk", name: "load_skill", arguments: '{"name":"brainstorming"}' }),
      "brainstorming",
    );
    assert.equal(
      toolDetail({
        id: "m",
        name: "mcp__linear__list_issues",
        arguments: JSON.stringify({ team: "App", limit: 5 }),
      }),
      "team: App\nlimit: 5",
    );
  });

  it("keeps todo_write out of the tool trail", () => {
    const items = transcriptItems([
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "1",
            name: "todo_write",
            arguments: JSON.stringify({
              todos: [{ id: "a", content: "Read", status: "in_progress" }],
            }),
          },
          { id: "2", name: "read_file", arguments: '{"path":"src/lib.rs"}' },
        ],
      },
    ]);
    assert.deepEqual(items, [
      { kind: "user", content: "fix it" },
      { kind: "tools", labels: ["Read src/lib.rs"], files: [], details: [null], commands: ["src/lib.rs"], callIds: ["2"] },
    ]);
  });

  it("hides tool results and groups consecutive tool calls", () => {
    const items = transcriptItems([
      { role: "user", content: "fix the bug" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"src/lib.rs"}' }],
      },
      { role: "tool", tool_call_id: "1", content: "fn main() {}" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "2", name: "edit_file", arguments: '{"path":"src/lib.rs"}' }],
      },
      { role: "tool", tool_call_id: "2", content: "Edited src/lib.rs" },
      { role: "assistant", content: "Updated the file." },
    ]);
    assert.deepEqual(items, [
      { kind: "user", content: "fix the bug" },
      {
        kind: "tools",
        labels: ["Read src/lib.rs", "Edit lib.rs"],
        files: [{ path: "src/lib.rs", name: "lib.rs", additions: 0, deletions: 0, added: [], removed: [] }],
        details: [
          null,
          { path: "src/lib.rs", name: "lib.rs", additions: 0, deletions: 0, added: [], removed: [] },
        ],
        commands: ["src/lib.rs", ""],
        callIds: ["1", "2"],
      },
      { kind: "assistant", content: "Updated the file." },
    ]);
  });

  it("keeps an edit's added and removed lines on the tool row", () => {
    const items = transcriptItems([
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "1",
            name: "edit_file",
            arguments: JSON.stringify({
              path: "src/app.ts",
              old_string: "one",
              new_string: "one\ntwo",
            }),
          },
        ],
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.details[0], {
      path: "src/app.ts",
      name: "app.ts",
      additions: 2,
      deletions: 1,
      added: ["one", "two"],
      removed: ["one"],
    });
  });

  it("shows a saved compaction notice and does not send it to the model", () => {
    const notice = { role: "system" as const, content: COMPACTION_EVENT_TEXT };
    assert.equal(isCompactionEvent(notice), true);
    const items = transcriptItems([
      { role: "user", content: "older" },
      { role: "assistant", content: "done" },
      notice,
      { role: "user", content: "continue" },
    ]);
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "assistant", "compaction", "user"],
    );
    const out = toApiMessages([notice, { role: "user", content: "continue" }]);
    assert.deepEqual(out, [{ role: "user", content: "continue" }]);
  });

  it("keeps a failed continuation visible in the transcript", () => {
    const items = transcriptItems([
      { role: "user", content: "scaffold the app" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"index.html"}' }],
      },
      { role: "tool", tool_call_id: "1", content: "<html>" },
      { role: "assistant", content: "Couldn't continue: xAI error 503: unavailable" },
    ]);
    assert.equal(items[items.length - 1]?.kind, "error");
  });

  it("hangs a browser screenshot under the tool row", () => {
    const images = [
      {
        id: "shot-1",
        path: "/tmp/example.com.png",
        name: "example.com.png",
        mime: "image/png",
        width: 1280,
        height: 800,
        resized: false,
      },
    ];
    const items = transcriptItems([
      { role: "user", content: "look at the homepage" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "shot",
            name: "browser_screenshot",
            arguments: '{"url":"https://example.com"}',
          },
        ],
      },
      { role: "tool", tool_call_id: "shot", content: "Captured https://example.com (1280×800).", images },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Web example.com"]);
    assert.deepEqual(tools.commands, ["https://example.com"]);
    assert.deepEqual(tools.shots, images);
    assert.equal(toolTrailTypeIcon(toolTrailKind("Web example.com")), "globe");
  });

  it("keeps user images on the transcript item", () => {
    const images = [
      {
        id: "img-1",
        path: "/tmp/a.jpg",
        name: "a.jpg",
        mime: "image/jpeg",
        width: 10,
        height: 10,
        resized: false,
      },
    ];
    const items = transcriptItems([{ role: "user", content: "see this", images }]);
    assert.deepEqual(items[0], { kind: "user", content: "see this", images });
  });

  it("keeps thinking between tool rounds instead of folding them together", () => {
    const items = transcriptItems([
      { role: "user", content: "check membership" },
      {
        role: "assistant",
        content: "I'll start with the UI tests.",
        reasoning: "The banner bug is probably in the membership page.",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"src/a.ts"}' }],
      },
      { role: "tool", tool_call_id: "1", content: "..." },
      {
        role: "assistant",
        content: "",
        reasoning: "The join rule is in the API.",
        tool_calls: [
          { id: "2", name: "read_file", arguments: '{"path":"src/b.ts"}' },
          { id: "3", name: "read_file", arguments: '{"path":"src/c.ts"}' },
          { id: "4", name: "read_file", arguments: '{"path":"src/d.ts"}' },
        ],
      },
      { role: "tool", tool_call_id: "2", content: "..." },
      { role: "assistant", content: "The join rule is members only." },
    ]);
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "thinking", "assistant", "tools", "thinking", "tools", "assistant"],
    );
    assert.equal(items[1]?.kind === "thinking" && items[1].content, "The banner bug is probably in the membership page.");
    assert.equal(items[4]?.kind === "thinking" && items[4].content, "The join rule is in the API.");
    assert.deepEqual(foldToolTrailRows(items[3]?.kind === "tools" ? items[3].labels : []), [
      { label: "Read src/a.ts", change: null, detail: "" },
    ]);
    assert.deepEqual(foldToolTrailRows(items[5]?.kind === "tools" ? items[5].labels : []), [
      { label: "Read src/b.ts", change: null, detail: "" },
      { label: "Read src/c.ts", change: null, detail: "" },
      { label: "Read src/d.ts", change: null, detail: "" },
    ]);
  });

  it("folds tool lines the way the CLI list does", () => {
    assert.deepEqual(
      foldToolTrailRows([
        "Run membership UI tests and typecheck Next",
        "Run membership CTA and feed time tests",
        "Read src/a.ts",
        "Run membership tests with bracket-safe globs",
        "Read src/b.ts",
        "Read src/c.ts",
        "Read src/d.ts",
      ]),
      [
        { label: "Run membership UI tests and typecheck Next", change: null, detail: "" },
        { label: "Run membership CTA and feed time tests", change: null, detail: "" },
        { label: "Read src/a.ts", change: null, detail: "" },
        { label: "Run membership tests with bracket-safe globs", change: null, detail: "" },
        { label: "Read src/b.ts", change: null, detail: "" },
        { label: "Read src/c.ts", change: null, detail: "" },
        { label: "Read src/d.ts", change: null, detail: "" },
      ],
    );
    assert.deepEqual(foldToolTrailRows(["List .", "List src"]), [
      { label: "List 2 directories", change: null, detail: "" },
    ]);
    assert.deepEqual(foldToolTrailRows(["Search answer", "Search parse"], [], ["answer src", "parse"]), [
      { label: "Search 2 times · answer, parse", change: null, detail: "answer src\nparse" },
    ]);
    assert.deepEqual(foldToolTrailRows(["Search custody"], [], ["custody src"]), [
      { label: "Search custody", change: null, detail: "custody src" },
    ]);
    assert.deepEqual(foldToolTrailRows(["Search custody", "Search custody", "Search parse"]), [
      { label: "Search 3 times · custody, parse", change: null, detail: "" },
    ]);
  });

  it("shows the websites a finished search actually cited", () => {
    assert.equal(siteHost("https://www.seriouseats.com/donuts"), "seriouseats.com");
    assert.deepEqual(
      webSearchResultSites("Sources:\n[1] Guide — https://www.seriouseats.com/donuts\n[2] https://kingarthur.com/recipes"),
      ["seriouseats.com", "kingarthur.com"],
    );
    const items = transcriptItems([
      { role: "user", content: "donuts" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "s1", name: "web_search", arguments: '{"query":"donuts"}' }],
      },
      {
        role: "tool",
        tool_call_id: "s1",
        content: 'Web search results for: "donuts"\n\nGlazed.\n\nSources:\n[1] Guide — https://www.seriouseats.com/donuts\n[2] https://www.kingarthur.com/recipes',
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Web search: donuts"]);
    assert.deepEqual(tools.commands, ["seriouseats.com\nkingarthur.com"]);
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands), [
      { label: "Web search: donuts", change: null, detail: "seriouseats.com\nkingarthur.com" },
    ]);
  });

  it("names a loaded skill and opens onto the instructions", () => {
    const body = "---\nname: brainstorming\n---\n\nThink before coding.";
    const items = transcriptItems([
      { role: "user", content: "plan this" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "sk1", name: "load_skill", arguments: '{"name":"brainstorming"}' }],
      },
      { role: "tool", tool_call_id: "sk1", content: body },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Skill brainstorming"]);
    assert.deepEqual(tools.commands, [body]);
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands), [
      { label: "Skill brainstorming", change: null, detail: body },
    ]);
    assert.equal(toolTrailTypeIcon(toolTrailKind("Skill brainstorming")), "book");
    assert.deepEqual(toolTrailParts("Skill brainstorming"), { verb: "Skill", detail: "brainstorming" });
  });

  it("shows the chats a group list returned, and the title of a chat that was read", () => {
    const listed = "test2\tc1\tLogin fix\t2026-02-02T00:00:00Z\ntest3\tc2\tHome page\t2026-03-03T00:00:00Z";
    const read = "test2 c1\nLogin fix\nupdated 2026-02-02T00:00:00Z\n\nuser:\nthe token check failed\n";
    const items = transcriptItems([
      { role: "user", content: "what did we decide" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "lc", name: "list_chats", arguments: "{}" },
          { id: "rc", name: "read_chat", arguments: '{"alias":"test2","id":"c1"}' },
        ],
      },
      { role: "tool", tool_call_id: "lc", content: listed },
      { role: "tool", tool_call_id: "rc", content: read },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Chats test2 Login fix, test3 Home page", "Chat test2 Login fix"]);
    assert.deepEqual(tools.commands[0], "test2  c1  Login fix\ntest3  c2  Home page");
    assert.match(tools.commands[1] ?? "", /the token check failed/);
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands).map((row) => row.label), [
      "Chats test2 Login fix, test3 Home page",
      "Chat test2 Login fix",
    ]);
    assert.deepEqual(toolTrailParts("Chats test2 Login fix, test3 Home page"), {
      verb: "Chats",
      detail: "test2 Login fix, test3 Home page",
    });
    const empty = transcriptItems([
      { role: "user", content: "any chats" },
      { role: "assistant", content: "", tool_calls: [{ id: "none", name: "list_chats", arguments: "{}" }] },
      { role: "tool", tool_call_id: "none", content: "No chats." },
    ]);
    const none = empty.find((item) => item.kind === "tools");
    assert.equal(none?.kind, "tools");
    if (none?.kind !== "tools") return;
    assert.deepEqual(none.labels, ["Chats"]);
    assert.deepEqual(none.commands, ["No chats."]);
  });

  it("names a chat created in a member project", () => {
    const items = transcriptItems([
      { role: "user", content: "hand this off" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "cc",
            name: "create_chat",
            arguments: JSON.stringify({ alias: "test3", title: "Handoff", message: "Continue the rally game." }),
          },
        ],
      },
      { role: "tool", tool_call_id: "cc", content: "test3\tabc\tHandoff" },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Create test3 Handoff"]);
    assert.equal(tools.commands[0], "Continue the rally game.");
    assert.equal(toolTrailTypeIcon(toolTrailKind("Create test3 Handoff")), "plus");
  });

  it("names an MCP call and keeps its arguments so the row can open", () => {
    const items = transcriptItems([
      { role: "user", content: "issues" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "m1",
            name: "mcp__linear__list_issues",
            arguments: JSON.stringify({ team: "App" }),
          },
        ],
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["MCP linear list_issues"]);
    assert.deepEqual(tools.commands, ["team: App"]);
    assert.equal(toolTrailTypeIcon("MCP"), "cable.connector");
    assert.deepEqual(toolTrailParts("MCP linear list_issues"), {
      verb: "MCP",
      detail: "linear list_issues",
    });
  });

  it("keeps the shell command so a row can expand to it", () => {
    const items = transcriptItems([
      { role: "user", content: "find the server" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "1",
            name: "run_command",
            arguments: JSON.stringify({
              command: "lsof -nP -iTCP:3000 -sTCP:LISTEN",
              description: "Find the Next dev server process",
            }),
          },
        ],
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Run Find the Next dev server process"]);
    assert.deepEqual(tools.commands, ["lsof -nP -iTCP:3000 -sTCP:LISTEN"]);
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands), [
      {
        label: "Run Find the Next dev server process",
        change: null,
        detail: "lsof -nP -iTCP:3000 -sTCP:LISTEN",
      },
    ]);
    assert.equal(
      toolDetail({
        id: "1",
        name: "run_command",
        arguments: '{"command":"cat .next/dev/lock","description":"Read Next lock file"}',
      }),
      "cat .next/dev/lock",
    );
  });

  it("keeps paths for a folded read so the row can expand to them", () => {
    const items = transcriptItems([
      { role: "user", content: "read these" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "1", name: "read_file", arguments: '{"path":"src/a.ts"}' },
          { id: "2", name: "read_file", arguments: '{"path":"src/b.ts"}' },
        ],
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands), [
      { label: "Read src/a.ts", change: null, detail: "src/a.ts" },
      { label: "Read src/b.ts", change: null, detail: "src/b.ts" },
    ]);
  });

  it("shows the line range a read asked for", () => {
    const items = transcriptItems([
      { role: "user", content: "read a slice" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "1",
            name: "read_file",
            arguments: '{"path":"src/app.ts","offset":10,"limit":51}',
          },
        ],
      },
    ]);
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Read src/app.ts (10 - 60)"]);
    assert.deepEqual(tools.commands, ["src/app.ts (10 - 60)"]);
    assert.deepEqual(foldToolTrailRows(tools.labels, tools.details, tools.commands), [
      { label: "Read src/app.ts (10 - 60)", change: null, detail: "src/app.ts (10 - 60)" },
    ]);
  });

  it("nests identical ranged reads and keeps a whole-file read separate", () => {
    assert.deepEqual(
      foldToolTrailRows(
        ["Read src/app.ts (10 - 60)", "Read src/app.ts (10 - 60)"],
        [null, null],
        ["src/app.ts (10 - 60)", "src/app.ts (10 - 60)"],
      ),
      [
        {
          label: "Read app.ts ×2",
          change: null,
          detail: "",
          children: [
            { label: "Read src/app.ts (10 - 60)", change: null, detail: "src/app.ts (10 - 60)" },
            { label: "Read src/app.ts (10 - 60)", change: null, detail: "src/app.ts (10 - 60)" },
          ],
        },
      ],
    );
    assert.deepEqual(
      foldToolTrailRows(
        ["Read src/app.ts", "Read src/app.ts (10 - 60)"],
        [null, null],
        ["src/app.ts", "src/app.ts (10 - 60)"],
      ),
      [
        { label: "Read src/app.ts", change: null, detail: "src/app.ts" },
        { label: "Read src/app.ts (10 - 60)", change: null, detail: "src/app.ts (10 - 60)" },
      ],
    );
  });

  it("keeps a single edit's line counts on that row", () => {
    const edit = {
      path: "src/app.ts",
      name: "app.ts",
      additions: 1,
      deletions: 1,
      added: ["two"],
      removed: ["one"],
    };
    assert.deepEqual(foldToolTrailRows(["Edit app.ts"], [edit], [""]), [
      { label: "Edit app.ts", change: edit, detail: "" },
    ]);
  });

  it("nests repeated reads and edits of one file under that file", () => {
    const edit = {
      path: "src/app.ts",
      name: "app.ts",
      additions: 1,
      deletions: 1,
      added: ["two"],
      removed: ["one"],
    };
    assert.deepEqual(
      foldToolTrailRows(
        ["Read src/app.ts", "Read src/app.ts", "Read src/other.ts"],
        [null, null, null],
        ["src/app.ts", "src/app.ts", "src/other.ts"],
      ),
      [
        {
          label: "Read app.ts ×2",
          change: null,
          detail: "",
          children: [
            { label: "Read src/app.ts", change: null, detail: "src/app.ts" },
            { label: "Read src/app.ts", change: null, detail: "src/app.ts" },
          ],
        },
        { label: "Read src/other.ts", change: null, detail: "src/other.ts" },
      ],
    );
    assert.deepEqual(
      foldToolTrailRows(
        ["Edit app.ts", "Write app.ts"],
        [edit, { ...edit, deletions: 0, removed: [] }],
        ["", ""],
      ),
      [
        {
          label: "Edit app.ts ×2",
          change: { ...edit, additions: 2, deletions: 1, added: ["two", "two"], removed: ["one"] },
          detail: "",
          children: [
            { label: "Edit app.ts", change: edit, detail: "" },
            { label: "Write app.ts", change: { ...edit, deletions: 0, removed: [] }, detail: "" },
          ],
        },
      ],
    );
  });

  it("keeps a live thought under earlier tool rounds", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "check membership" },
        {
          role: "assistant",
          content: "",
          reasoning: "Look at the page first.",
          tool_calls: [{ id: "1", name: "run_command", arguments: '{"command":"npm test","description":"Run membership UI tests"}' }],
        },
      ],
      "",
      [],
      "The API still needs a check.",
    );
    assert.deepEqual(
      items.map((item) => (item.kind === "thinking" ? item.content : item.kind)),
      ["user", "Look at the page first.", "tools", "The API still needs a check."],
    );
    const live = items[3];
    assert.equal(live?.kind === "thinking" && live.live, true);
  });

  it("keeps an in-progress thought after calls that are already running", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "check the scene" },
        { role: "assistant", content: "The taper is fine." },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", name: "run_command", arguments: '{"command":"npm test","description":"Run the taper check"}' }],
        },
      ],
      "",
      [
        { label: "Read main.js", change: null },
        { label: "Search noise", change: null },
      ],
      "test coverage:\n- No test for noise.",
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "assistant", "tools", "thinking"],
    );
    const tools = items.find((item) => item.kind === "tools");
    assert.deepEqual(tools?.kind === "tools" ? tools.labels : [], ["Run the taper check", "Read main.js", "Search noise"]);
    const thought = items.at(-1);
    assert.equal(thought?.kind === "thinking" && thought.live, true);
    assert.equal(thought?.kind === "thinking" && thought.content, "test coverage:\n- No test for noise.");
  });

  it("does not send reasoning back to the model", () => {
    const out = toApiMessages([
      {
        role: "assistant",
        content: "Done.",
        reasoning: "private thought",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
    ]);
    assert.equal("reasoning" in (out[0] ?? {}), false);
    assert.equal(out[0]?.content, "Done.");
  });

  it("sends signed Claude thinking blocks back unchanged", () => {
    const thinking = [
      { type: "thinking" as const, thinking: "Look first.", signature: "sig-1" },
      { type: "redacted_thinking" as const, data: "opaque" },
    ];
    const out = toApiMessages([
      {
        role: "assistant",
        content: "Done.",
        reasoning: "Look first.",
        thinking,
        tool_calls: [{ id: "toolu_1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
    ]);
    assert.equal("reasoning" in (out[0] ?? {}), false);
    assert.deepEqual(out[0]?.thinking, thinking);
    assert.equal(out[0]?.tool_calls?.[0]?.id, "toolu_1");
  });

  it("sends OpenAI reasoning items back unchanged and drops the visible summary", () => {
    const reasoning_items = [{ type: "reasoning", id: "rs_1", encrypted_content: "enc", summary: [] }];
    const out = toApiMessages([
      {
        role: "assistant",
        content: "Done.",
        reasoning: "Look first.",
        reasoning_items,
      },
    ]);
    assert.equal("reasoning" in (out[0] ?? {}), false);
    assert.deepEqual(out[0]?.reasoning_items, reasoning_items);
  });

  it("keeps committed tool calls above newly streaming text", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "How can we run this in demo mode" },
        {
          role: "assistant",
          content: "I'll check how the app starts.",
          tool_calls: [
            { id: "1", name: "read_file", arguments: '{"path":"telegram_bot.py"}' },
            { id: "2", name: "read_file", arguments: '{"path":"airtable_client.py"}' },
          ],
        },
        { role: "tool", tool_call_id: "1", content: "..." },
        { role: "tool", tool_call_id: "2", content: "..." },
      ],
      "There is **no demo mode** in the repo.",
      ["Read telegram_bot.py", "Read airtable_client.py"],
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "assistant", "tools", "assistant"],
    );
    assert.equal(items[1].kind === "assistant" && items[1].content, "I'll check how the app starts.");
    assert.deepEqual(items[2].kind === "tools" ? items[2].labels : [], [
      "Read telegram_bot.py",
      "Read airtable_client.py",
    ]);
    assert.equal(
      items[3].kind === "assistant" && items[3].content,
      "There is **no demo mode** in the repo.",
    );
  });

  it("does not repeat a stream that was just committed", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "I'll check." },
      ],
      "I'll check.",
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "assistant"],
    );
  });

  it("puts in-progress tools after the current stream when nothing is committed yet", () => {
    const items = liveTranscriptItems(
      [{ role: "user", content: "How can we run this in demo mode" }],
      "I'll check how the app starts.",
      ["Read telegram_bot.py"],
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      ["user", "assistant", "tools"],
    );
  });

  it("keeps an in-progress edit's added and removed lines", () => {
    const items = liveTranscriptItems(
      [{ role: "user", content: "fix it" }],
      "",
      [
        {
          label: "Edit src/app.ts",
          change: {
            path: "src/app.ts",
            name: "app.ts",
            additions: 2,
            deletions: 1,
            added: ["one", "two"],
            removed: ["one"],
          },
        },
      ],
    );
    const tools = items.find((item) => item.kind === "tools");
    assert.equal(tools?.kind, "tools");
    if (tools?.kind !== "tools") return;
    assert.deepEqual(tools.labels, ["Edit src/app.ts"]);
    assert.deepEqual(tools.details[0]?.added, ["one", "two"]);
    assert.deepEqual(tools.details[0]?.removed, ["one"]);
  });
});

describe("reply models stay on the turn that wrote them", () => {
  it("stamps only the latest turn and leaves an earlier model alone", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "from grok" },
      { role: "user", content: "second" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "assistant", content: "from claude", model: "claude-sonnet-4-6" },
    ];
    const stamped = stampLatestTurnModel(messages, "grok-4.7");
    assert.equal(stamped[1]?.model, undefined);
    assert.equal(stamped[3]?.model, "grok-4.7");
    assert.equal(stamped[4]?.model, "claude-sonnet-4-6");
    assert.equal(stampLatestTurnModel(stamped, "grok-4.7"), stamped);
    const items = transcriptItems(stamped);
    const replies = items.filter((item) => item.kind === "assistant");
    assert.equal(replies[0]?.kind === "assistant" && replies[0].model, undefined);
    assert.equal(replies[1]?.kind === "assistant" && replies[1].model, "claude-sonnet-4-6");
  });

  it("freezes every unlabeled reply when the composer changes", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "old" },
      { role: "user", content: "second" },
      { role: "assistant", content: "also old" },
      { role: "assistant", content: "already switched", model: "gpt-6.1-sol" },
    ];
    const frozen = stampMissingReplyModels(messages, "claude-sonnet-4-6");
    assert.equal(frozen[1]?.model, "claude-sonnet-4-6");
    assert.equal(frozen[3]?.model, "claude-sonnet-4-6");
    assert.equal(frozen[4]?.model, "gpt-6.1-sol");
    assert.equal(frozen[0]?.model, undefined);
    assert.equal(stampMissingReplyModels(frozen, "grok-4.7"), frozen);
    assert.equal(replyModelId(frozen[1]?.model, "grok-4.7"), "claude-sonnet-4-6");
    assert.equal(replyModelId("", "grok-4.7"), "grok-4.7");
    assert.equal(replyModelId(undefined, " grok-4.6 "), "grok-4.6");
  });

  it("keeps a finished reply on its stored model when the composer changes", () => {
    assert.equal(visibleReplyModel("grok-4.7", "claude-haiku-4-5", false), "grok-4.7");
    assert.equal(visibleReplyModel("", "grok-4.7", false), "grok-4.7");
    assert.equal(visibleReplyModel("grok-4.7", "claude-haiku-4-5", true), "grok-4.7");
  });

  it("keeps a streaming reply on the model already stored for that turn", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "Looking.", model: "claude-sonnet-4-6" },
    ];
    const live = liveTranscriptItems(messages, "Still Claude.");
    const replies = live.filter((item) => item.kind === "assistant");
    assert.equal(replies.at(-1)?.kind === "assistant" && replies.at(-1)?.model, "claude-sonnet-4-6");
  });
});

describe("stampTurnDuration", () => {
  it("marks the final reply and leaves tool steps alone", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "assistant", content: "Done." },
    ];
    const stamped = stampTurnDuration(messages, 12_400, "2026-09-16T15:04:00Z");
    assert.equal(stamped[2]?.durationMs, 12_400);
    assert.equal(stamped[2]?.finishedAt, "2026-09-16T15:04:00Z");
    assert.equal(stamped[1]?.durationMs, undefined);
    assert.equal(stamped[1]?.finishedAt, undefined);
    const items = transcriptItems(stamped);
    const reply = items.find((item) => item.kind === "assistant");
    assert.equal(reply?.kind === "assistant" && reply.durationMs, 12_400);
    assert.equal(reply?.kind === "assistant" && reply.finishedAt, "2026-09-16T15:04:00Z");
    assert.equal(stampTurnDuration(stamped, 12_400, "2026-09-16T15:04:00Z"), stamped);
  });

  it("still marks a turn that ends on tool calls", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "I'll look through the project.",
        tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", tool_call_id: "1", content: "ok" },
    ];
    const stamped = stampTurnDuration(messages, 4_000, "2026-09-16T15:04:00Z");
    assert.equal(stamped[1]?.finishedAt, "2026-09-16T15:04:00Z");
    assert.equal(stamped[1]?.durationMs, 4_000);
    const items = transcriptItems(stamped);
    const tools = items.find((item) => item.kind === "tools");
    const preface = items.find((item) => item.kind === "assistant");
    assert.equal(preface?.kind === "assistant" && preface.finishedAt, undefined);
    assert.equal(tools?.kind === "tools" && tools.finishedAt, "2026-09-16T15:04:00Z");
    assert.equal(tools?.kind === "tools" && tools.durationMs, 4_000);
  });

  it("does not put the finish time on an intermediate tool reply", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "Looking.",
        tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", tool_call_id: "1", content: "ok" },
      { role: "assistant", content: "Done." },
    ];
    const stamped = stampTurnDuration(messages, 800, "2026-09-16T15:04:00Z");
    assert.equal(stamped[1]?.finishedAt, undefined);
    assert.equal(stamped[3]?.finishedAt, "2026-09-16T15:04:00Z");
    const items = transcriptItems(stamped);
    const first = items.find((item) => item.kind === "assistant");
    const last = items.filter((item) => item.kind === "assistant").at(-1);
    assert.equal(first?.kind === "assistant" && first.finishedAt, undefined);
    assert.equal(last?.kind === "assistant" && last.finishedAt, "2026-09-16T15:04:00Z");
  });
});

describe("backfillFinishedAt", () => {
  it("pairs each model step with the next usage record, including tool rounds", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "tool", tool_call_id: "1", content: "ok" },
      { role: "assistant", content: "Done." },
      { role: "user", content: "again" },
      { role: "assistant", content: "Also done.", durationMs: 400 },
    ];
    const filled = backfillFinishedAt(messages, [
      { at: "2026-09-16T15:01:00Z", durationMs: 900 },
      { at: "2026-09-16T15:04:00Z", durationMs: 12_400 },
      { at: "2026-09-16T16:00:00Z", durationMs: 800 },
    ]);
    assert.equal(filled[1]?.finishedAt, undefined);
    assert.equal(filled[3]?.finishedAt, "2026-09-16T15:04:00Z");
    assert.equal(filled[3]?.durationMs, 12_400);
    assert.equal(filled[5]?.finishedAt, "2026-09-16T16:00:00Z");
    assert.equal(filled[5]?.durationMs, 400);
    assert.equal(backfillFinishedAt(filled, [{ at: "2026-09-16T15:04:00Z" }]), filled);
  });

  it("leaves replies alone when there is no usage history", () => {
    const messages: ChatMessage[] = [{ role: "assistant", content: "Done." }];
    assert.equal(backfillFinishedAt(messages, []), messages);
    assert.equal(backfillFinishedAt(messages, [{ at: "not-a-date" }]), messages);
  });
});

describe("messageIndexForEnd", () => {
  it("keeps the whole turn that holds the last rows and skips older ones", () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "user", content: `u${i}` }, { role: "assistant", content: `a${i}` });
    }
    assert.equal(messageIndexForEnd(messages, 2), 10);
    assert.equal(messages[messageIndexForEnd(messages, 2)]?.content, "u5");
    assert.equal(messageIndexForEnd(messages, 100), 0);
    const end = splitLiveTranscript(messages, "", [], "", 2);
    const full = splitLiveTranscript(messages, "", [], "");
    assert.equal(end.moreAbove, true);
    assert.equal(end.tail[0]?.kind === "user" && end.tail[0].content, "u5");
    assert.equal(full.tail[0]?.kind === "user" && full.tail[0].content, "u5");
    const wider = splitLiveTranscript(messages, "", [], "", 4);
    assert.equal(wider.tail[0], end.tail[0]);
    assert.equal(wider.settled.at(-1)?.user?.content, "u4");
  });
});

describe("splitLiveTranscript", () => {
  it("keeps finished turns out of the streaming tail", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "done" },
      { role: "user", content: "second" },
    ];
    const split = splitLiveTranscript(messages, "still typing", []);
    assert.equal(split.settled.length, 1);
    assert.equal(split.settled[0]?.user?.content, "first");
    assert.equal(split.tail[0]?.kind === "user" && split.tail[0].content, "second");
    const streamed = split.tail.at(-1);
    assert.equal(streamed?.kind, "assistant");
    assert.equal(streamed?.kind === "assistant" && streamed.content, "still typing");
    const again = splitLiveTranscript(messages, "still typing more", []);
    assert.equal(again.settled.length, 1);
    assert.equal(again.settled[0]?.user?.content, "first");
    assert.equal(again.settled[0]?.rest[0]?.kind === "assistant" && again.settled[0].rest[0].content, "done");
  });

  it("returns the same settled turns when only the stream changes", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "done", reasoning: "thought it through" },
      { role: "user", content: "second" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", tool_call_id: "1", content: "..." },
    ];
    const first = splitLiveTranscript(messages, "", [], "thought it through");
    const next = splitLiveTranscript(
      messages,
      "partially done",
      [{ label: "Read b.ts", change: null }],
      "new thought",
    );
    assert.equal(next.settled, first.settled);
    assert.equal(next.settled[0], first.settled[0]);
    assert.equal(next.settled[0]?.user?.content, "first");
    assert.equal(next.settled[0]?.rest[0]?.kind, "thinking");
    assert.deepEqual(next.settled, first.settled);
    assert.ok(next.tail.length > first.tail.length);
    assert.deepEqual(
      next.tail.map((item) => item.kind),
      ["user", "tools", "thinking", "assistant"],
    );
    const assistant = next.tail.find((item) => item.kind === "assistant");
    assert.equal(assistant?.kind === "assistant" && assistant.content, "partially done");
    const liveToolsItem = next.tail.find((item) => item.kind === "tools");
    assert.equal(liveToolsItem?.kind, "tools");
    if (liveToolsItem?.kind === "tools") assert.deepEqual(liveToolsItem.labels, ["Read a.ts", "Read b.ts"]);
    const thought = next.tail.find((item) => item.kind === "thinking");
    assert.equal(thought?.kind === "thinking" && thought.live, true);
    const replay = liveTranscriptItems(
      messages,
      "partially done",
      [{ label: "Read b.ts", change: null }],
      "new thought",
    );
    assert.deepEqual(replay.slice(replay.length - next.tail.length), next.tail);
    assert.deepEqual(first.settled, splitLiveTranscript(messages, "x", []).settled);
  });

  it("merges pending live tools into a trailing tools item without duplicating committed ones", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "look" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
    ];
    const split = splitLiveTranscript(messages, "", [
      "Read a.ts",
      {
        label: "Edit src/app.ts",
        change: {
          path: "src/app.ts",
          name: "app.ts",
          additions: 1,
          deletions: 0,
          added: ["x"],
          removed: [],
        },
      },
    ]);
    assert.deepEqual(split.settled, []);
    const tools = split.tail.filter((item) => item.kind === "tools");
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.kind, "tools");
    if (tools[0]?.kind !== "tools") return;
    assert.deepEqual(tools[0].labels, ["Read a.ts", "Edit src/app.ts"]);
    assert.equal(tools[0].details[1]?.path, "src/app.ts");
    const again = splitLiveTranscript(messages, "now writing", []);
    assert.equal(again.settled, split.settled);
    assert.deepEqual(
      again.tail.map((item) => item.kind),
      ["user", "tools", "assistant"],
    );
    const committed = again.tail.find((item) => item.kind === "tools");
    assert.equal(committed?.kind === "tools" && committed.labels.length, 1);
  });
});

describe("groupTranscriptTurns", () => {
  it("returns no turns for an empty transcript", () => {
    assert.deepEqual(groupTranscriptTurns([]), []);
  });

  it("groups a user message with the following reply and tools", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "fix the scroll" },
        { role: "assistant", content: "Looking." },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", name: "read_file", arguments: '{"path":"a.ts"}' }],
        },
        { role: "tool", tool_call_id: "1", content: "..." },
        { role: "assistant", content: "Done." },
      ],
      "",
    );
    const turns = groupTranscriptTurns(items);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.user?.content, "fix the scroll");
    assert.deepEqual(
      turns[0]?.rest.map((item) => item.kind),
      ["assistant", "tools", "assistant"],
    );
  });

  it("starts a new turn on each later user message", () => {
    const turns = groupTranscriptTurns(
      transcriptItems([
        { role: "user", content: "first" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "second" },
        { role: "assistant", content: "also ok" },
      ]),
    );
    assert.equal(turns.length, 2);
    assert.equal(turns[0]?.user?.content, "first");
    assert.equal(turns[1]?.user?.content, "second");
    assert.equal(turns[1]?.rest[0]?.kind === "assistant" && turns[1].rest[0].content, "also ok");
  });

  it("keeps a leading assistant reply in a turn without a user bubble", () => {
    const turns = groupTranscriptTurns([
      { kind: "assistant", content: "hello" },
      { kind: "user", content: "hi" },
    ]);
    assert.equal(turns.length, 2);
    assert.equal(turns[0]?.user, undefined);
    assert.equal(turns[0]?.rest[0]?.kind === "assistant" && turns[0].rest[0].content, "hello");
    assert.equal(turns[1]?.user?.content, "hi");
  });
});

describe("tool file changes", () => {
  it("counts written lines as additions", () => {
    assert.deepEqual(
      toolFileChange({
        id: "1",
        name: "write_file",
        arguments: JSON.stringify({ path: "src/main.ts", contents: "a\nb\nc" }),
      }),
      {
        path: "src/main.ts",
        name: "main.ts",
        additions: 3,
        deletions: 0,
        added: ["a", "b", "c"],
        removed: [],
      },
    );
  });

  it("counts an edit as added and removed lines", () => {
    assert.deepEqual(
      toolFileChange({
        id: "2",
        name: "edit_file",
        arguments: JSON.stringify({
          path: "src/app.ts",
          old_string: "one\ntwo",
          new_string: "one\ntwo\nthree",
        }),
      }),
      {
        path: "src/app.ts",
        name: "app.ts",
        additions: 3,
        deletions: 2,
        added: ["one", "two", "three"],
        removed: ["one", "two"],
      },
    );
  });

  it("ignores reads and merges writes to the same file", () => {
    assert.equal(
      toolFileChange({ id: "r", name: "read_file", arguments: '{"path":"a.ts"}' }),
      null,
    );
    assert.deepEqual(
      toolTrailFileChanges([
        { id: "1", name: "write_file", arguments: '{"path":"a.ts","contents":"x"}' },
        { id: "2", name: "edit_file", arguments: '{"path":"a.ts","old_string":"x","new_string":"x\\ny"}' },
        { id: "3", name: "write_file", arguments: '{"path":"b.ts","contents":"z"}' },
      ]),
      [
        {
          path: "a.ts",
          name: "a.ts",
          additions: 3,
          deletions: 1,
          added: ["x", "x", "y"],
          removed: ["x"],
        },
        { path: "b.ts", name: "b.ts", additions: 1, deletions: 0, added: ["z"], removed: [] },
      ],
    );
  });
});

describe("tool trail collapse", () => {
  it("summarizes a segment count", () => {
    assert.equal(toolTrailSummary(0), "");
    assert.equal(toolTrailSummary(1), "1 tool call");
    assert.equal(toolTrailSummary(24), "24 tool calls");
  });

  it("groups labels by tool type with ×counts in first-seen order", () => {
    assert.deepEqual(
      toolTrailTypeCounts(["Read a.ts", "Read b.ts", "List .", "Edit a.ts", "Read c.ts"]),
      [
        { type: "Read", count: 3 },
        { type: "List", count: 1 },
        { type: "Edit", count: 1 },
      ],
    );
    assert.equal(toolTrailTypeCountText("Read", 15), "Read ×15");
    assert.equal(toolTrailTypeIcon("Read"), "doc.text.magnifyingglass");
    assert.equal(toolTrailKind("Run cargo test"), "$");
    assert.deepEqual(toolTrailParts("Read src/views/main/AppSidebar.tsx (700 - 1099)"), {
      verb: "Read",
      detail: "src/views/main/AppSidebar.tsx (700 - 1099)",
    });
    assert.deepEqual(toolTrailParts("Search 2 times"), { verb: "Search", detail: "2 times" });
    assert.deepEqual(toolTrailParts("Find 1 pattern"), { verb: "Find", detail: "1 pattern" });
    assert.deepEqual(toolTrailParts("Run cargo test"), { verb: "Run", detail: "cargo test" });
    assert.deepEqual(toolTrailParts("Git status"), { verb: "Git status", detail: "" });
    assert.equal(toolTrailTypeIcon("$"), "terminal");
    assert.equal(toolTrailTypeIcon("Search"), "magnifyingglass");
    assert.equal(toolTrailTypeIcon("Find"), "magnifyingglass");
    assert.equal(toolTrailTypeIcon("$"), "terminal");
    assert.equal(toolTrailTypeIcon("Edit"), "pencil");
    assert.equal(toolTrailTypeIcon("List"), "folder");
    assert.equal(toolTrailTypeIcon("Subagent"), "person.2");
    assert.equal(toolTrailTypeIcon("Web"), "globe");
    assert.equal(toolTrailTypeIcon("Skill"), "book");
    assert.equal(toolTrailTypeIcon("Chat"), "messages");
    assert.equal(toolTrailTypeIcon("Chats"), "messages");
    assert.equal(toolTrailTypeIcon("MCP"), "cable.connector");
    assert.equal(toolTrailTypeIcon("Editing"), "pencil");
    assert.equal(sidebarActivityIcon("Read src/main.tsx"), "doc.text.magnifyingglass");
    assert.equal(sidebarActivityIcon("List src-tauri/service/src/model"), "folder");
    assert.equal(sidebarActivityIcon("Editing mod.rs"), "pencil");
    assert.equal(sidebarActivityIcon("Thinking…"), "brain");
    assert.equal(sidebarActivityIcon("The context readout in the prompt"), "arrow.turn.down.right");
    assert.equal(sidebarActivityText("Run Rewrite mis-slotted plate keys"), "Rewrite mis-slotted plate keys");
    assert.equal(sidebarActivityText("Read src/main.tsx"), "src/main.tsx");
    assert.equal(sidebarActivityText("Thinking…"), "Thinking…");
    assert.equal(sidebarActivityText("Git status"), "Git status");
    assert.equal(sidebarActivityText("The context readout in the prompt"), "The context readout in the prompt");
  });

  it("keeps special tool types intact when grouping", () => {
    assert.deepEqual(
      toolTrailTypeCounts([
        "$ cargo test",
        "Git status",
        "Subagent: Find parser",
        "Edit journey knowledge",
      ]),
      [
        { type: "$", count: 1 },
        { type: "Git status", count: 1 },
        { type: "Subagent", count: 1 },
        { type: "Edit journey knowledge", count: 1 },
      ],
    );
  });

  it("is live only for the current last tools segment while the turn is running", () => {
    const items = liveTranscriptItems(
      [{ role: "user", content: "inspect the repo" }],
      "",
      ["List .", "Read README.md", "Read package.json"],
    );
    assert.equal(isLiveToolTrail(items, 1, true), true);
    assert.equal(isLiveToolTrail(items, 1, false), false);
    assert.equal(isLiveToolTrail(items, 0, true), false);
  });

  it("collapses a tools segment once later text is past it", () => {
    const items = liveTranscriptItems(
      [
        { role: "user", content: "inspect the repo" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", name: "list_dir", arguments: '{"path":"."}' }],
        },
        { role: "tool", tool_call_id: "1", content: "..." },
      ],
      "Here is what I found.",
    );
    const toolsAt = items.findIndex((item) => item.kind === "tools");
    assert.equal(items[items.length - 1]?.kind, "assistant");
    assert.equal(isLiveToolTrail(items, toolsAt, true), false);
  });
});

describe("folder command helpers", () => {
  it("detects paths and git URLs", () => {
    assert.equal(looksLikePath("/Users/me/app"), true);
    assert.equal(looksLikePath("~/code"), true);
    assert.equal(looksLikePath("C:\\src\\app"), true);
    assert.equal(looksLikePath("my-app"), false);
    assert.equal(looksLikeGitUrl("https://github.com/acme/app.git"), true);
    assert.equal(looksLikeGitUrl("git@github.com:acme/app.git"), true);
    assert.equal(looksLikeGitUrl("file:///tmp/repo.git"), true);
    assert.equal(looksLikeGitUrl("github.com/acme/app"), false);
    assert.equal(looksLikeGitUrl("https://evil.com/x && rm -rf /"), false);
    assert.equal(looksLikeGitUrl("my-app"), false);
  });

  it("sanitizes project names and repo URLs", () => {
    assert.equal(sanitizeProjectName("My App"), "My-App");
    assert.equal(sanitizeProjectName("  cool_app.v2  "), "cool_app.v2");
    assert.equal(sanitizeProjectName("../etc"), null);
    assert.equal(sanitizeProjectName("foo/bar"), null);
    assert.equal(sanitizeProjectName("."), null);
    assert.equal(repoNameFromUrl("https://github.com/acme/widgets.git"), "widgets");
    assert.equal(repoNameFromUrl("git@github.com:acme/widgets.git"), "widgets");
    assert.equal(repoNameFromUrl("https://github.com/acme/widgets/"), "widgets");
  });

  it("picks the matching action from the query", () => {
    assert.equal(preferredFolderAction(""), "open");
    assert.equal(preferredFolderAction("~/src"), "open");
    assert.equal(preferredFolderAction("demo"), "create");
    assert.equal(preferredFolderAction("https://github.com/acme/app.git"), "clone");
    assert.equal(folderActionEnabled("create", ""), false);
    assert.equal(folderActionEnabled("clone", "demo"), false);
    assert.equal(folderActionEnabled("clone", "https://github.com/acme/app.git"), true);
    assert.equal(folderActionEnabled("open", ""), true);
    assert.match(folderActionHint("create", "demo"), /demo/);
    assert.match(folderActionHint("create", "demo"), /this Mac/);
    assert.match(folderActionHint("create", "demo", "Build"), /Build/);
    assert.match(folderActionHint("clone", "https://github.com/acme/app.git"), /app/);
    assert.match(folderActionHint("clone", "https://github.com/acme/app.git", "Build"), /Build/);
    assert.match(folderActionHint("create", "https://github.com/acme/app.git"), /Clone/);
    assert.equal(pathWithSlash("/projects"), "/projects/");
    assert.equal(pathWithSlash("/projects/"), "/projects/");
  });

  it("detects a project name that already exists", () => {
    const rows = [
      { name: "Demo-App", path: "/app/projects/Demo-App" },
      { name: "other", path: "/tmp/other" },
    ];
    assert.equal(isExistingProjectName("", rows), false);
    assert.equal(isExistingProjectName("fresh", rows), false);
    assert.equal(isExistingProjectName("Demo-App", rows), true);
    assert.equal(isExistingProjectName("demo-app", rows), true);
    assert.equal(isExistingProjectName("Demo App", rows), true);
  });

  it("keeps clone as the enter target when a git URL is in the field", () => {
    const url = "https://github.com/acme/app.git";
    assert.deepEqual(folderFocusFromQuery(url, 4, false), { kind: "action", id: "clone" });
    assert.deepEqual(folderEnterTarget(url, { kind: "action", id: "create" }), { kind: "clone" });
    assert.deepEqual(folderEnterTarget(url, { kind: "project", index: 0 }), { kind: "clone" });
    assert.equal(folderClickAction("create", url), "clone");
    assert.equal(folderClickAction("clone", url), "clone");
    assert.equal(folderClickAction("create", "fresh-app"), "create");
  });

  it("highlights a matching project for a name, and create when nothing matches", () => {
    assert.deepEqual(folderFocusFromQuery("demo", 2, false), { kind: "project", index: 0 });
    assert.deepEqual(folderFocusFromQuery("fresh-app", 0, false), { kind: "action", id: "create" });
    assert.deepEqual(folderEnterTarget("fresh-app", { kind: "action", id: "create" }), { kind: "create" });
    assert.deepEqual(folderEnterTarget("demo", { kind: "project", index: 1 }), { kind: "project", index: 1 });
  });
});

describe("git file decorations", () => {
  const rows: GitDecorChange[] = [
    { path: "src/lib.rs", status: "modified", staged: false, additions: 12, deletions: 3 },
    { path: "README.md", status: "untracked", staged: false, additions: 8, deletions: 0 },
    { path: "apps\\client\\App.tsx", status: "modified", staged: true, additions: 1, deletions: 1 },
  ];

  it("normalizes slashes and looks up a change by path", () => {
    assert.equal(normalizeGitPath("\\src\\lib.rs"), "src/lib.rs");
    const map = gitChangeMap(rows);
    assert.equal(gitChangeForPath(map, "src/lib.rs")?.additions, 12);
    assert.equal(gitChangeForPath(map, "apps/client/App.tsx")?.status, "modified");
    assert.equal(gitChangeForPath(map, "missing.rs"), undefined);
  });

  it("marks folders that contain a changed file", () => {
    const map = gitChangeMap(rows);
    assert.equal(gitFolderHasChanges(map, "src"), true);
    assert.equal(gitFolderHasChanges(map, "apps/client"), true);
    assert.equal(gitFolderHasChanges(map, "apps"), true);
    assert.equal(gitFolderHasChanges(map, "docs"), false);
    assert.equal(gitFolderHasChanges(map, ""), true);
  });

  it("sums additions and deletions across files", () => {
    assert.deepEqual(gitChangeTotals(rows), { additions: 21, deletions: 4 });
    assert.deepEqual(gitChangeTotals([]), { additions: 0, deletions: 0 });
  });

  it("treats missing counts as zero", () => {
    assert.deepEqual(gitLineStats(undefined), { additions: 0, deletions: 0 });
    assert.deepEqual(gitLineStats({ path: "a", status: "modified", staged: false }), {
      additions: 0,
      deletions: 0,
    });
    assert.deepEqual(gitLineStats(rows[0]), { additions: 12, deletions: 3 });
  });

  it("builds a nested tree from change paths", () => {
    const tree = gitChangesTree(rows);
    assert.deepEqual(
      tree.map((node) => node.kind === "dir" ? node.path : node.change.path),
      ["apps", "src", "README.md"],
    );
    const apps = tree[0];
    assert.equal(apps.kind, "dir");
    if (apps.kind !== "dir") return;
    assert.equal(apps.name, "apps");
    assert.equal(apps.children[0]?.kind, "dir");
    if (apps.children[0].kind !== "dir") return;
    assert.equal(apps.children[0].path, "apps/client");
    assert.equal(apps.children[0].children[0]?.kind, "file");
    if (apps.children[0].children[0].kind !== "file") return;
    assert.equal(apps.children[0].children[0].name, "App.tsx");
    assert.equal(apps.children[0].children[0].change.status, "modified");
  });

  it("keeps root files at the top level", () => {
    const tree = gitChangesTree([
      { path: "LICENSE", status: "added", staged: false },
      { path: "src\\dev.ts", status: "modified", staged: false },
    ]);
    assert.equal(tree[0]?.kind, "dir");
    assert.equal(tree[1]?.kind, "file");
    if (tree[1]?.kind !== "file") return;
    assert.equal(tree[1].name, "LICENSE");
    assert.equal(tree[1].change.path, "LICENSE");
  });
});

describe("toApiMessages", () => {
  it("nests tool calls under function for the chat API", () => {
    const out = toApiMessages([
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", name: "read_file", arguments: '{"path":"a.rs"}' }],
      },
      { role: "tool", tool_call_id: "call_1", content: "fn main() {}" },
    ]);
    assert.deepEqual(out[1], {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.rs"}' },
        },
      ],
    });
    assert.deepEqual(out[2], {
      role: "tool",
      tool_call_id: "call_1",
      content: "fn main() {}",
    });
  });

  it("sends a compaction summary as context and keeps it out of the workspace prompt", () => {
    const summary = {
      role: "system" as const,
      content:
        "Your conversation was summarized due to context constraints.\n<summary_content>\n<compaction_summary>\nFixed login.\n</compaction_summary>\n</summary_content>",
    };
    const out = toApiMessages([summary, { role: "user", content: "continue" }]);
    assert.equal(out[0]?.role, "user");
    assert.match(String(out[0]?.content), /Fixed login/);
    const withPrompt = withSystem("/tmp/app", [summary, { role: "user", content: "continue" }]);
    assert.match(String(withPrompt[0]?.content), /\/tmp\/app/);
    assert.equal(isCompactionSummary(withPrompt[1]), true);
    assert.equal(withPrompt[2]?.content, "continue");
  });

  it("drops a failed-turn notice so a retry does not send it back to the model", () => {
    const out = toApiMessages([
      { role: "user", content: "go" },
      { role: "assistant", content: "Couldn't continue: xAI error 503: unavailable", error: true },
    ]);
    assert.deepEqual(out, [{ role: "user", content: "go" }]);
  });

  it("sends user images as multimodal content parts", () => {
    const out = toApiMessages([
      {
        role: "user",
        content: "what is this",
        images: [
          {
            id: "img-1",
            path: "/tmp/a.jpg",
            name: "a.jpg",
            mime: "image/jpeg",
            width: 800,
            height: 600,
            resized: false,
            dataUrl: "data:image/jpeg;base64,abc",
          },
        ],
      },
    ]);
    assert.deepEqual(out[0], {
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,abc" } },
      ],
    });
  });

  it("replaces an inline image token with the full path and still sends the picture", () => {
    const out = toApiMessages([
      {
        role: "user",
        content: "what is wrong in [shot.png] here",
        images: [
          {
            id: "img-1",
            path: "/tmp/a.jpg",
            name: "shot.png",
            mime: "image/jpeg",
            width: 800,
            height: 600,
            resized: false,
            dataUrl: "data:image/jpeg;base64,abc",
          },
        ],
      },
    ]);
    assert.deepEqual(out[0]?.content, [
      { type: "text", text: "what is wrong in /tmp/a.jpg here" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,abc" } },
    ]);
  });

  it("keeps a non-image file on the sidecar instead of sending it as a picture", () => {
    const out = toApiMessages([
      {
        role: "user",
        content: "read [notes.md]",
        images: [
          {
            id: "file-1",
            path: "/tmp/attachments/inbox/file-1.md",
            name: "notes.md",
            mime: "text/plain",
            width: 0,
            height: 0,
            resized: false,
            kind: "file",
            bytes: 12,
          },
        ],
      },
    ]);
    assert.deepEqual(out[0]?.content, [
      { type: "text", text: "read /tmp/attachments/inbox/file-1.md" },
    ]);
    assert.equal(out[0]?.images?.[0]?.kind, "file");
    assert.equal(JSON.stringify(out[0]?.content).includes("image_url"), false);
  });
});

describe("withSystem", () => {
  it("injects a workspace system prompt and drops old ones", () => {
    const out = withSystem("/tmp/app", [
      { role: "system", content: "old" },
      { role: "user", content: "hi" },
    ]);
    assert.equal(out[0].role, "system");
    assert.match(String(out[0].content), /\/tmp\/app/);
    assert.match(String(out[0].content), /require the user to approve/);
    assert.equal(out.length, 2);
    assert.equal(out[1].role, "user");
  });

  it("describes the selected permission mode", () => {
    assert.match(String(systemPrompt("/tmp/app", "approve-all").content), /without asking/);
    assert.match(String(systemPrompt("/tmp/app", "read-only").content), /Read-only/);
    assert.match(String(systemPrompt("/tmp/app", "ask").content), /Prefer edit_file/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask").content), /todo_write/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask").content), /call grep for contents/);
    assert.match(String(systemPrompt("/tmp/app", "ask", undefined, undefined, undefined, undefined, "grok-4.6", "Plan mode is Active.").content), /Plan mode is Active/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask").content), /Plan mode is/);
    assert.match(String(systemPrompt("/tmp/app", "ask").content), /You are a coding agent in TwanAgent/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask").content), /Only Grok is available/);
    assert.match(String(systemPrompt("/tmp/app", "ask", undefined, undefined, undefined, undefined, "grok-4.6").content), /You are Grok \(grok-4\.6\), a coding agent/);
    assert.match(String(systemPrompt("/tmp/app", "ask", undefined, undefined, undefined, undefined, "claude-haiku-4-5").content), /You are Claude \(claude-haiku-4-5\), a coding agent/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask", undefined, undefined, undefined, undefined, "claude-haiku-4-5").content), /You are Grok/);
  });

  it("describes only the linked checkout, not the main one", () => {
    const rows = [
      { path: "/work/billing", branch: "main", main: true },
      { path: "/work/billing-worktrees/feat-login", branch: "feat/login", main: false },
    ];
    assert.equal(worktreeCheckoutFor("/work/billing", rows), null);
    assert.deepEqual(worktreeCheckoutFor("/work/billing-worktrees/feat-login", rows), {
      name: "feat-login",
      branch: "feat/login",
      mainName: "billing",
    });
    assert.equal(worktreeCheckoutFor("/work/other", rows), null);
  });

  it("names a linked worktree and stays quiet on the main checkout", () => {
    const linked = systemPrompt("/tmp/app", "ask", undefined, undefined, undefined, null, undefined, undefined, {
      name: "feat-login",
      branch: "feat/login",
      mainName: "billing",
    });
    assert.match(String(linked.content), /worktree feat-login on branch feat\/login/);
    assert.match(String(linked.content), /main checkout is billing/);
    assert.doesNotMatch(String(linked.content), /\/tmp\/billing/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app").content), /worktree /);
  });

  it("tells the model a remote workspace runs commands on the server", () => {
    const prompt = systemPrompt("/tmp/mounts/billing", "ask", undefined, undefined, undefined, {
      machineName: "Build",
      remotePath: "/srv/billing",
    });
    assert.match(String(prompt.content), /Build/);
    assert.match(String(prompt.content), /\/srv\/billing/);
    assert.doesNotMatch(String(prompt.content), /ssh /);
    assert.doesNotMatch(String(systemPrompt("/tmp/app").content), /on Build/);
  });

  it("does not add journey notes to the system prompt", () => {
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask", "- brand is blue").content), /Journey knowledge:/);
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask", "- brand is blue").content), /update_journey_knowledge/);
  });

  it("mentions detected MCP servers and omits them when none exist", () => {
    const mcp = [
      {
        name: "github",
        source: ".cursor/mcp.json",
        sources: [".cursor/mcp.json"],
        transport: "stdio" as const,
        enabled: true,
        authed: false,
      },
    ];
    assert.match(
      String(systemPrompt("/tmp/app", "ask", undefined, mcp).content),
      /mcp__server__tool names\. Enabled: github\./,
    );
    assert.doesNotMatch(String(systemPrompt("/tmp/app", "ask").content), /MCP servers/);
    const custom = withSystem(
      "/tmp/app",
      [{ role: "user", content: "hi" }],
      { role: "system", content: "custom" },
      "ask",
      undefined,
      mcp,
    );
    assert.match(String(custom[0].content), /custom/);
    assert.match(String(custom[0].content), /Enabled: github\./);
  });

  it("mentions detected skills", () => {
    const skills = [
      {
        name: "commit",
        source: ".grok/skills/commit/SKILL.md",
        origin: "project" as const,
        description: "Commit.",
        enabled: true,
      },
    ];
    assert.match(String(systemPrompt("/tmp/app", "ask", undefined, undefined, skills).content), /commit/);
    const custom = withSystem(
      "/tmp/app",
      [{ role: "user", content: "hi" }],
      { role: "system", content: "custom" },
      "ask",
      undefined,
      undefined,
      skills,
    );
    assert.match(String(custom[0].content), /load_skill/);
    assert.match(String(custom[0].content), /commit \(Commit\.\)/);
  });
});
