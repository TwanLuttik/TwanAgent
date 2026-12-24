import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ASSISTANT_MESSAGE_CAP,
  assistantPlatform,
  assistantUsable,
  idleSpeech,
  listenPhase,
  matchProject,
  onChoice,
  onUtterance,
  planUtterance,
  remembered,
  watchSpeech,
  type Grants,
} from "../assistant.ts";

const grants: Grants = {};

describe("assistant availability", () => {
  it("requires apple silicon, macOS 27, opt-in, and the model file", () => {
    assert.equal(assistantPlatform("macos", "aarch64", 27), true);
    assert.equal(assistantPlatform("macos", "aarch64", 26), false);
    assert.equal(assistantPlatform("macos", "x86_64", 27), false);
    assert.equal(assistantPlatform("windows", "aarch64", 27), false);
    assert.equal(assistantUsable(true, true, true), true);
    assert.equal(assistantUsable(true, true, false), false);
    assert.equal(assistantUsable(true, false, true), false);
  });
});

describe("assistant listening", () => {
  it("ends an utterance after a quiet gap", () => {
    const started = watchSpeech(idleSpeech(), 0.4, 1_000);
    assert.equal(started.ended, false);
    assert.equal(started.state.speaking, true);
    const held = watchSpeech(started.state, 0.4, 1_400);
    const still = watchSpeech(held.state, 0.02, 1_500);
    assert.equal(still.ended, false);
    const ended = watchSpeech(still.state, 0.02, 1_500 + 700);
    assert.equal(ended.ended, true);
    assert.equal(ended.state.speaking, false);
  });

  it("ignores a short blip", () => {
    const started = watchSpeech(idleSpeech(), 0.4, 1_000);
    const quiet = watchSpeech(started.state, 0.01, 1_100);
    const ended = watchSpeech(quiet.state, 0.01, 1_100 + 700);
    assert.equal(ended.ended, false);
  });
});

describe("assistant replies", () => {
  it("keeps the newest messages up to the cap", () => {
    const rows = Array.from({ length: ASSISTANT_MESSAGE_CAP }, (_, index) => ({
      id: String(index),
      role: "user" as const,
      text: "hello",
      at: index,
    }));
    const next = remembered(rows, { id: "new", role: "assistant", text: "done", at: 9 });
    assert.equal(next.length, ASSISTANT_MESSAGE_CAP);
    assert.equal(next.at(-1)?.id, "new");
    assert.equal(remembered(rows, { id: "x", role: "assistant", text: "  ", at: 1 }).length, ASSISTANT_MESSAGE_CAP);
  });

  it("hides on goodbye and otherwise asks before opening an app", () => {
    const goodbye = onUtterance({ phase: listenPhase(), text: "goodbye", grants, id: "1", now: 5 });
    assert.equal(goodbye.effect.type, "hide");

    const open = onUtterance({ phase: listenPhase(), text: "open Safari", grants, id: "2", now: 6 });
    assert.equal(open.phase.name, "ask");
    assert.equal(open.user?.text, "open Safari");
    if (open.phase.name !== "ask") return;
    const allowed = onChoice(open.phase, "once", grants, "3", 7);
    assert.deepEqual(allowed.effect, { type: "open_app", app: "Safari" });
    assert.equal(allowed.grants.Safari, undefined);

    const always = onChoice(open.phase, "always", grants, "4", 8);
    assert.equal(always.grants.Safari, "always");
    const again = onUtterance({
      phase: listenPhase(),
      text: "open Safari",
      grants: always.grants,
      id: "5",
      now: 9,
    });
    assert.deepEqual(again.effect, { type: "open_app", app: "Safari" });
  });

  it("treats a spoken yes as allow once", () => {
    const open = onUtterance({ phase: listenPhase(), text: "launch Notes", grants, id: "6", now: 1 });
    if (open.phase.name !== "ask") throw new Error("expected an ask");
    const yes = onUtterance({ phase: open.phase, text: "yes", grants, id: "7", now: 2 });
    assert.deepEqual(yes.effect, { type: "open_app", app: "Notes" });
  });

  it("always asks before an irreversible computer action", () => {
    const action = planUtterance("delete the download in Finder");
    assert.equal(action.kind, "computer");
    if (action.kind !== "computer") return;
    assert.equal(action.irreversible, true);
    const asked = onUtterance({
      phase: listenPhase(),
      text: "delete the download in Finder",
      grants: { "This Mac": "always" },
      id: "8",
      now: 3,
    });
    assert.equal(asked.phase.name, "ask");
  });

  it("sends file work to the coding model and names a project when asked", () => {
    const own = onUtterance({ phase: listenPhase(), text: "write a note file", grants, id: "9", now: 4 });
    assert.deepEqual(own.effect, { type: "code", text: "write a note file", project: null });
    const named = onUtterance({
      phase: listenPhase(),
      text: "add login in the API project",
      grants,
      id: "10",
      now: 5,
    });
    assert.deepEqual(named.effect, { type: "code", text: "add login in the API project", project: "API" });
    assert.equal(matchProject([{ name: "API", path: "/work/api" }], "API"), "/work/api");
    assert.equal(matchProject([{ name: "API", path: "/work/api" }], "Missing"), null);
  });

  it("clicks, types, and scrolls only after a clear request", () => {
    const click = onUtterance({ phase: listenPhase(), text: "click Save", grants, id: "11", now: 6 });
    if (click.phase.name !== "ask") throw new Error("expected an ask");
    assert.equal(click.phase.prompt, "Click Save?");
    const allowed = onChoice(click.phase, "once", grants, "12", 7);
    assert.deepEqual(allowed.effect, { type: "control", step: { op: "click", target: "Save" } });

    const key = onUtterance({ phase: listenPhase(), text: "press return", grants, id: "13", now: 8 });
    if (key.phase.name !== "ask") throw new Error("expected an ask");
    const pressed = onChoice(key.phase, "once", grants, "14", 9);
    assert.deepEqual(pressed.effect, { type: "control", step: { op: "key", key: "return" } });

    const typed = onUtterance({ phase: listenPhase(), text: 'type "hello"', grants, id: "15", now: 10 });
    if (typed.phase.name !== "ask") throw new Error("expected an ask");
    const typing = onChoice(typed.phase, "show", grants, "16", 11);
    assert.equal(typing.effect.type, "note");

    const vague = onUtterance({ phase: listenPhase(), text: "scroll the page", grants, id: "17", now: 12 });
    if (vague.phase.name !== "ask") throw new Error("expected an ask");
    const skipped = onChoice(vague.phase, "once", grants, "18", 13);
    assert.equal(skipped.effect.type, "note");
  });
});
