import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { githubLink, githubPull } from "../github-link.ts";

describe("github links", () => {
  it("reads a pull request, including a tab on that request", () => {
    assert.deepEqual(githubPull("https://github.com/TwanLuttik/TwanAgent/pull/12"), {
      kind: "pull",
      owner: "TwanLuttik",
      repo: "TwanAgent",
      number: 12,
      url: "https://github.com/TwanLuttik/TwanAgent/pull/12",
    });
    assert.equal(
      githubPull("https://github.com/TwanLuttik/TwanAgent/pull/12/files?diff=split#section")?.number,
      12,
    );
    assert.equal(githubPull("http://www.github.com/a/b.js/pull/3/")?.repo, "b.js");
  });

  it("keeps other GitHub pages as pages", () => {
    assert.deepEqual(githubLink("https://github.com/TwanLuttik/TwanAgent"), {
      kind: "page",
      url: "https://github.com/TwanLuttik/TwanAgent",
    });
    assert.equal(githubLink("https://github.com/TwanLuttik/TwanAgent/issues/4")?.kind, "page");
    assert.equal(githubPull("https://github.com/TwanLuttik/TwanAgent/issues/4"), null);
  });

  it("ignores anything that is not github.com", () => {
    assert.equal(githubLink("https://gitlab.com/a/b/pull/1"), null);
    assert.equal(githubLink("https://gist.github.com/a/1"), null);
    assert.equal(githubLink("not a url"), null);
    assert.equal(githubPull("https://github.com/a/b/pull/0"), null);
    assert.equal(githubLink("https://github.com/a/b/pull/nope")?.kind, "page");
  });
});
