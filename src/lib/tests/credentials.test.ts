import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainActivityLabel, captainCanUseTool, teammateCanUseTool } from "../captain.ts";
import { runtimeStatus } from "../captain-member.ts";
import {
  accessHint,
  credentialName,
  credentialNameError,
  credentialValueError,
  credentialVariable,
  freshOutput,
  linkHost,
  projectLabel,
  promptTitle,
  terminalLink,
  usedLabel,
} from "../credentials.ts";
import { toolDeniedByPermission } from "../permission.ts";
import { formatRelativeAge } from "../relative-time.ts";
import { toolDetail, toolSummary } from "../tool-text.ts";

describe("credentials", () => {
  it("turns names into environment variables", () => {
    assert.equal(credentialName(" $npm-token "), "NPM_TOKEN");
    assert.equal(credentialName("stripe api.key"), "STRIPE_API_KEY");
    assert.equal(credentialNameError("npm token"), "");
    for (const bad of ["", "1ABC", "A=B", "A".repeat(65)]) assert.notEqual(credentialNameError(bad), "");
    assert.notEqual(credentialValueError("  abc "), "");
    assert.equal(credentialValueError("123456"), "");
    assert.equal(credentialVariable("X"), "$X");
    assert.equal(credentialVariable("X", true), "%X%");
  });

  it("labels prompts, projects, and use", () => {
    const base = { kind: "enter" as const, phase: "waiting" as const, names: ["NPM_TOKEN"], reason: "", replace: false, once: false };
    assert.equal(promptTitle(base), "NPM_TOKEN needed");
    assert.equal(promptTitle({ ...base, replace: true }), "Replace NPM_TOKEN");
    assert.equal(promptTitle({ ...base, kind: "use" }), "Allow this command to use NPM_TOKEN?");
    assert.equal(promptTitle({ ...base, kind: "terminal", reason: "Publish" }), "Publish");
    assert.equal(projectLabel(""), "All projects");
    assert.equal(projectLabel("/Users/me/app/"), "app");
    assert.equal(projectLabel("C:\\code\\app"), "app");
    assert.match(accessHint("once", "always"), /forgotten/);
    assert.equal(linkHost("https://www.npmjs.com/settings"), "npmjs.com");
    assert.equal(usedLabel(0, formatRelativeAge), "Never used");
    assert.equal(usedLabel(Date.now(), formatRelativeAge), "Used just now");
    assert.equal(usedLabel(Date.now() - 3 * 3600_000, formatRelativeAge), "Used 3h ago");
  });

  it("skips terminal output it already has", () => {
    assert.equal(freshOutput(0, { at: 0, data: "abc" }), "abc");
    assert.equal(freshOutput(2, { at: 0, data: "abc" }), "c");
    assert.equal(freshOutput(5, { at: 0, data: "abc" }), "");
  });

  it("finds the approval link in terminal output", () => {
    const out = "Authenticate your account at:\r\n\u001b[36mhttps://www.npmjs.com/auth/cli/abc-123\u001b[39m\r\nPress ENTER to open in the browser...";
    assert.equal(terminalLink(out), "https://www.npmjs.com/auth/cli/abc-123");
    assert.equal(terminalLink("see https://github.com/npm/cli/releases/tag/v11"), "");
    assert.equal(terminalLink("Go to (https://github.com/login/device)."), "https://github.com/login/device");
    assert.equal(terminalLink("nothing here"), "");
  });

  it("names the tools and keeps them to agents that run commands", () => {
    const call = { id: "1", name: "request_credential", arguments: JSON.stringify({ name: "npm token", reason: "To publish" }) };
    assert.equal(toolSummary(call.name, { name: "npm token" }), "Credential NPM_TOKEN");
    assert.equal(toolDetail(call), "To publish");
    assert.equal(toolSummary("run_interactive", { description: "Publish" }), "Run Publish");
    assert.equal(captainActivityLabel("Ada", runtimeStatus(call)), "Ada needs a credential");
    for (const tool of ["request_credential", "run_interactive"]) {
      assert.ok(captainCanUseTool(tool));
      assert.ok(teammateCanUseTool("builder", tool));
      assert.ok(!teammateCanUseTool("scout", tool));
      assert.ok(toolDeniedByPermission("read-only", tool));
    }
  });
});
