import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accountKindLabel,
  accountTail,
  activeAccountLabel,
  claudeLoginCommand,
  defaultAccountLabel,
  defaultAccountNote,
  type ClaudeAccountList,
} from "../claude-accounts.ts";

function list(active: string, accounts: ClaudeAccountList["accounts"] = []): ClaudeAccountList {
  return { active, saved_key: false, accounts };
}

describe("claude accounts", () => {
  it("names only the account marked in use", () => {
    assert.equal(activeAccountLabel(null), null);
    assert.equal(activeAccountLabel(list("default")), null);
    assert.equal(
      activeAccountLabel(
        list("a", [
          { id: "a", label: " Work ", kind: "api", tail: "oken", active: true },
          { id: "b", label: "Personal", kind: "oauth", tail: "", active: false },
        ]),
      ),
      "Work",
    );
    assert.equal(activeAccountLabel(list("missing")), null);
  });

  it("describes a token without repeating it", () => {
    assert.equal(accountKindLabel("api"), "API key");
    assert.equal(accountKindLabel("oauth"), "OAuth token");
    assert.equal(accountKindLabel("other"), "API key");
    assert.equal(accountTail("oken"), "••••oken");
    assert.equal(accountTail("  "), "Token saved");
    assert.equal(defaultAccountNote(true), "Saved key");
    assert.match(defaultAccountNote(false), /Environment or CLI/);
    assert.equal(defaultAccountLabel(" ada@example.com ", false), "ada@example.com");
    assert.equal(defaultAccountLabel("", true), "Saved key");
    assert.equal(defaultAccountLabel(null, false), "Default");
    assert.equal(defaultAccountNote(false, "ada@example.com"), "CLI login");
  });

  it("picks the login command this CLI supports", () => {
    for (const version of ["2.1.41", "2.1.300", "2.2.0", "3.0.0", "", null]) assert.equal(claudeLoginCommand(version), "claude auth login");
    for (const version of ["2.1.40", "2.0.999", "1.9.999"]) assert.equal(claudeLoginCommand(version), "claude");
  });
});
