import { folderName } from "./core.ts";

export type SettingsProjectSource = {
  name: string;
  path: string;
  remote?: boolean;
  server?: { machineName?: string; host?: string; remotePath?: string } | null;
  conversations?: readonly { kind?: string | null; parent_id?: string | null; archived?: boolean }[];
};

export type SettingsProjectPlace = "local" | "cloud";

export type SettingsProject = {
  name: string;
  path: string;
  place: SettingsProjectPlace;
  /** Machine name for a cloud project. Empty on this Mac. */
  machine: string;
  /** Path on the cloud machine. Empty for a local folder. */
  remotePath: string;
  chats: number;
};

/** Split the sidebar's project list. Cloud rows are the ones already marked from the local machine table. */
export function settingsProjectLists(groups: readonly SettingsProjectSource[]): {
  local: SettingsProject[];
  cloud: SettingsProject[];
} {
  const local: SettingsProject[] = [];
  const cloud: SettingsProject[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const path = group.path.trim();
    if (!path) continue;
    const key = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const place: SettingsProjectPlace = group.remote ? "cloud" : "local";
    const row: SettingsProject = {
      name: group.name.trim() || folderName(path),
      path,
      place,
      machine: place === "cloud" ? group.server?.machineName?.trim() || group.server?.host?.trim() || "Cloud" : "",
      remotePath: place === "cloud" ? group.server?.remotePath?.trim() || "" : "",
      chats: (group.conversations ?? []).filter(
        (chat) => chat.kind !== "subagent" && chat.kind !== "bot" && !chat.parent_id?.trim() && !chat.archived,
      ).length,
    };
    (place === "cloud" ? cloud : local).push(row);
  }
  const byName = (a: SettingsProject, b: SettingsProject) => a.name.localeCompare(b.name);
  local.sort(byName);
  cloud.sort(byName);
  return { local, cloud };
}
