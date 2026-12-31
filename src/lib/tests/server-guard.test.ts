import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dismissAnswer, FREE, holdsOverlay, leavePrompt, setupStage, type ServersHold, type SetupStage } from "../server-guard.ts";

const setup = (stage: SetupStage, deeper = false, moving: string | null = null): ServersHold => ({ kind: "setup", moving, stage, deeper });
const rename = (changed: boolean): ServersHold => ({ kind: "rename", name: "Studio", changed });
const form = { phase: "choose" as const, checking: false, working: false, host: "", password: "", user: "dev", port: "22", startUser: "dev", startPort: 22 };

describe("servers dialog guard", () => {
  it("closes freely when nothing is being edited", () => {
    for (const by of ["backdrop", "escape", "close"] as const) assert.equal(dismissAnswer(FREE, by), "close");
    assert.equal(holdsOverlay(FREE), false);
  });

  it("asks before closing at every step of adding or editing a server", () => {
    for (const stage of ["blank", "draft", "keys"] as const) {
      for (const hold of [setup(stage), setup(stage, false, "Studio")]) {
        assert.equal(dismissAnswer(hold, "backdrop"), "ask");
        assert.equal(dismissAnswer(hold, "close"), "ask");
        assert.equal(holdsOverlay(hold), true);
      }
    }
  });

  it("refuses to close while work is running", () => {
    assert.equal(dismissAnswer(setup("working", true), "backdrop"), "wait");
    assert.equal(dismissAnswer(setup("working", true), "close"), "wait");
    assert.equal(dismissAnswer(setup("working", true), "escape"), "step");
    assert.equal(holdsOverlay(setup("working", true)), true);
    assert.equal(leavePrompt(setup("working", true)).leave, null);
  });

  it("lets Escape step back, and asks where it would drop input", () => {
    assert.equal(dismissAnswer(setup("blank"), "escape"), "step");
    assert.equal(dismissAnswer(setup("draft", true), "escape"), "step");
    assert.equal(dismissAnswer(setup("draft"), "escape"), "ask");
    assert.equal(dismissAnswer(setup("keys", true), "escape"), "ask");
  });

  it("protects a changed name", () => {
    assert.equal(dismissAnswer(rename(true), "backdrop"), "ask");
    assert.equal(dismissAnswer(rename(true), "close"), "ask");
    assert.equal(dismissAnswer(rename(true), "escape"), "step");
    assert.equal(holdsOverlay(rename(true)), true);
  });

  it("only leaves an untouched name field on a stray click", () => {
    assert.equal(dismissAnswer(rename(false), "backdrop"), "step");
    assert.equal(dismissAnswer(rename(false), "close"), "close");
    assert.equal(holdsOverlay(rename(false)), false);
  });

  it("tells an untouched form from one with input", () => {
    assert.equal(setupStage(form), "blank");
    assert.equal(setupStage({ ...form, user: "" }), "blank");
    assert.equal(setupStage({ ...form, host: "example" }), "draft");
    assert.equal(setupStage({ ...form, password: "x" }), "draft");
    assert.equal(setupStage({ ...form, user: "other" }), "draft");
    assert.equal(setupStage({ ...form, port: "2222" }), "draft");
    assert.equal(setupStage({ ...form, checking: true }), "draft");
    assert.equal(setupStage({ ...form, phase: "review" }), "draft");
    assert.equal(setupStage({ ...form, phase: "review", working: true }), "working");
    assert.equal(setupStage({ ...form, phase: "keys" }), "keys");
  });

  it("names what would be lost", () => {
    assert.match(leavePrompt(setup("draft")).title, /adding/);
    assert.match(leavePrompt(setup("draft", false, "Studio")).title, /Studio/);
    assert.match(leavePrompt(setup("keys", true)).title, /keys/);
    assert.match(leavePrompt(rename(true)).text, /Studio/);
  });
});
