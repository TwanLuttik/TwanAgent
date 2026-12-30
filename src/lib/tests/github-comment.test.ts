import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkHeadline, collapseChecks, githubPieces } from "../github-comment.ts";

const VERCEL = `
The latest updates on your projects. Learn more about [Vercel for GitHub](https://vercel.link/github-learn-more).

<details><summary>1 Skipped Deployment</summary>

| Project | Deployment | Actions | Updated |
| --- | --- | --- | --- |
| <a href="https://vercel.com/coatcheck/coatcheck"><sup><img src="https://vercel.com/api/www/avatar?team=1" height="16" width="16" alt="" /></sup></a> [coatcheck](https://vercel.com/coatcheck/coatcheck) | [Skipped](https://vercel.com/coatcheck/skip) | [Skipped](https://vercel.com/coatcheck/skip) | <relative-time datetime="2025-12-25T09:20:50Z">Dec 25, 2025 9:20 AM</relative-time> |

</details>

<a href="https://vercel.com/vercel-agent/request-review?pr=148"><picture><source media="(prefers-color-scheme: dark)" srcset="https://agents.example/request-review-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://agents.example/request-review-light.svg"><img alt="Request Review" src="https://agents.example/request-review-light.svg"></picture></a>
`;

describe("githubPieces", () => {
  it("turns a Vercel comment into markdown, a collapsed detail, and a theme image", () => {
    const pieces = githubPieces(VERCEL, true);
    assert.equal(pieces[0]?.type, "markdown");
    if (pieces[0]?.type !== "markdown") return;
    assert.match(pieces[0].text, /Vercel for GitHub/);
    assert.doesNotMatch(pieces[0].text, /<details/);

    const details = pieces.find((piece) => piece.type === "details");
    assert.ok(details && details.type === "details");
    if (!details || details.type !== "details") return;
    assert.equal(details.summary, "1 Skipped Deployment");
    assert.equal(details.open, false);
    const table = details.pieces.find((piece) => piece.type === "markdown");
    assert.ok(table && table.type === "markdown");
    if (!table || table.type !== "markdown") return;
    assert.match(table.text, /\[coatcheck\]\(https:\/\/vercel\.com\/coatcheck\/coatcheck\)/);
    assert.match(table.text, /Dec 25, 2025 9:20 AM/);
    assert.doesNotMatch(table.text, /<a |<img|<relative-time|<sup/);

    const image = pieces.find((piece) => piece.type === "image");
    assert.ok(image && image.type === "image");
    if (!image || image.type !== "image") return;
    assert.equal(image.src, "https://agents.example/request-review-dark.svg");
    assert.equal(image.href, "https://vercel.com/vercel-agent/request-review?pr=148");
    assert.equal(image.alt, "Request Review");
    assert.equal(image.compact, true);
  });

  it("uses the light picture when the theme is light", () => {
    const image = githubPieces(VERCEL, false).find((piece) => piece.type === "image");
    assert.ok(image && image.type === "image");
    if (!image || image.type !== "image") return;
    assert.equal(image.src, "https://agents.example/request-review-light.svg");
  });

  it("keeps html inside a code fence as text", () => {
    const pieces = githubPieces("Before\n\n```html\n<details><summary>nope</summary></details>\n```\n");
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0]?.type, "markdown");
    if (pieces[0]?.type !== "markdown") return;
    assert.match(pieces[0].text, /<details><summary>nope<\/summary><\/details>/);
  });

  it("drops script contents and keeps the surrounding words", () => {
    const pieces = githubPieces('Hello <script>alert("x")</script> there');
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0]?.type, "markdown");
    if (pieces[0]?.type !== "markdown") return;
    assert.equal(pieces[0].text, "Hello  there");
    assert.doesNotMatch(pieces[0].text, /alert/);
  });

  it("reads a bot comment whose tags were stored escaped", () => {
    const pieces = githubPieces(
      "Hello\n\n&lt;details&gt;&lt;summary&gt;1 Skipped Deployment&lt;/summary&gt;\n\n| Project |\n| --- |\n| &lt;a href=&quot;https://vercel.com/coatcheck/coatcheck&quot;&gt;coatcheck&lt;/a&gt; |\n\n&lt;/details&gt;",
    );
    const details = pieces.find((piece) => piece.type === "details");
    assert.ok(details && details.type === "details");
    if (!details || details.type !== "details") return;
    assert.equal(details.summary, "1 Skipped Deployment");
    const table = details.pieces.find((piece) => piece.type === "markdown");
    assert.ok(table && table.type === "markdown");
    if (!table || table.type !== "markdown") return;
    assert.match(table.text, /\[coatcheck\]\(https:\/\/vercel\.com\/coatcheck\/coatcheck\)/);
    assert.doesNotMatch(table.text, /&lt;|&gt;|<a /);
  });

  it("keeps links whatever their label holds", () => {
    const text = (body: string, base?: string) =>
      githubPieces(body, true, base)
        .map((piece) => (piece.type === "markdown" ? piece.text : piece.type === "image" ? piece.href : ""))
        .join("\n");
    const url = "https://github.com/acme/app/pull/7";
    assert.equal(text(`<a href="${url}">\`3\`</a>`), `[\`3\`](${url})`);
    assert.equal(text(`<a href="${url}">fixes</a> and <https://example.com>`), `[fixes](${url}) and <https://example.com>`);
    assert.equal(text(`if a <T and <a href="${url}">fixes</a>`), `if a <T and [fixes](${url})`);
    assert.equal(text(`<a href="${url}\n">fixes</a>`), `[fixes](${url})`);
    assert.equal(text(`<a href="../pull/7">fixes</a>`, "https://github.com/acme/app/pull/12"), `[fixes](${url})`);
    assert.equal(text(`<a href="${url}"><img src="https://e.com/i.png"> fixes</a>`), `${url}\n[fixes](${url})`);
    assert.equal(text(`<a href="https://e.com/a(b)">x</a>`), "[x](https://e.com/a%28b%29)");
    assert.match(
      JSON.stringify(githubPieces(`[see [docs] here][1]\n\n<details><summary>S</summary>[docs][]</details>\n\n[1]: ${url}\n[docs]: ${url}`)),
      /\[docs\]\(<https/,
    );
    const words = "word ".repeat(5_000);
    assert.match(text(`${words}<a href="https://example.com/lo…`), /word …$/);
    assert.match(text(`${words}https://github.com/acme/app/pull/1…`), /word …$/);
    assert.equal(text(`Read ${url}…`), `Read ${url}…`);
  });

  it("turns an html table into a markdown table", () => {
    const pieces = githubPieces("<table><tr><th>Job</th><th>Result</th></tr><tr><td>test</td><td>pass</td></tr></table>");
    assert.equal(pieces[0]?.type, "markdown");
    if (pieces[0]?.type !== "markdown") return;
    assert.match(pieces[0].text, /\| Job \| Result \|/);
    assert.match(pieces[0].text, /\| test \| pass \|/);
  });
});

describe("collapseChecks", () => {
  it("keeps the later state for a repeated check name", () => {
    assert.deepEqual(
      collapseChecks([
        { name: "test", state: "pending" },
        { name: "build", state: "pending" },
        { name: "test", state: "pass" },
        { name: "build", state: "pass" },
        { name: "Vercel", state: "pass" },
        { name: "Test", state: "pending" },
      ]),
      [
        { name: "test", state: "pass" },
        { name: "build", state: "pass" },
        { name: "Vercel", state: "pass" },
      ],
    );
  });

  it("summarizes the list", () => {
    assert.deepEqual(checkHeadline([{ name: "a", state: "pass" }, { name: "b", state: "pass" }]), {
      label: "2 passed",
      tone: "ok",
    });
    assert.equal(checkHeadline([{ name: "a", state: "fail" }]).tone, "err");
    assert.equal(checkHeadline([{ name: "a", state: "pending" }]).label, "1 pending");
  });
});
