import assert from "node:assert/strict";
import { test } from "node:test";
import { modelSections, stepRow } from "../model-menu.ts";

const models = [
  { id: "grok-4", name: "Grok 4" },
  { id: "claude-opus", name: "Opus 5" },
  { id: "claude-haiku", name: "Haiku 5" },
];
const group = (model: { id: string }) => (model.id.startsWith("grok") ? { key: "xai", label: "Grok" } : { key: "anthropic", label: "Claude" });
const shape = (favorites: string[], query = "") =>
  modelSections(models, favorites, query, group).map((section) => [section.key, section.models.map((model) => model.id)]);

test("models group by provider, with favorites on top in their saved order", () => {
  assert.deepEqual(shape([]), [["xai", ["grok-4"]], ["anthropic", ["claude-opus", "claude-haiku"]]]);
  assert.deepEqual(shape(["claude-haiku", "gone", "grok-4"])[0], ["favorites", ["claude-haiku", "grok-4"]]);
});

test("search matches providers and shows each model once", () => {
  assert.deepEqual(shape(["claude-haiku"], "claude 5"), [["favorites", ["claude-haiku"]], ["anthropic", ["claude-opus"]]]);
  assert.deepEqual(shape([], "nothing"), []);
});

test("arrow keys wrap around", () => {
  assert.equal(stepRow(["a", "b"], null, 1), "a");
  assert.equal(stepRow(["a", "b"], null, -1), "b");
  assert.equal(stepRow(["a", "b"], "b", 1), "a");
  assert.equal(stepRow([], null, 1), null);
});
