import type { SidebarBot } from "./all-projects.ts";

/** Empty id is this Mac. A server id is that paired machine. */
export type BotMachine = {
  id: string;
  name: string;
  ready: boolean;
};

export type BotHomeTask = {
  id: string;
  project: string;
  /** This Mac's folder for the project. Empty means `project` is already that folder. */
  desktop_path?: string;
  title: string;
  status: string;
};

/** One bot and the machine that stores its thread and notes. */
export type DesktopBot = {
  id: string;
  title: string;
  instructions: string;
  created_at: string;
  updated_at: string;
  home: string;
  home_name: string;
  archived?: boolean;
  tasks: BotHomeTask[];
};

export const THIS_MAC = "";
export const THIS_MAC_NAME = "This Mac";

type HomeSnapshot = {
  bots: DesktopBot[];
  machines: BotMachine[];
  ready: boolean;
};

const listeners = new Set<() => void>();
let snapshot: HomeSnapshot = { bots: [], machines: [], ready: false };

export function botHomeSnapshot(): HomeSnapshot {
  return snapshot;
}

export function subscribeBotHomes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishBotHomes(bots: DesktopBot[], machines: BotMachine[]): void {
  snapshot = { bots, machines, ready: true };
  for (const listener of listeners) listener();
}

export function upsertBotHome(row: DesktopBot): void {
  snapshot = {
    ...snapshot,
    ready: true,
    bots: [row, ...snapshot.bots.filter((item) => item.id !== row.id)],
  };
  for (const listener of listeners) listener();
}

/** This Mac is always first. A home that is missing from the list stays visible. */
export function machineChoices(rows: readonly BotMachine[], current?: { id: string; name: string }): BotMachine[] {
  const mac = rows.find((row) => row.id === THIS_MAC) ?? { id: THIS_MAC, name: THIS_MAC_NAME, ready: true };
  const rest = rows.filter((row) => row.id !== THIS_MAC);
  const choices = [{ ...mac, name: mac.name.trim() || THIS_MAC_NAME }, ...rest];
  if (current && !choices.some((row) => row.id === current.id)) {
    return [{ id: current.id, name: current.name.trim() || "Server", ready: false }, ...choices];
  }
  return choices;
}

/** A missing status is still running. Done and failed are idle. */
/** The folder this app can open. A server path stays on `project` for the bot. */
export function taskOpenPath(task: { project: string; desktop_path?: string }): string {
  const desktop = task.desktop_path?.trim() ?? "";
  return desktop || task.project;
}

export function taskIsRunning(status: string | undefined): boolean {
  const value = (status ?? "").trim();
  return value === "" || value === "running";
}

export function moveBlocked(tasks: readonly { status?: string }[]): boolean {
  return tasks.some((task) => taskIsRunning(task.status));
}

export function sidebarBotHomes(
  rows: readonly DesktopBot[],
  runningIds: Readonly<Record<string, unknown>> = {},
  needsYouIds: ReadonlySet<string> = new Set(),
): SidebarBot[] {
  const mapped = rows
    .filter((row) => row.archived !== true)
    .map((row) => {
      const needsYou = row.tasks.some((task) => needsYouIds.has(task.id));
      const running = row.tasks.some((task) => task.id in runningIds);
      return {
        id: row.id,
        title: (row.title || "Bot").trim() || "Bot",
        path: "",
        project: row.home_name.trim() || THIS_MAC_NAME,
        mark: needsYou ? ("needs-you" as const) : running ? ("running" as const) : ("" as const),
        updated: row.updated_at ?? "",
      };
    });
  mapped.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.title.localeCompare(b.title)));
  return mapped.map(({ updated: _updated, ...bot }) => bot);
}

/** Homes win. A project bot that has not been lifted yet stays in the list. */
export function mergeSidebarBots(homes: readonly SidebarBot[], legacy: readonly SidebarBot[]): SidebarBot[] {
  const seen = new Set(homes.map((row) => row.id));
  return [...homes, ...legacy.filter((row) => !seen.has(row.id))];
}

export function withoutConversationIds<T extends { conversations: { id: string }[] }>(
  groups: readonly T[],
  ids: readonly string[],
): T[] {
  const drop = new Set(ids);
  if (drop.size === 0) return [...groups];
  return groups.map((group) => ({
    ...group,
    conversations: group.conversations.filter((row) => !drop.has(row.id)),
  }));
}
