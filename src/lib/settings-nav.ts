export type SettingsTab =
  | "appearance"
  | "browser"
  | "providers"
  | "voice"
  | "usage"
  | "captains"
  | "limits"
  | "projects"
  | "servers"
  | "mobile"
  | "permissions"
  | "credentials"
  | "macros"
  | "mcp"
  | "storage";

export type SettingsSection = {
  id: SettingsTab;
  label: string;
  /** Heading over the page, where the sidebar label leans on its group. */
  title?: string;
  icon: string;
  group: string;
};

export const SETTINGS_TABS: readonly SettingsSection[] = [
  { id: "appearance", label: "Appearance", icon: "settings.appearance", group: "General" },
  { id: "browser", label: "Browser", icon: "settings.browser", group: "General" },
  { id: "providers", label: "Providers", icon: "settings.providers", group: "Models" },
  { id: "voice", label: "Voice", icon: "settings.voice", group: "Models" },
  { id: "usage", label: "Overview", title: "Usage", icon: "settings.usage", group: "Usage" },
  { id: "captains", label: "Captains", title: "Captain usage", icon: "person.2", group: "Usage" },
  { id: "limits", label: "Limits", icon: "settings.limits", group: "Usage" },
  { id: "projects", label: "Projects", icon: "settings.projects", group: "System" },
  { id: "servers", label: "Servers", icon: "settings.servers", group: "System" },
  { id: "mobile", label: "Mobile", icon: "settings.mobile", group: "System" },
  { id: "permissions", label: "Permissions", icon: "settings.permissions", group: "System" },
  { id: "credentials", label: "Credentials", icon: "settings.credentials", group: "System" },
  { id: "macros", label: "Macros", icon: "bolt", group: "System" },
  { id: "mcp", label: "MCP", icon: "settings.mcp", group: "System" },
  { id: "storage", label: "Storage", icon: "settings.storage", group: "System" },
];

export function settingsTitle(tab: SettingsTab): string {
  const section = SETTINGS_TABS.find((row) => row.id === tab);
  return section?.title ?? section?.label ?? "";
}

export type UsageTab = "usage" | "captains" | "limits";

export function isUsageTab(tab: SettingsTab): tab is UsageTab {
  return tab === "usage" || tab === "captains" || tab === "limits";
}

/** The open section, and the one the Settings button goes back to after a shortcut. */
export type SettingsNav = { tab: SettingsTab; home: SettingsTab };

export const SETTINGS_START: SettingsNav = { tab: "providers", home: "providers" };

export function goToSection(nav: SettingsNav, tab: SettingsTab): SettingsNav {
  if (nav.tab === tab) return nav;
  const shortcut = isUsageTab(tab) || tab === "servers";
  return { tab, home: shortcut ? nav.home : tab };
}

/** Usage and Servers have their own buttons, so Settings does not reopen on them. */
export function reopenSettings(nav: SettingsNav): SettingsNav {
  return goToSection(nav, nav.home);
}

/** Which shortcuts are lit while Settings is open. */
export function settingsFlags(open: boolean, tab: SettingsTab): { showServers: boolean; showUsage: boolean } {
  return { showServers: open && tab === "servers", showUsage: open && isUsageTab(tab) };
}

/** Usage and the other sections each remember whether their sidebar is collapsed. */
export type SidebarMemory = { usage: boolean; rest: boolean };

export function sidebarCollapsed(memory: SidebarMemory, tab: SettingsTab): boolean {
  return isUsageTab(tab) ? memory.usage : memory.rest;
}

export function toggleSidebar(memory: SidebarMemory, tab: SettingsTab): SidebarMemory {
  return isUsageTab(tab) ? { ...memory, usage: !memory.usage } : { ...memory, rest: !memory.rest };
}

export function parseSidebarMemory(raw: string | null): SidebarMemory {
  const parts = (raw ?? "").split(",");
  return { usage: parts.includes("usage"), rest: parts.includes("rest") };
}

export function storeSidebarMemory(memory: SidebarMemory): string {
  return (["usage", "rest"] as const).filter((key) => memory[key]).join(",");
}
