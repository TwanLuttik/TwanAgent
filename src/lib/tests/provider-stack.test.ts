import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { holdSidebarModel, logoModel, pinSidebarModel, providerStackTip, providersBehind, rememberUsedModels, replyModelsUsed } from "../provider-stack.ts";

describe("rememberUsedModels", () => {
  it("starts a list with the first model", () => {
    assert.deepEqual(rememberUsedModels(null, "grok-4.7"), ["grok-4.7"]);
    assert.deepEqual(rememberUsedModels([], "  claude-sonnet-4-6  "), ["claude-sonnet-4-6"]);
  });

  it("replaces a model from the same provider and keeps it last", () => {
    assert.deepEqual(rememberUsedModels(["grok-4.6"], "grok-4.7"), ["grok-4.7"]);
    assert.deepEqual(rememberUsedModels(["grok-4.6", "claude-sonnet-4-6"], "grok-4.7"), [
      "claude-sonnet-4-6",
      "grok-4.7",
    ]);
  });

  it("appends a new provider and leaves older ones in front of it", () => {
    assert.deepEqual(rememberUsedModels(["grok-4.7"], "claude-sonnet-4-6"), ["grok-4.7", "claude-sonnet-4-6"]);
    assert.deepEqual(rememberUsedModels(["grok-4.7", "claude-sonnet-4-6"], "gpt-6.1-sol"), [
      "grok-4.7",
      "claude-sonnet-4-6",
      "gpt-6.1-sol",
    ]);
  });

  it("moves a provider back to the end when the chat returns to it", () => {
    assert.deepEqual(
      rememberUsedModels(["grok-4.7", "claude-sonnet-4-6", "gpt-6.1-sol"], "MiniMax-M3"),
      ["grok-4.7", "claude-sonnet-4-6", "gpt-6.1-sol", "MiniMax-M3"],
    );
    assert.deepEqual(
      rememberUsedModels(["grok-4.7", "claude-sonnet-4-6", "gpt-6.1-sol", "MiniMax-M3"], "grok-4.6"),
      ["claude-sonnet-4-6", "gpt-6.1-sol", "MiniMax-M3", "grok-4.6"],
    );
  });

  it("drops blanks and collapses duplicate providers, keeping the latest id", () => {
    assert.deepEqual(rememberUsedModels(["", " grok-4.6 ", "grok-4.7", "  "], ""), ["grok-4.7"]);
    assert.deepEqual(rememberUsedModels(["grok-4.6", "claude-opus-4-8", "grok-4.7"], null), [
      "claude-opus-4-8",
      "grok-4.7",
    ]);
  });
});

describe("logoModel", () => {
  it("shows the last sent model, not a composer model that has not been sent", () => {
    assert.equal(logoModel("gpt-6.1-sol", ["grok-4.7", "claude-sonnet-4-6"]), "claude-sonnet-4-6");
    assert.equal(logoModel("gpt-6.1-sol", []), "gpt-6.1-sol");
    assert.equal(logoModel("  grok-4.7  ", null), "grok-4.7");
  });
});

describe("pinSidebarModel", () => {
  it("keeps the sidebar on the model already shown when the composer changes", () => {
    const pinned = pinSidebarModel(undefined, "grok-4.7", "claude-haiku-4-5");
    assert.deepEqual(pinned, ["grok-4.7"]);
    assert.equal(logoModel("claude-haiku-4-5", pinned), "grok-4.7");
    assert.equal(pinSidebarModel(["grok-4.7"], "claude-haiku-4-5", "gpt-6.1-sol"), null);
    assert.equal(logoModel("gpt-6.1-sol", ["grok-4.7"]), "grok-4.7");
    assert.equal(pinSidebarModel([], "grok-4.7", "grok-4.7"), null);
    assert.equal(pinSidebarModel([], "", "claude-haiku-4-5"), null);
  });
});

describe("holdSidebarModel", () => {
  it("freezes an empty list on the model already shown", () => {
    assert.deepEqual(holdSidebarModel([], "grok-4.7"), ["grok-4.7"]);
    assert.deepEqual(holdSidebarModel(null, "  claude-sonnet-4-6 "), ["claude-sonnet-4-6"]);
  });

  it("does not move a list that is already there", () => {
    assert.equal(holdSidebarModel(["grok-4.7", "claude-sonnet-4-6"], "gpt-6.1-sol"), null);
    assert.equal(holdSidebarModel([], ""), null);
    assert.equal(holdSidebarModel(null, "  "), null);
  });
});

describe("replyModelsUsed", () => {
  it("keeps reply models in order and ignores the composer, users, and errors", () => {
    assert.deepEqual(
      replyModelsUsed([
        { role: "user", content: "hi", model: "gpt-6.1-sol" },
        { role: "assistant", content: "from grok", model: "grok-4.7" },
        { role: "assistant", content: "still grok", model: "grok-4.6" },
        { role: "assistant", content: "failed", model: "gpt-6.1-sol", error: true },
        { role: "assistant", content: "from claude", model: " claude-sonnet-4-6 " },
      ]),
      ["grok-4.6", "claude-sonnet-4-6"],
    );
    assert.deepEqual(replyModelsUsed(null), []);
    assert.deepEqual(replyModelsUsed([{ role: "assistant", content: "unstamped" }]), []);
  });
});

describe("providersBehind", () => {
  it("shows nothing behind a chat that has only used its current provider", () => {
    assert.deepEqual(providersBehind("grok-4.7", ["grok-4.7"]), []);
    assert.deepEqual(providersBehind("grok-4.7", null), []);
    assert.deepEqual(providersBehind("", ["grok-4.7", "claude-sonnet-4-6"]), []);
  });

  it("keeps only the provider that replied immediately before this one", () => {
    assert.deepEqual(providersBehind("claude-sonnet-4-6", ["grok-4.7", "claude-sonnet-4-6"]), ["grok-4.7"]);
    assert.deepEqual(providersBehind("gpt-6.1-sol", ["grok-4.7", "claude-sonnet-4-6", "gpt-6.1-sol"]), [
      "claude-sonnet-4-6",
    ]);
  });

  it("hides the current provider even when the saved list still names an older model", () => {
    assert.deepEqual(providersBehind("grok-4.6", ["grok-4.7", "claude-sonnet-4-6", "gpt-6.1-sol"]), ["gpt-6.1-sol"]);
  });
});

describe("providerStackTip", () => {
  it("names only the current model when nothing is behind it", () => {
    assert.equal(providerStackTip("grok-4.7", []), "grok-4.7");
    assert.equal(providerStackTip("claude-sonnet-4-6", []), "Claude Sonnet 4.6");
  });

  it("names the providers behind the current model, closest first", () => {
    assert.equal(providerStackTip("grok-4.7", ["claude-sonnet-4-6", "gpt-6.1-sol"]), "grok-4.7 · Claude, GPT");
    assert.equal(providerStackTip("MiniMax-M3", ["grok-4.6"]), "MiniMax M3 · Grok");
  });
});
