import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  closeEveryOverlay,
  closeOverlay,
  dismissProjectOverlay,
  guardLeaving,
  holdOverlay,
  leaveGuard,
  openProjectOverlay,
  overlayFlags,
  overlayHeld,
  overlayNone,
  refuseLeavingOverlay,
  showOverlay,
} from "../overlay.ts";

describe("app overlay", () => {
  it("starts on no screen", () => {
    const flags = overlayFlags(overlayNone());
    assert.equal(flags.showSettings, false);
    assert.equal(flags.showDocs, false);
    assert.equal(flags.projectSettings, null);
  });

  it("opens one screen and closes the one that was up", () => {
    const settings = showOverlay(overlayNone(), "settings");
    const docs = showOverlay(settings, "docs");
    const flags = overlayFlags(docs);
    assert.equal(flags.showDocs, true);
    assert.equal(flags.showSettings, false);
    const again = overlayFlags(showOverlay(docs, "settings"));
    assert.equal(again.showSettings, true);
    assert.equal(again.showDocs, false);
  });

  it("keeps the same screen when it is opened again", () => {
    const settings = showOverlay(overlayNone(), "settings");
    assert.equal(showOverlay(settings, "settings"), settings);
  });

  it("closes only the screen that is open", () => {
    const docs = showOverlay(overlayNone(), "docs");
    assert.equal(closeOverlay(docs, "settings"), docs);
    assert.equal(closeOverlay(docs, "docs").kind, "none");
  });

  it("clears every screen, and does nothing when none is open", () => {
    const settings = showOverlay(overlayNone(), "settings");
    assert.equal(closeEveryOverlay(settings).kind, "none");
    const none = overlayNone();
    assert.equal(closeEveryOverlay(none), none);
  });

  it("holds a screen with unsaved work until it is released", () => {
    assert.equal(refuseLeavingOverlay(), false);
    let asked = 0;
    const release = holdOverlay(() => asked++);
    assert.equal(overlayHeld(), true);
    assert.equal(asked, 0);
    assert.equal(refuseLeavingOverlay(), true);
    assert.equal(asked, 1);
    release();
    assert.equal(overlayHeld(), false);
    assert.equal(refuseLeavingOverlay(), false);
  });

  it("passes on where the user wanted to go", () => {
    let went = 0;
    const release = holdOverlay((go) => go?.());
    assert.equal(refuseLeavingOverlay(() => went++), true);
    assert.equal(went, 1);
    release();
  });

  it("lets the open page answer a close", () => {
    const guard = { dismiss: () => undefined, keepsFocus: () => false };
    const release = guardLeaving(guard);
    assert.equal(leaveGuard(), guard);
    release();
    assert.equal(leaveGuard(), null);
  });

  it("ignores a stale release", () => {
    const first = holdOverlay(() => undefined);
    const second = holdOverlay(() => undefined);
    first();
    assert.equal(overlayHeld(), true);
    second();
    assert.equal(overlayHeld(), false);
  });

  it("opens project settings as a dialog", () => {
    const docs = showOverlay(overlayNone(), "docs");
    const project = openProjectOverlay(docs, "/repo", "Repo");
    const flags = overlayFlags(project);
    assert.deepEqual(flags.projectSettings, { path: "/repo", name: "Repo" });
    assert.equal(flags.showDocs, false);
    assert.equal(openProjectOverlay(project, "/repo", "Repo"), project);
  });

  it("drops project settings only for that project", () => {
    const project = openProjectOverlay(overlayNone(), "/repo", "Repo");
    const same = (a: string, b: string) => a === b;
    assert.equal(dismissProjectOverlay(project, "/other", same), project);
    assert.equal(dismissProjectOverlay(project, "/repo", same).kind, "none");
    assert.equal(dismissProjectOverlay(showOverlay(overlayNone(), "docs"), "/repo", same).kind, "docs");
  });
});
