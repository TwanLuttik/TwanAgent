import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gitIgnoredSet, pathIsGitIgnored } from "../git-changes.ts";

describe("git ignored paths", () => {
  const ignored = gitIgnoredSet([".env.production", "skip/", "nested/dir"]);

  it("fades an ignored file and everything inside an ignored folder", () => {
    assert.equal(pathIsGitIgnored(ignored, ".env.production"), true);
    assert.equal(pathIsGitIgnored(ignored, "skip"), true);
    assert.equal(pathIsGitIgnored(ignored, "skip/secret.txt"), true);
    assert.equal(pathIsGitIgnored(ignored, "nested/dir/note.txt"), true);
  });

  it("leaves tracked and untracked files alone", () => {
    assert.equal(pathIsGitIgnored(ignored, "README.md"), false);
    assert.equal(pathIsGitIgnored(ignored, "kept.txt"), false);
    assert.equal(pathIsGitIgnored(ignored, "nested/other.txt"), false);
    assert.equal(pathIsGitIgnored(gitIgnoredSet([]), "skip/secret.txt"), false);
  });
});
