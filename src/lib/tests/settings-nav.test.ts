import { describe, expect, it } from "bun:test";
import { visibleSettingsTabs } from "../settings-nav";

const tabs = [
  { id: "appearance", label: "Appearance", hint: "Theme and display", group: "General" },
  { id: "providers", label: "Providers", hint: "Grok, Claude, MiniMax, and OpenAI", group: "Models" },
  { id: "projects", label: "Projects", hint: "On this Mac and in the cloud", group: "System" },
];

describe("settings nav search", () => {
  it("keeps every page when the search is empty", () => {
    expect(visibleSettingsTabs(tabs, "  ").map((tab) => tab.id)).toEqual(["appearance", "providers", "projects"]);
  });

  it("matches a page name, its hint, or its group", () => {
    expect(visibleSettingsTabs(tabs, "cloud").map((tab) => tab.id)).toEqual(["projects"]);
    expect(visibleSettingsTabs(tabs, "models").map((tab) => tab.id)).toEqual(["providers"]);
    expect(visibleSettingsTabs(tabs, "nope")).toEqual([]);
  });
});
