import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleSettingsTabs } from "../settings-nav.ts";

const tabs = [
  { id: "appearance", label: "Appearance", hint: "Theme and display", group: "General" },
  { id: "providers", label: "Providers", hint: "Grok, Claude, MiniMax, and OpenAI", group: "Models" },
  { id: "projects", label: "Projects", hint: "On this Mac and in the cloud", group: "System" },
];

describe("settings nav search", () => {
  it("keeps every page when the search is empty", () => {
    assert.deepEqual(visibleSettingsTabs(tabs, "  ").map((tab) => tab.id), ["appearance", "providers", "projects"]);
  });

  it("matches a page name, its hint, or its group", () => {
    assert.deepEqual(visibleSettingsTabs(tabs, "cloud").map((tab) => tab.id), ["projects"]);
    assert.deepEqual(visibleSettingsTabs(tabs, "models").map((tab) => tab.id), ["providers"]);
    assert.deepEqual(visibleSettingsTabs(tabs, "nope"), []);
  });
});
