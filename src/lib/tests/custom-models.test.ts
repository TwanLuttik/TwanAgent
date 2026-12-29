import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  agentNameFor,
  contextWindowForProvider,
  customModelsFor,
  isOpenAiModel,
  knownProviderFor,
  parseContextWindow,
  providerFor,
  providerReadyFor,
  setCustomModels,
  type CustomModel,
} from "../provider.ts";
import { formatModelName } from "../usage.ts";

function row(id: string, provider: CustomModel["provider"], extra: Partial<CustomModel> = {}): CustomModel {
  return { id, provider, name: "", context_window: null, removed: false, ...extra };
}

describe("custom models", () => {
  afterEach(() => setCustomModels([]));

  it("routes a custom id to its provider", () => {
    setCustomModels([row("codex-x", "openai", { name: "Codex X" }), row("preview-1", "anthropic")]);
    assert.equal(providerFor(" codex-x "), "openai");
    assert.ok(isOpenAiModel("codex-x"));
    assert.equal(providerReadyFor("codex-x", [{ id: "openai", ready: false }], true).ready, false);
    assert.equal(contextWindowForProvider("preview-1"), 200_000);
    assert.equal(formatModelName("codex-x"), "Codex X");
    assert.equal(formatModelName("preview-1"), "preview-1");
  });

  it("uses the saved context window", () => {
    setCustomModels([row("preview-2", "xai", { context_window: 128_000 })]);
    assert.equal(contextWindowForProvider("preview-2"), 128_000);
    assert.equal(knownProviderFor("preview-2"), "xai");
    assert.equal(agentNameFor("preview-2"), "Grok");
    assert.equal(knownProviderFor("something-else"), null);
  });

  it("keeps routing a removed model", () => {
    setCustomModels([row("gone", "deepseek", { removed: true })]);
    assert.equal(providerFor("gone"), "deepseek");
    assert.deepEqual(customModelsFor("deepseek"), []);
  });

  it("lets a known prefix win over a conflicting route", () => {
    setCustomModels([row("claude-future", "openai", { context_window: 10_000 })]);
    assert.equal(providerFor("claude-future"), "anthropic");
    assert.equal(contextWindowForProvider("claude-future"), 200_000);
  });

  it("reads context window shorthand", () => {
    assert.equal(parseContextWindow(" "), null);
    assert.equal(parseContextWindow("200,000"), 200_000);
    assert.equal(parseContextWindow("200K"), 200_000);
    assert.equal(parseContextWindow("1.5m"), 1_500_000);
    assert.ok(Number.isNaN(parseContextWindow("lots")));
  });
});
