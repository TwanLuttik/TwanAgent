import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  machineChoices,
  mergeSidebarBots,
  moveBlocked,
  sidebarBotHomes,
  taskIsRunning,
  withoutConversationIds,
  type DesktopBot,
} from "../bot-homes.ts";

const ada: DesktopBot = {
  id: "ada",
  title: "Ada",
  instructions: "Be brief.",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  home: "",
  home_name: "This Mac",
  tasks: [{ id: "task", project: "/work/orca", title: "Fix", status: "done" }],
};

describe("bot homes", () => {
  it("puts This Mac first and keeps a home that is not in the list", () => {
    assert.deepEqual(
      machineChoices([{ id: "box", name: "Build", ready: true }]).map((row) => row.name),
      ["This Mac", "Build"],
    );
    assert.equal(machineChoices([], { id: "gone", name: "Old box" })[0]?.name, "Old box");
  });

  it("treats a blank status as still running", () => {
    assert.equal(taskIsRunning(""), true);
    assert.equal(taskIsRunning("running"), true);
    assert.equal(taskIsRunning("done"), false);
    assert.equal(taskIsRunning("failed"), false);
    assert.equal(moveBlocked([{ status: "done" }, { status: "running" }]), true);
    assert.equal(moveBlocked([{ status: "done" }]), false);
  });

  it("labels a bot with its machine and does not repeat a lifted row", () => {
    const homes = sidebarBotHomes([
      ada,
      { ...ada, id: "bea", title: "Bea", home: "box", home_name: "Build", updated_at: "2026-02-01T00:00:00Z", tasks: [] },
      { ...ada, id: "old", archived: true },
    ]);
    assert.deepEqual(
      homes.map((row) => row.id),
      ["bea", "ada"],
    );
    assert.equal(homes[0]?.project, "Build");
    assert.equal(homes[1]?.project, "This Mac");
    assert.equal(homes[1]?.path, "");
    const legacy = [{ id: "ada", title: "Ada", path: "/work/orca", project: "Orca", mark: "" as const }];
    assert.deepEqual(
      mergeSidebarBots(homes, [...legacy, { id: "kept", title: "Kept", path: "/work/notes", project: "Notes", mark: "" }]).map(
        (row) => row.id,
      ),
      ["bea", "ada", "kept"],
    );
  });

  it("drops a lifted bot and leaves its task row", () => {
    const groups = withoutConversationIds(
      [{ path: "/work", conversations: [{ id: "ada" }, { id: "task" }] }],
      ["ada"],
    );
    assert.deepEqual(
      groups[0]?.conversations.map((row) => row.id),
      ["task"],
    );
  });
});
