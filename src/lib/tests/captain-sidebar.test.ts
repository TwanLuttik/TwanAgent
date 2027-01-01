import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GLOBAL_CAPTAIN_HOME } from "../captain-profile.ts";
import { EMPTY_OVERVIEW, readCaptain, type CaptainOverview, type StoredCaptain } from "../captain-settings.ts";
import {
  captainLastFromLine,
  captainLastFromMessages,
  captainMotion,
  captainNeedsRead,
  captainSecondLine,
  captainThreads,
  chatsFolded,
  isInternalCaptainText,
  loudestBadge,
  mergeCaptainLast,
  plainCaptainLine,
  sidebarCaptainBadge,
} from "../captain-sidebar.ts";
import type { ChatMessage } from "../chat-types.ts";

const msg = (role: string, content: string, extra: Record<string, unknown> = {}) => ({ role, content, ...extra }) as unknown as ChatMessage;

describe("internal captain text", () => {
  it("recognizes clipped runtime headers and quiet replies", () => {
    for (const line of [
      "[Report from team member Scout. Not a message from the user.] Found it",
      "[Automatic follow-up, not a new message from the user. Reports are in the conversation. Contin…",
      "[Automatic check, not a message from the user. Your reply above was held back…",
      "[Automatic notice, not a message from the captain. This run has 2 steps left.] Wrap up",
      "[Handoff from Ada, another captain. Your final reply is sent back to them.] Check CI",
      "[One-time follow-up you scheduled earlier. Always report the outcome.] Check CI",
      "[Scheduled routine. The user is probably away. Always report the outcome.] Brief me",
      "[Retry requested by the user. The previous attempt failed.",
      "[Something new, not a message from the user.] Go",
      "NO_UPDATE",
      "`NO_UPDATE`.",
    ]) {
      assert.equal(isInternalCaptainText(line), true, line);
    }
  });

  it("leaves ordinary messages alone", () => {
    for (const line of ["[docs](https://x.dev) are ready", "[WIP] fix the build", "Automatic updates are on", "Handoff from Ada worked", ""]) {
      assert.equal(isInternalCaptainText(line), false, line);
    }
  });
});

describe("plainCaptainLine", () => {
  it("strips markdown", () => {
    assert.equal(plainCaptainLine("## Done\n\n- **Fixed** the `login` bug\n- See [the PR](https://x.dev/1)"), "Done Fixed the login bug See the PR");
    assert.equal(plainCaptainLine("> *Really* ~~old~~ _new_ news"), "Really old new news");
    assert.equal(plainCaptainLine("1. First\n2. Second\n\n---\n- [x] Third"), "First Second Third");
    assert.equal(plainCaptainLine("| a | b |\n|---|---|\n| 1 | 2 |"), "a · b 1 · 2");
    assert.equal(plainCaptainLine("Run this:\n```sh\nnpm test\n```"), "Run this:");
    assert.equal(plainCaptainLine("```sh\nnpm test\n```"), "npm test");
  });

  it("cleans flattened and clipped lines", () => {
    assert.equal(plainCaptainLine("## Summary All good ### Next steps"), "Summary All good Next steps");
    assert.equal(plainCaptainLine("Changes: - added tests"), "Changes: added tests");
    assert.equal(plainCaptainLine("See [the pull request](https://github.com/ac…"), "See the pull request…");
    assert.equal(plainCaptainLine("This is **very impor…"), "This is very impor…");
  });

  it("keeps identifiers, mentions, and arithmetic", () => {
    assert.equal(plainCaptainLine("Rename max_follow_ups in #twanagent"), "Rename max_follow_ups in #twanagent");
    assert.equal(plainCaptainLine("Use `__init__` and 2 * 3 * 4 in C#"), "Use __init__ and 2 * 3 * 4 in C#");
    assert.equal(plainCaptainLine("---"), "");
    assert.equal(plainCaptainLine("👍"), "👍");
  });

  it("caps long text", () => {
    const line = plainCaptainLine("word ".repeat(100), 20);
    assert.ok(line.length <= 20 && line.endsWith("…"));
  });
});

describe("last captain message", () => {
  it("reads a listed line", () => {
    assert.deepEqual(captainLastFromLine("**Hi**", "t"), { preview: "Hi", updatedAt: "t", hidden: false });
    assert.deepEqual(captainLastFromLine("", "t"), { preview: "", updatedAt: "t", hidden: false });
    assert.deepEqual(captainLastFromLine("NO_UPDATE", "t"), { preview: "", updatedAt: "t", hidden: true });
  });

  it("looks past quiet turns and status lines", () => {
    const rows = [
      msg("user", "Build it"),
      msg("assistant", "It is **built**.", { author_kind: "captain" }),
      msg("assistant", "Working.", { author_kind: "teammate", author_name: "Scout" }),
      msg("user", "[Scheduled routine. The user is probably away.]\n\nCheck CI", { author_kind: "routine", author_name: "CI" }),
      msg("assistant", "NO_UPDATE"),
    ];
    assert.equal(captainLastFromMessages(rows).preview, "It is built.");
    assert.deepEqual(captainLastFromMessages(rows.slice(3), "t"), { preview: "", updatedAt: "t", hidden: true });
    assert.deepEqual(captainLastFromMessages([], "t"), { preview: "", updatedAt: "t", hidden: false });
  });

  it("finds each captain's row in its own home", () => {
    const row = (id: string, path: string, kind?: string) => ({ id, path, kind, preview: path, updatedAt: "" });
    const found = captainThreads(
      [{ id: "a", path: "/one" }, { id: "b", path: "/one" }, { id: "c", path: "/one" }, { id: "d", path: "/one" }],
      [row("a", "/two", "captain"), row("a", "/one"), row("b", "/two"), row("c", "/two", "captain"), { ...row("d", "/main"), homes: ["/main", "/one"] }],
    );
    assert.equal(found.get("a")?.path, "/one");
    assert.equal(found.has("b"), false);
    assert.equal(found.get("c")?.path, "/two");
    assert.equal(found.get("d")?.path, "/main");
  });

  it("merges a transcript read with the listed line", () => {
    const early = "2026-01-01T00:00:00Z";
    const late = "2026-01-02T00:00:00Z";
    const read = { preview: "Fresh", updatedAt: late, hidden: false, base: "Old" };
    assert.deepEqual(mergeCaptainLast(undefined, undefined), { preview: "", updatedAt: "", hidden: false });
    assert.equal(mergeCaptainLast(undefined, read).preview, "Fresh");
    assert.deepEqual(mergeCaptainLast({ preview: "Old", updatedAt: early }, read), { preview: "Fresh", updatedAt: late, hidden: false });
    assert.equal(mergeCaptainLast({ preview: "Newer", updatedAt: late }, read).preview, "Newer");
    assert.equal(mergeCaptainLast({ preview: "NO_UPDATE", updatedAt: late }, read).preview, "Fresh");
    assert.equal(mergeCaptainLast({ preview: "Old", updatedAt: early }, { ...read, preview: "" }).preview, "Old");
  });

  it("reads only when the row is missing or unreadable", () => {
    assert.equal(captainNeedsRead(GLOBAL_CAPTAIN_HOME, undefined, false), true);
    assert.equal(captainNeedsRead("/gone", undefined, false), false);
    assert.equal(captainNeedsRead("/one", undefined, true), true);
    assert.equal(captainNeedsRead("/one", { preview: "Hello" }, true), false);
    assert.equal(captainNeedsRead("/one", { preview: "NO_UPDATE" }, true), true);
  });
});

describe("captain row state", () => {
  const view = (extra: Partial<StoredCaptain>): CaptainOverview => ({
    ...EMPTY_OVERVIEW,
    captains: [readCaptain({ id: "a", activity: 0, seen: 0, busy: false, needs_you: false, ...extra } as StoredCaptain)],
  });
  const idle = { running: false, current: false, asking: false };

  it("picks the badge", () => {
    assert.equal(sidebarCaptainBadge(view({ activity: 3 }), "a", idle), "unread");
    assert.equal(sidebarCaptainBadge(view({ activity: 3 }), "a", { ...idle, current: true }), "");
    assert.equal(sidebarCaptainBadge(view({ activity: 3 }), "a", { ...idle, running: true }), "working");
    assert.equal(sidebarCaptainBadge(view({ needs_you: true }), "a", { ...idle, running: true }), "needs you");
    assert.equal(sidebarCaptainBadge(view({}), "a", { ...idle, asking: true }), "needs you");
    assert.equal(loudestBadge(["", "working", "unread"]), "unread");
    assert.equal(loudestBadge([""]), "");
  });

  it("notices when a captain moves", () => {
    assert.notEqual(captainMotion(view({}), "a", false).key, captainMotion(view({ activity: 2 }), "a", false).key);
    assert.equal(captainMotion(view({ busy: true }), "a", false).working, true);
  });

  it("writes the second line", () => {
    const said = { preview: "Hello", updatedAt: "", hidden: false };
    const none = { preview: "", updatedAt: "", hidden: false };
    assert.equal(captainSecondLine("working", said).text, "Working…");
    assert.equal(captainSecondLine("needs you", said).text, "Needs you");
    assert.deepEqual(captainSecondLine("unread", said), { text: "Hello", quiet: false });
    assert.equal(captainSecondLine("unread", none).text, "New message");
    assert.deepEqual(captainSecondLine("", none), { text: "No messages yet", quiet: true });
    assert.deepEqual(captainSecondLine("", { ...none, hidden: true }), { text: "Nothing new", quiet: true });
  });
});

it("shows search matches in a folded chat list", () => {
  assert.equal(chatsFolded(true, ""), true);
  assert.equal(chatsFolded(true, "  "), true);
  assert.equal(chatsFolded(true, "fix"), false);
  assert.equal(chatsFolded(false, "fix", true), true);
});
