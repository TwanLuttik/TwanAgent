import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { missingChildren } from "../captain-children.ts";
import { lookPatch, movedLooks, phoneEdited, phoneStart, rebaseLook, rebaseSettings } from "../captain-phone.ts";
import { emptySettings, readCaptain, type StoredCaptain } from "../captain-settings.ts";

const captain = (id: string, extra: Partial<StoredCaptain> = {}) =>
  readCaptain({ id, name: id, home: "/work/app", avatar: "wave", color: "blue", seed: 1, settings: emptySettings(), remote: false, created_at: 1, busy: false, needs_you: false, activity: 0, seen: 0, ...extra });

describe("captains changed on a phone", () => {
  it("follows each rename once", () => {
    const seen = new Map<string, number>();
    const rows = [captain("a", { phone: { rev: 5, look: 5, made: false } }), captain("b"), captain("c", { phone: { rev: 5, look: 0, made: false } })];
    assert.deepEqual(movedLooks(seen, rows).map((row) => row.id), ["a"]);
    seen.set("a", 5);
    assert.deepEqual(movedLooks(seen, rows), []);
  });

  it("notices edits on servers and lists captains made there", () => {
    const at = (rev: number) => captain("a", { remote: true, phone: { rev, look: 1, made: true } });
    assert.deepEqual(phoneEdited([at(1)], [at(2)]), ["a"]);
    assert.deepEqual(phoneEdited([at(2)], [at(2)]), []);
    assert.deepEqual(missingChildren({ captains: [at(2), captain("b")] }, () => false).map((row) => row.id), ["a"]);
  });

  it("keeps the user's edits and takes the rest", () => {
    const was = { name: "Ada", avatar: "wave", color: "blue", seed: 1 };
    assert.deepEqual(lookPatch(was, { ...was, name: " Ada ", seed: 2 }), { seed: 2 });
    assert.deepEqual(rebaseLook(was, { ...was, seed: 2 }, { ...was, name: "Grace", seed: 9 }), { ...was, name: "Grace", seed: 2 });

    const base = emptySettings();
    const mine = { ...base, rules: { ...base.rules, shell: "ask" as const }, role_models: { scout: { model: "m1", effort: "", context_window: null } } };
    const next = { ...base, job: "Ship it", rules: { ...base.rules, commit: "deny" as const }, role_models: { tester: { model: "m2", effort: "", context_window: null } } };
    const out = rebaseSettings(base, mine, next);
    assert.equal(out.job, "Ship it");
    assert.equal(out.rules.shell, "ask");
    assert.equal(out.rules.commit, "deny");
    assert.deepEqual(Object.keys(out.role_models ?? {}).sort(), ["scout", "tester"]);
  });

  it("shares distinct starting models", () => {
    assert.deepEqual(phoneStart(["", "m1", "m1", undefined, "m2"], "high", 0), { models: ["m1", "m2"], effort: "high", context_window: null });
  });
});
