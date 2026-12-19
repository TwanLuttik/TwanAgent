import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  pullRequestButtonLabel,
  pullRequestCanSend,
  pullRequestIsOpen,
  pullRequestOfferBegin,
  pullRequestOfferChange,
  pullRequestOfferClosed,
  pullRequestOfferFail,
  pullRequestOfferFromDraft,
  pullRequestOfferSend,
  pullRequestOfferStop,
} from "../pull-request-offer.ts";

const fields = {
  title: "Open pr",
  body: "Notes",
  commit: "Open pr",
  dirty: true,
};

describe("pull request offer", () => {
  it("starts a draft unless the sheet is already open", () => {
    assert.equal(pullRequestOfferBegin(pullRequestOfferClosed()).phase, "loading");
    assert.equal(pullRequestOfferBegin(pullRequestOfferStop("no")).phase, "loading");
    const edit = pullRequestOfferFromDraft({ ...fields, existing: null });
    assert.equal(pullRequestOfferBegin(edit), edit);
  });

  it("surfaces an open pull request instead of a second form", () => {
    const offer = pullRequestOfferFromDraft({
      ...fields,
      existing: { number: 12, title: "Show it", url: "https://github.com/octocat/example/pull/12" },
    });
    assert.equal(offer.phase, "existing");
    if (offer.phase === "existing") assert.equal(offer.number, 12);
  });

  it("keeps the text editable and requires a commit message when the tree is dirty", () => {
    const edit = pullRequestOfferFromDraft({ ...fields, existing: null });
    assert.equal(pullRequestCanSend(edit), true);
    const cleared = pullRequestOfferChange(edit, { commit: "  " });
    assert.equal(cleared.phase, "edit");
    assert.equal(pullRequestCanSend(cleared), false);
    const clean = pullRequestOfferFromDraft({ ...fields, dirty: false, commit: "", existing: null });
    assert.equal(pullRequestCanSend(clean), true);
    assert.equal(pullRequestButtonLabel(true, false), "Commit, push, and open pull request");
    assert.equal(pullRequestButtonLabel(false, false), "Push and open pull request");
    assert.equal(pullRequestButtonLabel(true, true), "Working…");
  });

  it("sends from the edited text and keeps it when the send fails", () => {
    const edit = pullRequestOfferChange(pullRequestOfferFromDraft({ ...fields, existing: null }), {
      title: "Ship the pane",
    });
    const sending = pullRequestOfferSend(edit);
    assert.equal(sending.phase, "sending");
    if (sending.phase === "sending") assert.equal(sending.title, "Ship the pane");
    const failed = pullRequestOfferFail(sending, "gh auth login");
    assert.equal(failed.phase, "failed");
    if (failed.phase === "failed") {
      assert.equal(failed.message, "gh auth login");
      assert.equal(failed.title, "Ship the pane");
    }
    const again = pullRequestOfferChange(failed, { body: "More" });
    assert.equal(again.phase, "edit");
    if (again.phase === "edit") assert.equal(again.body, "More");
  });

  it("treats only an open or draft request as already open", () => {
    assert.equal(pullRequestIsOpen("open"), true);
    assert.equal(pullRequestIsOpen("draft"), true);
    assert.equal(pullRequestIsOpen("closed"), false);
    assert.equal(pullRequestIsOpen("merged"), false);
    assert.equal(pullRequestIsOpen(null), false);
  });
});
