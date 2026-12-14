import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settingsProjectLists } from "../settings-projects.ts";

describe("settings project lists", () => {
  it("keeps local folders and cloud mounts apart", () => {
    const lists = settingsProjectLists([
      { name: "Home", path: "/Users/me/Home", conversations: [{}, { kind: "bot" }] },
      {
        name: "Billing",
        path: "/Users/me/.twanagent/mounts/billing",
        remote: true,
        server: { machineName: "Build", remotePath: "/srv/billing" },
        conversations: [{}, { archived: true }, { kind: "subagent" }],
      },
    ]);
    assert.deepEqual(
      lists.local.map((row) => [row.name, row.chats, row.machine]),
      [["Home", 1, ""]],
    );
    assert.deepEqual(
      lists.cloud.map((row) => [row.name, row.machine, row.remotePath, row.chats]),
      [["Billing", "Build", "/srv/billing", 1]],
    );
  });

  it("drops a blank path and a second copy of the same folder", () => {
    const lists = settingsProjectLists([
      { name: "", path: " " },
      { name: "A", path: "/Work/App" },
      { name: "Again", path: "/work/app/" },
    ]);
    assert.equal(lists.local.length, 1);
    assert.equal(lists.local[0]?.name, "A");
    assert.equal(lists.cloud.length, 0);
  });
});
