import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentIdentityLine, agentNameFor, contextWindowForProvider, isClaudeModel, isDeepseekModel, isMinimaxModel, isOpenAiModel, providerFor, providerReadinessChanged, providerReadyFor, providerSetupPrompt } from "../provider.ts";

describe("providerFor", () => {
  it("classifies only the Claude catalog as anthropic", () => {
    assert.equal(providerFor("claude-opus-4-8"), "anthropic");
    assert.equal(providerFor(" claude-sonnet-4-6 "), "anthropic");
    assert.equal(providerFor("claude-haiku-4-5"), "anthropic");
    assert.equal(isClaudeModel("claude-haiku-4-5"), true);
  });

  it("keeps grok and empty ids on xai", () => {
    assert.equal(providerFor("grok-4.6"), "xai");
    assert.equal(providerFor(""), "xai");
    assert.equal(providerFor("claude-opus-4-8-latest"), "anthropic");
    assert.equal(providerFor("claude-sonnet-4-5-20250929"), "anthropic");
    assert.equal(providerFor("not-a-model"), "xai");
    assert.equal(isClaudeModel("not-a-model"), false);
  });

  it("classifies MiniMax text ids and leaves lookalikes on xai", () => {
    assert.equal(providerFor("MiniMax-M3"), "minimax");
    assert.equal(providerFor(" MiniMax-M2.7 "), "minimax");
    assert.equal(providerFor("MiniMax-M3.1-Flash"), "minimax");
    assert.equal(providerFor("MiniMax-M4"), "minimax");
    assert.equal(isMinimaxModel("MiniMax-M2.7-highspeed"), true);
    assert.equal(providerFor("minimax-m3"), "xai");
    assert.equal(providerFor("not-a-model"), "xai");
    assert.equal(isMinimaxModel("not-a-model"), false);
    assert.equal(isMinimaxModel(""), false);
  });

  it("classifies deepseek ids and leaves a bare prefix on xai", () => {
    assert.equal(providerFor("deepseek-flash"), "deepseek");
    assert.equal(providerFor(" deepseek-v4-pro "), "deepseek");
    assert.equal(providerFor("deepseek-future-1"), "deepseek");
    assert.equal(isDeepseekModel("deepseek-flash"), true);
    assert.equal(providerFor("deepseek-"), "xai");
    assert.equal(providerFor("DeepSeek-V4"), "xai");
    assert.equal(isDeepseekModel("deepseek-"), false);
    assert.equal(agentNameFor("deepseek-flash"), "DeepSeek");
    assert.equal(contextWindowForProvider("deepseek-v4-pro"), 1_048_576);
  });

  it("classifies gpt ids as openai and leaves gpt- and grok on xai", () => {
    assert.equal(providerFor("gpt-6.1-sol"), "openai");
    assert.equal(providerFor(" gpt-6-astra "), "openai");
    assert.equal(providerFor("gpt-6.1-terra"), "openai");
    assert.equal(providerFor("gpt-6-luna"), "openai");
    assert.equal(providerFor("gpt-future_1.0"), "openai");
    assert.equal(isOpenAiModel("gpt-6.1-sol"), true);
    assert.equal(providerFor("gpt-"), "xai");
    assert.equal(providerFor("grok-4.6"), "xai");
    assert.equal(isOpenAiModel("gpt-"), false);
    assert.equal(isOpenAiModel(""), false);
  });
});

describe("providerReadyFor", () => {
  const rows = [
    { id: "xai", ready: false, hint: "Install the Grok CLI, or add an xAI API key in Settings." },
    { id: "anthropic", ready: false, hint: "Claude isn’t signed in." },
    { id: "minimax", ready: true, hint: "Using MiniMax" },
    { id: "openai", ready: false, hint: "OpenAI isn’t signed in." },
    { id: "deepseek", ready: false, hint: "DeepSeek isn’t signed in." },
  ];

  it("lets MiniMax send when only MiniMax is signed in", () => {
    assert.deepEqual(providerReadyFor("MiniMax-M3", rows, false), {
      ready: true,
      hint: "Using MiniMax",
    });
    assert.equal(providerReadyFor("MiniMax-M2.7", rows).ready, true);
  });

  it("still blocks Grok and Claude on their own rows", () => {
    assert.deepEqual(providerReadyFor("grok-4.6", rows, false), {
      ready: false,
      hint: "Install the Grok CLI, or add an xAI API key in Settings.",
    });
    assert.equal(providerReadyFor("claude-sonnet-4-6", rows).ready, false);
    assert.equal(providerReadyFor("gpt-6.1-sol", rows).ready, false);
    assert.equal(providerReadyFor("deepseek-flash", rows).ready, false);
  });

  it("uses the Grok flag only when provider rows are missing", () => {
    assert.deepEqual(providerReadyFor("grok-4.6", [], false), { ready: false, hint: "" });
    assert.deepEqual(providerReadyFor("grok-4.6", undefined, true), { ready: true, hint: "" });
    assert.deepEqual(providerReadyFor("MiniMax-M3", undefined, false), { ready: true, hint: "" });
  });

  it("asks for an API key for Claude instead of a sign-in", () => {
    assert.equal(providerSetupPrompt("claude-sonnet-4-6", "continue"), "Sign in to Claude to continue");
    assert.equal(providerSetupPrompt("grok-4.6", "start"), "Sign in to Grok to start");
  });

  it("notices a provider that was signed in elsewhere", () => {
    assert.equal(providerReadinessChanged(rows, rows.map((row) => ({ ...row, hint: "other" }))), false);
    assert.equal(providerReadinessChanged(rows, rows.map((row) => ({ ...row, ready: true }))), true);
    assert.equal(providerReadinessChanged(undefined, rows), true);
  });
});

describe("agentNameFor", () => {
  it("names Claude and Grok and stays quiet otherwise", () => {
    assert.equal(agentNameFor("claude-opus-4-8"), "Claude");
    assert.equal(agentNameFor("claude-haiku-4-5"), "Claude");
    assert.equal(agentNameFor("claude-haiku-4-5-latest"), "Claude");
    assert.equal(agentNameFor("grok-4.6"), "Grok");
    assert.equal(agentNameFor("MiniMax-M3"), "MiniMax");
    assert.equal(agentNameFor("gpt-6.1-sol"), "GPT");
    assert.equal(agentNameFor(""), "");
    assert.equal(agentNameFor("mystery-model"), "");
  });

  it("puts the selected model id in the identity line", () => {
    assert.equal(
      agentIdentityLine("claude-haiku-4-5"),
      "You are Claude (claude-haiku-4-5), a coding agent in TwanAgent.",
    );
    assert.equal(
      agentIdentityLine("grok-4.6"),
      "You are Grok (grok-4.6), a coding agent in TwanAgent.",
    );
    assert.equal(
      agentIdentityLine("MiniMax-M3"),
      "You are MiniMax (MiniMax-M3), a coding agent in TwanAgent.",
    );
    assert.equal(
      agentIdentityLine("gpt-6.1-sol"),
      "You are GPT (gpt-6.1-sol), a coding agent in TwanAgent.",
    );
    assert.equal(agentIdentityLine(""), "You are a coding agent in TwanAgent.");
    assert.equal(agentIdentityLine("mystery-model"), "You are a coding agent in TwanAgent.");
  });
});

describe("contextWindowForProvider", () => {
  it("uses the family window when the catalog did not send one", () => {
    assert.equal(contextWindowForProvider("claude-sonnet-4-6", null), 1_000_000);
    assert.equal(contextWindowForProvider("claude-opus-4-8", 0), 1_000_000);
    assert.equal(contextWindowForProvider("claude-opus-4-8-latest", null), 1_000_000);
    assert.equal(contextWindowForProvider("claude-sonnet-4-5", null), 200_000);
    assert.equal(contextWindowForProvider("claude-haiku-4-5", null), 200_000);
    assert.equal(contextWindowForProvider("MiniMax-M2.7", null), 204_800);
  });

  it("lets a catalog window win and leaves grok unset", () => {
    assert.equal(contextWindowForProvider("claude-sonnet-4-6", 180_000), 180_000);
    assert.equal(contextWindowForProvider("grok-4.6", null), null);
    assert.equal(contextWindowForProvider("MiniMax-M3", null), 1_000_000);
    assert.equal(contextWindowForProvider("gpt-6.1-sol", null), 922_000);
    assert.equal(contextWindowForProvider("gpt-6-luna", 100), 100);
    assert.equal(contextWindowForProvider("MiniMax-M2.7", 200_000), 200_000);
  });
});
