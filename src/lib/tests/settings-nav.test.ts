import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  goToSection,
  isUsageTab,
  SETTINGS_TABS,
  parseSidebarMemory,
  reopenSettings,
  SETTINGS_START,
  settingsFlags,
  settingsTitle,
  sidebarCollapsed,
  storeSidebarMemory,
  toggleSidebar,
} from "../settings-nav.ts";

describe("settings navigation", () => {
  it("reopens on the last section that has no shortcut of its own", () => {
    const mcp = goToSection(SETTINGS_START, "mcp");
    assert.equal(reopenSettings(mcp), mcp);
    const servers = goToSection(goToSection(mcp, "limits"), "servers");
    assert.equal(servers.tab, "servers");
    assert.equal(reopenSettings(servers).tab, "mcp");
  });

  it("lights the shortcut of the open section", () => {
    assert.deepEqual(settingsFlags(true, "limits"), { showServers: false, showUsage: true });
    assert.deepEqual(settingsFlags(true, "servers"), { showServers: true, showUsage: false });
    assert.deepEqual(settingsFlags(false, "usage"), { showServers: false, showUsage: false });
    assert.equal(settingsTitle("usage"), "Usage");
    assert.equal(settingsTitle("limits"), "Limits");
  });

  it("keeps captain analytics with the usage pages", () => {
    const group = SETTINGS_TABS.filter((row) => row.group === "Usage").map((row) => row.id);
    assert.deepEqual(group, ["usage", "captains", "limits"]);
    assert.deepEqual(SETTINGS_TABS.filter((row) => isUsageTab(row.id)).map((row) => row.id), group);
    assert.equal(settingsFlags(true, "captains").showUsage, true);
  });

  it("remembers a collapsed sidebar for usage apart from the rest", () => {
    const start = parseSidebarMemory(null);
    assert.equal(sidebarCollapsed(start, "usage"), false);
    const memory = toggleSidebar(start, "usage");
    assert.equal(sidebarCollapsed(memory, "limits"), true);
    assert.equal(sidebarCollapsed(memory, "providers"), false);
    assert.deepEqual(parseSidebarMemory(storeSidebarMemory(memory)), memory);
    const both = toggleSidebar(memory, "mcp");
    assert.deepEqual(parseSidebarMemory(storeSidebarMemory(both)), { usage: true, rest: true });
  });
});
