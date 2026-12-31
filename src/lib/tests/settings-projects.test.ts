import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activeLabel,
  approvedFolders,
  arrangeSettingsProjects,
  parentPath,
  settingsProjectLists,
  settingsProjectsByMachine,
  shortPath,
} from "../settings-projects.ts";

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

  it("counts worktree chats once and keeps the newest activity", () => {
    const { local } = settingsProjectLists(
      [{ name: "App", path: "/w/app", conversations: [{ id: "a", updated_at: "2026-01-01T00:00:00Z" }, { id: "b", archived: true }] }],
      {
        worktrees: () => ({ branches: ["fix"], chats: [{ id: "a" }, { id: "c", updated_at: "2026-01-02T00:00:00Z" }] }),
        running: (id) => id === "c",
      },
    );
    assert.equal(local[0]?.chats, 2);
    assert.equal(local[0]?.archived, 1);
    assert.equal(local[0]?.running, 1);
    assert.equal(local[0]?.activeAt, Date.parse("2026-01-02T00:00:00Z"));
    assert.deepEqual(local[0]?.worktrees, ["fix"]);
  });
});

describe("arrangeSettingsProjects", () => {
  const at = (day: number) => ({ updated_at: `2026-01-0${day}T00:00:00Z` });
  const { local } = settingsProjectLists([
    { name: "alpha", path: "/w/alpha", conversations: [at(1), at(2), at(3)] },
    { name: "beta", path: "/w/beta", conversations: [at(5)] },
    { name: "gamma", path: "/w/gamma" },
  ]);
  const names = (items: ReturnType<typeof arrangeSettingsProjects>) => items.map((item) => `${item.depth}:${item.row.name}`);

  it("sorts by activity, name, or chat count", () => {
    assert.deepEqual(names(arrangeSettingsProjects(local)), ["0:beta", "0:alpha", "0:gamma"]);
    assert.deepEqual(names(arrangeSettingsProjects(local, { sort: "name" })), ["0:alpha", "0:beta", "0:gamma"]);
    assert.deepEqual(names(arrangeSettingsProjects(local, { sort: "chats" })), ["0:alpha", "0:beta", "0:gamma"]);
  });

  it("puts favorites first", () => {
    assert.equal(arrangeSettingsProjects(local, { favorites: ["/w/gamma"] })[0]?.row.name, "gamma");
  });

  it("nests group members and keeps the group above a matching member", () => {
    const groups = [{ path: "/w/gamma", name: "gamma", members: [{ path: "/w/beta", alias: "b", name: "beta" }] }];
    assert.deepEqual(names(arrangeSettingsProjects(local, { groups })), ["0:gamma", "1:beta", "0:alpha"]);
    const found = arrangeSettingsProjects(local, { groups, query: "bet" });
    assert.deepEqual(names(found), ["0:gamma", "1:beta"]);
    assert.equal(found[0]?.members, 1);
    assert.equal(found[1]?.group, "/w/gamma");
  });

  it("still lists a member whose group is gone", () => {
    const groups = [{ path: "/w/gone", name: "gone", members: [{ path: "/w/beta", alias: "b", name: "beta" }] }];
    assert.equal(arrangeSettingsProjects(local, { groups }).length, 3);
  });

  it("sections cloud projects by machine and finds them by machine name", () => {
    const cloud = (name: string, machineName: string) => ({ name, path: `/m/${name}`, remote: true, server: { machineName } });
    const rows = settingsProjectLists([cloud("a", "one"), cloud("b", "two"), cloud("c", "one")]).cloud;
    const sections = settingsProjectsByMachine(arrangeSettingsProjects(rows, { sort: "name" }));
    assert.deepEqual(sections.map((s) => [s.machine, s.items.length]), [["one", 2], ["two", 1]]);
    assert.deepEqual(names(arrangeSettingsProjects(rows, { query: "two" })), ["0:b"]);
  });
});

describe("approvedFolders", () => {
  const { local } = settingsProjectLists([{ name: "Site", path: "/code/site" }]);
  const folders = ["/code/site", "/code/notes", "/root/app", "/rootless/x"];

  it("separates folders inside the projects folder", () => {
    const { added, managed } = approvedFolders(folders, local, "/root/");
    assert.deepEqual(added.map((f) => [f.name, Boolean(f.project)]), [["notes", false], ["Site", true], ["x", false]]);
    assert.deepEqual(managed.map((f) => f.path), ["/root/app"]);
  });

  it("filters by name and treats every folder as added without a root", () => {
    assert.deepEqual(approvedFolders(folders, local, "", "app").added.map((f) => f.path), ["/root/app"]);
  });
});

describe("settings labels", () => {
  it("shortens home paths", () => {
    assert.equal(shortPath("/Users/me/code"), "~/code");
    assert.equal(shortPath("/srv/code"), "/srv/code");
    assert.equal(parentPath("/home/me/code/app/"), "~/code");
    assert.equal(parentPath("/app"), "/");
  });

  it("words the last activity", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    assert.equal(activeLabel(0, now), "");
    assert.equal(activeLabel(now, now), "Just now");
    assert.equal(activeLabel(now - 7_200_000, now), "2h ago");
  });
});
