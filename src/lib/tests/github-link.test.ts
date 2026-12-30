import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { githubLink, githubPull, resolveGithubHref } from "../github-link.ts";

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

  it("reads the other spellings of a pull request link", () => {
    for (const raw of [
      "https://redirect.github.com/acme/app/pull/12",
      "github.com/acme/app/pull/12",
      "//github.com/acme/app/pull/12",
      "HTTPS://GitHub.com/acme/app/pull/12/changes#diff-1",
      "https://github.com/acme/app/pulls/12",
      "https://api.github.com/repos/acme/app/pulls/12",
    ]) {
      assert.equal(githubPull(raw)?.url, "https://github.com/acme/app/pull/12", raw);
    }
    assert.equal(githubPull("https://github.com/acme/.github/pull/3")?.repo, ".github");
    assert.deepEqual(githubLink("https://redirect.github.com/acme/app/issues/4"), {
      kind: "page",
      url: "https://github.com/acme/app/issues/4",
    });
    assert.equal(githubPull("https://github.com/acme/app/pull/12.diff"), null);
    assert.equal(githubPull("https://github.com/acme/app/pull/new/feature"), null);
    assert.equal(githubLink("https://api.github.com/repos/acme/app"), null);
    assert.equal(githubPull("https://github.com/.acme/app/pull/1"), null);
  });

  it("resolves relative links against the page they were written on", () => {
    const base = "https://github.com/acme/app/pull/12";
    assert.equal(resolveGithubHref("../tree/HEAD/src", base), "https://github.com/acme/app/tree/HEAD/src");
    assert.equal(resolveGithubHref("/acme/other/pull/2", base), "https://github.com/acme/other/pull/2");
    assert.equal(resolveGithubHref("https://example.com", base), "https://example.com");
    assert.equal(resolveGithubHref("mailto:dev@example.com", base), null);
    assert.equal(resolveGithubHref("javascript:alert(1)", base), null);
  });

  it("ignores anything that is not github.com", () => {
    assert.equal(githubLink("https://gitlab.com/a/b/pull/1"), null);
    assert.equal(githubLink("https://gist.github.com/a/1"), null);
    assert.equal(githubLink("not a url"), null);
    assert.equal(githubPull("https://github.com/a/b/pull/0"), null);
    assert.equal(githubLink("https://github.com/a/b/pull/nope")?.kind, "page");
  });
});
