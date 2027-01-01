import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findingsRequest, parseFindingsRequest, type Finding } from "../captain-cards.ts";
import { feedSlots } from "../captain-feed.ts";
import { buildFeed, withQuote } from "../captain-timeline.ts";

const finding = (title: string, path = ""): Finding => ({ title, detail: "", severity: "info", path });
const card = { title: "Windows server review", action: "Fix" };
const one = (title: string, path = "") => parseFindingsRequest(findingsRequest(card, [finding(title, path)]))?.items[0];

describe("parseFindingsRequest", () => {
  it("reads several findings from a member's card", () => {
    const sent = findingsRequest(card, [finding("Commands stop after many .cmd/.bat tools", "service/src/files.rs:345"), finding("Version not bumped", "service/Cargo.toml:3")], "Windows review");
    assert.deepEqual(parseFindingsRequest(sent), {
      action: "Fix",
      source: "Windows server review",
      from: "Windows review",
      items: [
        { title: "Commands stop after many .cmd/.bat tools", path: "service/src/files.rs:345" },
        { title: "Version not bumped", path: "service/Cargo.toml:3" },
      ],
    });
  });

  it("reads one finding without a member or path", () => {
    assert.deepEqual(parseFindingsRequest(findingsRequest({ title: "Ideas", action: "Build" }, [finding("Dark mode")])), {
      action: "Build",
      source: "Ideas",
      from: "",
      items: [{ title: "Dark mode", path: "" }],
    });
  });

  it("accepts other actions and Windows line endings", () => {
    const sent = findingsRequest({ title: "Debt", action: "Clean up" }, [finding("A"), finding("B")]);
    assert.equal(parseFindingsRequest(`\n${sent.replace(/\n/g, "\r\n")}\n`)?.action, "Clean up");
  });

  it("keeps quotes and parentheses in the source", () => {
    const odd = { title: 'The "fast" path (beta)', action: "Fix" };
    assert.equal(parseFindingsRequest(findingsRequest(odd, [finding("A")]))?.source, odd.title);
    const named = parseFindingsRequest(findingsRequest(odd, [finding("A")], "Reviewer (2)"));
    assert.equal(named?.source, odd.title);
    assert.equal(named?.from, "Reviewer (2)");
  });

  it("finds paths in their usual shapes", () => {
    for (const path of ["src/a.ts", "a.ts:3", "src/a.ts:42-50", "src/a.ts#L12", "Makefile:12", "Dockerfile", ".gitignore", "app/(auth)/page.tsx:8", "src\\lib\\a.rs:9", "`src/a.ts`", "src/components/"]) {
      assert.deepEqual(one("Leak", path), { title: "Leak", path }, path);
    }
  });

  it("leaves parentheses that belong to the title", () => {
    for (const title of ["Crash on start (Windows only)", "Slow sync (macOS)", "Missing check (read/write)", "Broken since (v1.2)", "Runs late (10:30)", "Race in load()", "Leak (see src/a.ts)", "Unclosed (paren"]) {
      assert.deepEqual(one(title), { title, path: "" }, title);
    }
    assert.deepEqual(one("Crash (Windows)", "src/a.rs:4"), { title: "Crash (Windows)", path: "src/a.rs:4" });
  });

  it("keeps a title that spans lines together", () => {
    assert.deepEqual(one("First line\nsecond line", "a.ts:1"), { title: "First line\nsecond line", path: "a.ts:1" });
    const sent = findingsRequest(card, [finding("One\nmore"), finding("Two")]);
    assert.deepEqual(parseFindingsRequest(sent)?.items.map((row) => row.title), ["One\nmore", "Two"]);
  });

  it("rejects anything that doesn't read cleanly", () => {
    for (const text of [
      "",
      "Please fix this",
      'Fix this from "Review":',
      'Fix this from "Review":\nLeak',
      'Fix this from "Review":\n- A\n- B',
      'Fix these from "Review":\n- A',
      'Fix these from "":\n- A\n- B',
      'Fix this from "Review" (Sam:\n- A',
      'Fix this from "Review" ():\n- A',
      'Fix this from "Review" today:\n- A',
      'Fix this from "Review":\n- A\n\nAlso check the logs.',
      'Fix these from "Review":\n- A\n-  B',
      'Hi. Could you please take a look and remove these from "Review":\n- A\n- B',
      `Fix these from "Review":\n${Array.from({ length: 21 }, (_, i) => `- Item ${i}`).join("\n")}`,
    ]) {
      assert.equal(parseFindingsRequest(text), null, text);
    }
  });

  it("marks the feed item and keeps it apart from bubbles", () => {
    const sent = findingsRequest(card, [finding("Leak", "a.ts:3")]);
    const { items } = buildFeed([
      { role: "user", content: "Hello" },
      { role: "user", content: sent },
      { role: "user", content: withQuote({ who: "Ada", text: "Earlier" }, sent) },
    ]);
    assert.deepEqual(items.map((item) => (item.kind === "user" ? Boolean(item.request) : null)), [false, true, false]);
    assert.equal(items[1].text, sent);
    assert.ok(feedSlots(items).every((slot) => !slot.joinsPrev && !slot.joinsNext));
  });
});
