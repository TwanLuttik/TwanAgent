import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SidebarThread } from "../all-projects.ts";
import { initialsOptions, railInitials, railOrder, railProjects, railStatus, railSummary } from "../sidebar-rail.ts";

const thread = (id: string, path: string): SidebarThread => ({ id, title: id, path, project: "", branch: "", updatedAt: "", preview: "", model: "", modelsUsed: [], server: "" });

describe("sidebar rail", () => {
  it("builds readable initials", () => {
    assert.equal(initialsOptions("example-project")[0], "Ep");
    assert.equal(initialsOptions("opensupport")[0], "Op");
    assert.equal(initialsOptions("myApp")[0], "Ma");
    assert.equal(initialsOptions("Test3")[0], "T3");
    assert.equal(initialsOptions("---")[0], "?");
    assert.equal(initialsOptions("x")[0], "X");
  });

  it("keeps initials unique", () => {
    assert.deepEqual(railInitials(["alpha", "alpha", "alfa"]), ["Al", "Ap", "Af"]);
  });

  it("files worktree and member chats under their project", () => {
    const projects = ["api", "web", "team", "ops"].map((name) => ({ name, path: `/w/${name}` }));
    const groups = [{ name: "team", path: "/w/team", members: [{ path: "/w/web", alias: "web" }] }];
    const result = railProjects(
      projects,
      groups as never,
      [thread("1", "/t/fix"), thread("2", "/w/web"), thread("3", "/w/team")],
      [[{ path: "/w/api", main: true }, { path: "/t/fix" }]],
      ["/w/ops"],
    );
    assert.deepEqual(result.map((p) => p.name), ["ops", "api", "team"]);
    assert.deepEqual(result.map((p) => p.threads.map((t) => t.id)), [[], ["1"], ["2", "3"]]);
    assert.equal(result[0].favorite, true);
    assert.equal(result[2].group, true);
  });

  it("puts activity first and describes it", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const running = { c: {} };
    const unseen = new Set(["b", "c"]);
    assert.deepEqual(railOrder(rows, running, unseen).map((r) => r.id), ["c", "b", "a"]);
    assert.equal(railSummary(3, railStatus(rows, running, unseen)), "1 running · 1 new reply");
    assert.equal(railSummary(1, { running: 0, unseen: 0 }), "1 chat");
    assert.equal(railSummary(0, { running: 0, unseen: 0 }), "No chats yet");
  });
});
