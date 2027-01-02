import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainModelChoice, captainModelOf, captainModelOptions, captainModels, loadCaptainDefaultModel, movedRemoteModels, pickCaptainModel, saveCaptainDefaultModel } from "../captain-model.ts";
import { emptySettings, readCaptain, type StoredCaptain } from "../captain-settings.ts";

const models = [
  { id: "grok-4.7", name: "Grok 4.7", provider: "xai", efforts: [{ id: "high" }, { id: "low" }], context_window: 1000, context_windows: [1000, 2000] },
  { id: "claude-sonnet-4-6", name: "Sonnet", provider: "anthropic", efforts: [{ id: "medium" }], context_window: 500 },
];

describe("captain model", () => {
  it("prefers the shared default, then the last used model", () => {
    assert.equal(pickCaptainModel(models, "claude-sonnet-4-6", "grok-4.7"), "claude-sonnet-4-6");
    assert.equal(pickCaptainModel(models, "", "claude-sonnet-4-6"), "claude-sonnet-4-6");
    assert.equal(pickCaptainModel(models, "gone", ""), "grok-4.7");
    assert.equal(pickCaptainModel([], "", "grok-4.7"), "grok-4.7");
    assert.equal(pickCaptainModel([]), "");
  });

  it("keeps to the providers a server has", () => {
    assert.deepEqual(captainModels(models, ["anthropic"]).map((row) => row.id), ["claude-sonnet-4-6"]);
    assert.equal(captainModels(models, null).length, 2);
    assert.equal(captainModels(models, []).length, 2);
  });

  it("fits effort and context to the model", () => {
    assert.deepEqual(captainModelChoice("grok-4.7", models, { effort: "low", context_window: 2000 }), { model: "grok-4.7", effort: "low", context_window: 2000 });
    assert.deepEqual(captainModelChoice("claude-sonnet-4-6", models, { effort: "low", context_window: 2000 }), { model: "claude-sonnet-4-6", effort: "medium", context_window: 500 });
  });

  it("reads the model a captain runs on", () => {
    const row = readCaptain({ id: "a", settings: { ...emptySettings(), last_model: "old" } } as unknown as StoredCaptain);
    assert.equal(captainModelOf(row, ""), "old");
    assert.equal(captainModelOf(row, "now"), "now");
    assert.equal(captainModelOf({ settings: { model: "fixed" } }, "now"), "fixed");
    assert.equal(captainModelOf(undefined, null), "");
    assert.equal(captainModelOptions(models, "gone").at(-1)?.value, "gone");
  });

  it("remembers the shared default", () => {
    const kept = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) },
    });
    assert.equal(loadCaptainDefaultModel(), "");
    saveCaptainDefaultModel("grok-4.7");
    assert.equal(loadCaptainDefaultModel(), "grok-4.7");
    saveCaptainDefaultModel("");
    assert.equal(loadCaptainDefaultModel(), "");
  });
});

describe("movedRemoteModels", () => {
  it("notices a server captain's model changing elsewhere once", () => {
    const seen = new Map<string, string>();
    const rows = (last_model: string, last_effort = "high") => [
      { id: "a", remote: true, last_model, last_effort },
      { id: "b", remote: false, last_model },
    ];
    assert.deepEqual(movedRemoteModels(seen, rows("grok-4.7")), []);
    assert.deepEqual(movedRemoteModels(seen, []), []);
    assert.deepEqual(movedRemoteModels(seen, rows("grok-4.7")), []);
    assert.deepEqual(movedRemoteModels(seen, rows("grok-4.7", "low")), ["a"]);
    assert.deepEqual(movedRemoteModels(seen, rows("grok-4.7", "low")), []);
  });
});
