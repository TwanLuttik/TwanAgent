import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatTokenPrice, modelPrice, modelPriceLabel } from "../model-price.ts";

describe("modelPrice", () => {
  it("prices the models shown in the selector", () => {
    assert.deepEqual(modelPrice("claude-opus-4-5", "Opus 4.5"), { input: 5, output: 25 });
    assert.deepEqual(modelPrice("MiniMax-M4", "MiniMax M4"), { input: 0.8, output: 3.1 });
    assert.deepEqual(modelPrice("MiniMax-M3.1-Flash", "M3.1 Flash"), { input: 0.15, output: 0.6 });
    assert.deepEqual(modelPrice("MiniMax-M3", "M3"), { input: 0.3, output: 1.2 });
    assert.deepEqual(modelPrice("gpt-6-astra", "6 Astra"), { input: 10, output: 50 });
    assert.deepEqual(modelPrice("gpt-6.1-sol", "6.1 Sol"), { input: 2, output: 10 });
    assert.deepEqual(modelPrice("gpt-6.1-terra", "6.1 Terra"), { input: 1, output: 5 });
    assert.deepEqual(modelPrice("gpt-6-luna", "6 Luna"), { input: 0.1, output: 0.5 });
    assert.deepEqual(modelPrice("grok-5-beta", "My model"), { input: 1, output: 3 });
    assert.equal(modelPrice("grok-5", "Grok 5"), null);
  });

  it("does not treat M3.1 as M3", () => {
    assert.equal(modelPrice("MiniMax-M3.1", "M3.1"), null);
  });

  it("formats both rates with a space and a dollar sign on each", () => {
    assert.equal(formatTokenPrice(10), "$10");
    assert.equal(formatTokenPrice(0.8), "$0.80");
    assert.equal(modelPriceLabel({ input: 0.8, output: 3.1 }), "$0.80 / $3.10");
    assert.equal(modelPriceLabel({ input: 10, output: 50 }), "$10 / $50");
  });
});
