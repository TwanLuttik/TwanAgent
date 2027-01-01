import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addNotice, canApproveInline, liveNotices, noticeAge, noticeFrom, noticeText, type CaptainNotice } from "../captain-notice.ts";
import type { CaptainApproval, CaptainNews } from "../captain-settings.ts";

const news = (kind: string, text: string, captain_id = "c1"): CaptainNews => ({ id: 1, captain_id, name: "Ada", home: "/p", kind, text, at: 1000, notify: true });
const plain = (notice: { body: { text: string }[] }) => notice.body.map((span) => span.text).join("");
const approval: CaptainApproval = { id: "a1", captain_id: "c1", member_id: "m1", who: "Login fix", action: "npm publish", created_at: 0 };

describe("captain notices", () => {
  it("flattens markdown and keeps code and bold", () => {
    const out = noticeText("## Release\n\nPushed to `main` with **3 fixes**.\n\n- See [the run](https://x.test/1)\n- Tests pass\n```sh\nnpm test\n```");
    assert.equal(out.title, "Release");
    assert.equal(plain(out), "Pushed to main with 3 fixes. See the run. Tests pass");
    assert.deepEqual(out.body.filter((span) => span.style), [{ text: "main", style: "code" }, { text: "3 fixes", style: "bold" }]);
  });

  it("leaves snake_case alone and marks clipped text", () => {
    assert.equal(plain(noticeText("Set max_retry_count to *two*.")), "Set max_retry_count to two.");
    const out = plain(noticeText("words ".repeat(50) + "x"));
    assert.ok(out.endsWith("words…"));
    assert.equal(plain(noticeText("# Only a heading")), "Only a heading");
    assert.equal(plain(noticeText("", "Nothing")), "Nothing");
  });

  it("drops the failure prefix and spots a failed member", () => {
    const own = noticeFrom(news("error", "Couldn't continue: rate limited"), "1");
    assert.equal(own.kind, "error");
    assert.equal(plain(own), "Rate limited");
    const member = noticeFrom(news("update", "Login fix: Couldn't continue: boom"), "2");
    assert.equal(member.kind, "error");
    assert.equal(member.who, "Login fix");
  });

  it("ties an approval notice to its open approval", () => {
    const out = noticeFrom(news("needs_you", "Login fix needs approval: npm publish"), "1", [approval]);
    assert.deepEqual([out.kind, out.who, out.action, out.approvalId], ["approval", "Login fix", "npm publish", "a1"]);
    const long = { ...approval, action: "x".repeat(400) };
    const clipped = `Login fix needs approval: ${long.action}`.slice(0, 300);
    assert.equal(noticeFrom(news("needs_you", clipped), "2", [long]).action.length, 400);
    const own = noticeFrom(news("needs_you", "Ada needs approval: git push"), "3");
    assert.deepEqual([own.kind, own.who, own.approvalId], ["approval", "", ""]);
    assert.equal(noticeFrom(news("needs_you", "Ship it?"), "4").kind, "question");
  });

  it("only approves inline what fits whole", () => {
    assert.ok(canApproveInline("npm publish"));
    assert.ok(!canApproveInline("ls\nrm -rf x"));
    assert.ok(!canApproveInline("x".repeat(200)));
  });

  it("keeps one notice per captain and sheds updates first", () => {
    const make = (id: string, kind = "update") => noticeFrom(news(kind, "Hi", id), id);
    let list: CaptainNotice[] = [make("a", "needs_you"), make("b"), make("c", "error")];
    list = addNotice(list, make("d"));
    assert.deepEqual(list.map((row) => row.key), ["a", "c", "d"]);
    list = addNotice(list, { ...make("a"), key: "a2" });
    assert.deepEqual(list.map((row) => row.key), ["c", "d", "a2"]);
  });

  it("drops notices for approvals settled elsewhere", () => {
    const list = [noticeFrom(news("needs_you", "Login fix needs approval: npm publish"), "1", [approval])];
    assert.equal(liveNotices(list, [approval]), list);
    assert.deepEqual(liveNotices(list, []), []);
    assert.equal(noticeAge(0, 30_000), "now");
    assert.equal(noticeAge(0, 150_000), "2m");
  });
});
