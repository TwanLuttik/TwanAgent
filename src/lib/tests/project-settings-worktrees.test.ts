import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GitWorktree } from "../tauri.ts";
import { settingsWorktreeRemove, settingsWorktreeRows } from "../project-settings-worktrees.ts";

function tree(path: string, branch: string | null, main = false, extra: Partial<GitWorktree> = {}): GitWorktree {
  return {
    path,
    head: "abc",
    branch,
    bare: false,
    detached: branch == null,
    main,
    ...extra,
  };
}

const main = tree("/work/billing", "main", true);
const login = tree("/work/billing-worktrees/feat-login", "feat/login");
const notes = tree("/work/billing-worktrees/notes", null);

describe("project settings worktrees", () => {
  it("lists the main checkout first and only lets linked checkouts be deleted", () => {
    const rows = settingsWorktreeRows([login, notes, main]);
    assert.deepEqual(
      rows.map((row) => ({ label: row.label, main: row.main, deletable: row.deletable })),
      [
        { label: "main", main: true, deletable: false },
        { label: "detached", main: false, deletable: true },
        { label: "feat/login", main: false, deletable: true },
      ],
    );
    assert.equal(rows[1]?.folder, "notes");
    assert.equal(rows[2]?.folder, "feat-login");
  });

  it("skips a bare checkout", () => {
    const rows = settingsWorktreeRows([main, tree("/work/billing.git", null, false, { bare: true, detached: false })]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.main, true);
  });

  it("removes a linked checkout through the main folder", () => {
    const plan = settingsWorktreeRemove([main, login], login.path, "/work/billing");
    assert.deepEqual(plan, { owner: "/work/billing", path: login.path, switchTo: null });
  });

  it("switches to the main folder before removing the open checkout", () => {
    const plan = settingsWorktreeRemove([main, login], login.path, login.path);
    assert.deepEqual(plan, { owner: "/work/billing", path: login.path, switchTo: "/work/billing" });
  });

  it("refuses the main checkout", () => {
    assert.equal(settingsWorktreeRemove([main, login], main.path, main.path), null);
  });
});
