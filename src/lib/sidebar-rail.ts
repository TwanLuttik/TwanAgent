import { chatInProjectScope, favoriteProjectsFirst, isSameProject, nestGroupedProjects, projectScopePaths, type ProjectGroupRow, type SidebarThread } from "./all-projects.ts";
import { folderName, projectKey, type ProjectRow } from "./project-rows.ts";

export type RailStatus = { running: number; unseen: number };

export type RailProject = {
  key: string;
  path: string;
  name: string;
  remote: boolean;
  missing: boolean;
  /** Server name, empty on this computer. */
  server: string;
  group: boolean;
  favorite: boolean;
  /** Two letters that tell this project apart when it has no logo. */
  initials: string;
  /** This project, its worktrees, and for a group its members. */
  scope: string[];
  threads: SidebarThread[];
};

function words(name: string): string[] {
  return name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function pair(a: string, b: string): string {
  return a.toUpperCase() + b.toLowerCase();
}

/** Best initials first: "example-project" gives "Ep", then "Ex" and so on. */
export function initialsOptions(name: string): string[] {
  const parts = words(name).map((word) => Array.from(word));
  if (!parts.length) return ["?"];
  const [first, second] = parts;
  const out: string[] = [];
  const digits = name.match(/\d+$/)?.[0];
  // "test2" and "test3" only differ at the end.
  if (digits && /\p{L}/u.test(first[0])) out.push(pair(first[0], digits.slice(-1)));
  if (second) out.push(pair(first[0], second[0]));
  for (const letter of Array.from(parts.flat()).slice(1)) out.push(pair(first[0], letter));
  if (!out.length) out.push(first[0].toUpperCase());
  return [...new Set(out)];
}

/** Each name keeps its first choice unless an earlier project took it. */
export function railInitials(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const options = initialsOptions(name);
    const initials = options.find((option) => !taken.has(option.toLowerCase())) ?? options[0];
    taken.add(initials.toLowerCase());
    return initials;
  });
}

/** One entry per top-level project, favorites first. */
export function railProjects(
  projects: readonly ProjectRow[],
  groups: ProjectGroupRow[],
  threads: readonly SidebarThread[],
  worktrees: readonly (readonly { path: string; main?: boolean }[])[],
  favorites: readonly string[],
): RailProject[] {
  const nested = nestGroupedProjects([...projects], groups);
  const top = favoriteProjectsFirst(nested.top, favorites);
  const initials = railInitials(top.map((row) => row.name || folderName(row.path)));
  const used = new Set<string>();
  return top.map((row, index) => {
    const key = projectKey(row.path);
    const members = (nested.byGroup.get(key) ?? []).map((member) => member.path);
    const scope = [row.path, ...members].flatMap((path) => projectScopePaths(path, worktrees));
    const own = threads.filter((thread) => {
      if (used.has(thread.id) || !chatInProjectScope(thread, scope)) return false;
      used.add(thread.id);
      return true;
    });
    return {
      key,
      path: row.path,
      name: row.name || folderName(row.path),
      remote: Boolean(row.remote || row.server),
      missing: Boolean(row.missing),
      server: row.server?.machineName?.trim() || row.server?.host?.trim() || "",
      group: nested.byGroup.has(key),
      favorite: favorites.some((path) => isSameProject(path, row.path)),
      initials: initials[index],
      scope,
      threads: own,
    };
  });
}

/** Running chats, then unseen replies, then the rest in their own order. */
export function railOrder<T extends { id: string }>(
  threads: readonly T[],
  running: Readonly<Record<string, unknown>>,
  unseen: ReadonlySet<string>,
): T[] {
  const rank = (id: string) => (id in running ? 0 : unseen.has(id) ? 1 : 2);
  return [...threads].sort((a, b) => rank(a.id) - rank(b.id));
}

export function railStatus(
  threads: readonly { id: string }[],
  running: Readonly<Record<string, unknown>>,
  unseen: ReadonlySet<string>,
): RailStatus {
  let live = 0;
  let fresh = 0;
  for (const { id } of threads) {
    if (id in running) live++;
    else if (unseen.has(id)) fresh++;
  }
  return { running: live, unseen: fresh };
}

/** "2 running · 1 new reply", or how many chats there are. */
export function railSummary(total: number, status: RailStatus): string {
  const parts: string[] = [];
  if (status.running) parts.push(`${status.running} running`);
  if (status.unseen) parts.push(`${status.unseen} new ${status.unseen === 1 ? "reply" : "replies"}`);
  if (parts.length) return parts.join(" · ");
  if (!total) return "No chats yet";
  return `${total} ${total === 1 ? "chat" : "chats"}`;
}
