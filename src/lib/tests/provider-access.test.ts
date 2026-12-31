import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROVIDER_ACCESS, providerAccessLine } from "../provider-access.ts";

describe("provider access", () => {
  it("names CLI and token for every provider", () => {
    assert.deepEqual(
      PROVIDER_ACCESS.map((access) => access.id),
      ["xai", "anthropic", "minimax", "openai", "deepseek"],
    );
    for (const access of PROVIDER_ACCESS) {
      assert.deepEqual(
        access.methods.map((method) => method.id),
        ["cli", "token"],
      );
      assert.ok(access.summary.trim());
    }
  });

  it("keeps the token as the allowed developer login", () => {
    for (const access of PROVIDER_ACCESS) {
      const token = access.methods.find((method) => method.id === "token");
      assert.equal(token?.state, "yes");
    }
    assert.equal(PROVIDER_ACCESS.find((access) => access.id === "anthropic")?.methods[0]?.state, "yes");
    assert.equal(PROVIDER_ACCESS.find((access) => access.id === "openai")?.methods[0]?.state, "no");
    assert.equal(PROVIDER_ACCESS.find((access) => access.id === "deepseek")?.methods[0]?.state, "no");
    assert.match(providerAccessLine(PROVIDER_ACCESS[3]), /CLI No · Token Yes/);
  });
});
