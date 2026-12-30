import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gitChangesTree, type GitDecorChange } from "../git-changes.ts";
import { compactDiffCount, compactGitTree, gitTreeChanges, parseCommitShow, primarySync, splitGitPath, stageState } from "../git-pane.ts";

const row = (path: string, staged = false, unstaged = !staged): GitDecorChange => ({ path, status: "modified", staged, unstaged });

describe("git pane", () => {
  it("reports partial staging", () => {
    assert.equal(stageState([row("a")]), "none");
    assert.equal(stageState([row("a", true)]), "all");
    assert.equal(stageState([row("a", true, true)]), "some");
    assert.equal(stageState([row("a", true), row("b")]), "some");
    assert.equal(stageState([{ ...row("a", true), status: "untracked" }]), "some");
  });

  it("splits paths", () => {
    assert.deepEqual(splitGitPath("a/b/c.ts"), { dir: "a/b", name: "c.ts" });
    assert.deepEqual(splitGitPath("c.ts"), { dir: "", name: "c.ts" });
    assert.deepEqual(splitGitPath("a/dir/"), { dir: "a", name: "dir/" });
  });

  it("folds single-folder chains", () => {
    const tree = compactGitTree(gitChangesTree([row("src/lib/x/a.ts"), row("src/lib/x/b.ts")]));
    assert.equal(tree.length, 1);
    assert.equal(tree[0].name, "src/lib/x");
    assert.deepEqual(gitTreeChanges(tree[0]).map((r) => r.path), ["src/lib/x/a.ts", "src/lib/x/b.ts"]);
  });

  it("picks the sync step that is waiting", () => {
    const base = { upstream: "origin/main", ahead: 0, behind: 0, detached: false };
    assert.equal(primarySync(base).action, "fetch");
    assert.equal(primarySync({ ...base, ahead: 2 }).action, "push");
    assert.equal(primarySync({ ...base, ahead: 2, behind: 1 }).action, "pull");
    assert.equal(primarySync({ ...base, upstream: null }).action, "publish");
    assert.equal(primarySync({ ...base, upstream: null, detached: true }).action, "fetch");
    assert.equal(primarySync(null).action, "fetch");
  });

  it("reads a commit and its files", () => {
    const detail = parseCommitShow(
      [
        "commit 224b4b8cfdb2",
        "Author:     Dev <dev@example.com>",
        "AuthorDate: Tue Dec 29 20:15:25 2026 -0700",
        "",
        "    Subject",
        "    ",
        "    Body",
        "",
        "diff --git a/a b/c.sql b/a b/c.sql",
        "index 1..2 100644",
        "--- a/a b/c.sql",
        "+++ b/a b/c.sql",
        "@@ -1,2 +1,2 @@",
        " same",
        "--- old comment",
        "+++new",
        "\\ No newline at end of file",
        "diff --git a/new.txt b/new.txt",
        "new file mode 100644",
        "@@ -0,0 +1 @@",
        "+hi",
        "diff --git a/old b/moved",
        "rename from old",
        "rename to moved",
        "",
      ].join("\n"),
    );
    assert.ok(detail);
    assert.equal(detail.message, "Subject\n\nBody");
    assert.equal(detail.body, "Body");
    assert.deepEqual(
      detail.files.map((f) => [f.path, f.status, f.additions, f.deletions]),
      [["a b/c.sql", "modified", 1, 1], ["new.txt", "added", 1, 0], ["moved", "renamed", 0, 0]],
    );
    assert.equal(parseCommitShow("bad object"), null);
  });

  it("shortens large counts", () => {
    assert.deepEqual([950, 1000, 1240, 12_400, 2_500_000].map(compactDiffCount), ["950", "1k", "1.2k", "12k", "2.5m"]);
  });

  it("reads a merge", () => {
    const detail = parseCommitShow("commit abcdef1\nMerge: 1 2\n\n    Join\n\ndiff --cc a.ts\n@@@ -1,1 -1,1 +1,1 @@@\n++both\n");
    assert.ok(detail?.merge);
    assert.deepEqual(detail.files[0].lines[1], { kind: "add", text: "both" });
  });
});
