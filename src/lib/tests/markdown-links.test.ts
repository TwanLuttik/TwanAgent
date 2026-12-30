import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { linkifyBareUrls, plainTextLinks } from "../bare-link.ts";
import { remarkLinks } from "../markdown-links.ts";

const PR = "https://github.com/acme/app/pull/12";

function render(text: string, base?: string) {
  const hrefs: string[] = [];
  const html = renderToStaticMarkup(
    createElement(
      Markdown,
      {
        remarkPlugins: [remarkGfm, remarkLinks(base) as never],
        components: {
          a: ({ href, children }) => {
            hrefs.push(href ?? "");
            return children;
          },
        },
      },
      linkifyBareUrls(text),
    ),
  );
  return { hrefs, html };
}

describe("markdown links", () => {
  it("keeps prose out of the address", () => {
    assert.deepEqual(render(`See ${PR}—merged.`), { hrefs: [PR], html: `<p>See ${PR}—merged.</p>` });
    assert.deepEqual(render(`“${PR}”`).hrefs, [PR]);
    assert.deepEqual(render("**github.com/acme/app/pull/12**").hrefs, [PR]);
    assert.deepEqual(render("_github.com/acme/app/pull/12_").hrefs, [PR]);
    assert.deepEqual(render(`${PR}.`).hrefs, [PR]);
  });

  it("repairs a destination without its scheme", () => {
    assert.deepEqual(render("[PR](github.com/acme/app/pull/12)").hrefs, [PR]);
    assert.deepEqual(render("[PR](<www.example.com/x>)").hrefs, ["https://www.example.com/x"]);
    assert.deepEqual(render(`[PR](${PR.replace("https", "HTTPS")})`).hrefs, [PR]);
    assert.deepEqual(render("[a](docs/readme.md) [b](setup.sh)").hrefs, ["docs/readme.md", "setup.sh"]);
  });

  it("is not fooled by a stray backtick", () => {
    assert.deepEqual(render("a ` b\n\ngithub.com/acme/app/pull/12\n\n`c`").hrefs, [PR]);
  });

  it("links a GitHub address in backticks, and nothing else there", () => {
    assert.deepEqual(render(`\`${PR}\``), { hrefs: [PR], html: `<p><code>${PR}</code></p>` });
    assert.deepEqual(render(`[\`${PR}\`](https://example.com)`).hrefs, ["https://example.com"]);
    assert.deepEqual(render("`https://example.com/x` `github.com/<owner>/<repo>` `https://github.com`").hrefs, []);
  });

  it("leaves written links alone", () => {
    const odd = "https://example.com/a—b";
    assert.deepEqual(render(`[${odd}](${odd})`).hrefs, [encodeURI(odd)]);
    assert.deepEqual(render("https://en.example.org/wiki/A_(b)").hrefs, ["https://en.example.org/wiki/A_(b)"]);
  });

  it("resolves relative links on a GitHub page", () => {
    assert.deepEqual(render("[a](/acme/app/pull/3) [b][d]\n\n[d]: ../pull/7", PR).hrefs, [
      "https://github.com/acme/app/pull/3",
      "https://github.com/acme/app/pull/7",
    ]);
  });
});

describe("plain text links", () => {
  it("finds addresses and keeps the rest", () => {
    const text = `Look at (${PR}). And github.com/acme/app!`;
    const parts = plainTextLinks(text);
    assert.equal(parts.map((part) => part.text).join(""), text);
    assert.deepEqual(parts.flatMap((part) => (part.href ? [part.href] : [])), [PR, "https://github.com/acme/app"]);
    assert.deepEqual(plainTextLinks("nothing here"), [{ text: "nothing here" }]);
  });
});
