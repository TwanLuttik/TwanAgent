import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ListSkeleton } from "../../components/Skeleton";
import { Button } from "../../components/Button";
import { RemoveGroupDialog } from "../../components/GroupProjectsDialog";
import {
  DeleteProjectDialog,
  LocateFolderDialog,
  ProjectContextMenu,
  type ProjectDeleteMode,
} from "../../components/projects/ProjectDialogs";
import { Symbol } from "../../components/Symbol";
import { Segmented } from "../../components/ui/nav";
import { controlTransition } from "../../components/ui/styles";
import { isAppProject, isProjectFavorite, isSameProject, toggleProjectFavorite } from "../../lib/all-projects";
import { cn } from "../../lib/cn";
import { projectKey } from "../../lib/core";
import { bumpFileRefresh } from "../../lib/file-structure";
import { loadProjectFavorites, PROJECT_PATHS_EVENT, saveProjectFavorites } from "../../lib/prefs";
import { publishProjectGroups, useProjectGroups } from "../../lib/project-groups";
import {
  activeLabel,
  arrangeSettingsProjects,
  countLabel,
  SETTINGS_PROJECT_SORTS,
  settingsProjectLists,
  settingsProjectsByMachine,
  shortPath,
  type SettingsProject,
  type SettingsProjectItem,
  type SettingsProjectSort,
  type SettingsWorktrees,
} from "../../lib/settings-projects";
import * as api from "../../lib/tauri";
import { chatHasRunningTurn } from "../../lib/turn";
import {
  groupProjectsByWorktree,
  publishedWorktreeChats,
  publishWorktreeList,
  subscribeWorktreeLists,
  tabProjectKey,
  withoutLinkedWorktrees,
  worktreeListsFor,
  worktreeNameRevision,
  worktreeSidebarChats,
} from "../../lib/worktree";
import { useApp } from "../../state/app-state";
import { useMainSlice, useSidebar } from "../main/context";
import { ProjectSettingsView } from "../ProjectSettingsView";
import { detailClass, Empty, Group, labelClass, Page } from "./SettingsChrome";
import { EmptyState, hoverActions, revealProject, RowAction, SearchField, Tag, thisComputer, Tile } from "./SettingsList";

const ACTIONS = ["openFolder", "openServers", "blurBrowser"] as const;
/** Above the settings dialog. */
const LAYER = "z-[80]";

/** Kept while the app runs, so reopening Settings keeps the chosen order. */
let lastSort: SettingsProjectSort = "recent";

function worktreesOf(path: string, byPath: Record<string, api.ConversationSummary[]>, listed: ReadonlySet<string>): SettingsWorktrees | null {
  const trees = worktreeListsFor(path);
  if (!trees.some((row) => row.main && isSameProject(row.path, path))) return null;
  const children = groupProjectsByWorktree([{ name: "", path }], { [projectKey(path)]: trees })[0]?.children ?? [];
  if (!children.length) return null;
  return {
    branches: children.map((child) => child.branch),
    chats: children.flatMap((child) => worktreeSidebarChats(child.path, byPath, listed)),
  };
}

export function ProjectsPane() {
  const { setFlash } = useApp();
  const {
    allProjectGroups,
    closeSettings,
    deleteProjectFromSidebar,
    forgetProjectRow,
    legacyProjectsRoot,
    projectsRoot,
    relocateProject,
    runningTurns,
    sidebarReady,
    startNewChat,
    switchToProject,
    workspace,
  } = useSidebar();
  const { openFolder, openServers, blurBrowser } = useMainSlice([], ACTIONS);
  const groups = useProjectGroups();
  const treeTick = useSyncExternalStore(subscribeWorktreeLists, worktreeNameRevision, worktreeNameRevision);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState(lastSort);
  const [favorites, setFavorites] = useState(loadProjectFavorites);
  const [menu, setMenu] = useState<{ x: number; y: number; item: SettingsProjectItem } | null>(null);
  const [settings, setSettings] = useState<SettingsProject | null>(null);
  const [removing, setRemoving] = useState<SettingsProjectItem | null>(null);
  const [locating, setLocating] = useState<SettingsProject | null>(null);

  const fail = (err: unknown) => setFlash({ kind: "err", text: String(err) });

  useEffect(() => {
    const refresh = () => setFavorites(loadProjectFavorites());
    window.addEventListener(PROJECT_PATHS_EVENT, refresh);
    return () => window.removeEventListener(PROJECT_PATHS_EVENT, refresh);
  }, []);

  const menuOpen = menu != null;
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenu(null);
    const outside = (event: Event) => {
      // The open menu's own button toggles it on click.
      if (event.target instanceof Element && event.target.closest("[role='menu'], [aria-haspopup='menu'][aria-expanded='true']")) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("scroll", outside, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("scroll", outside, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menuOpen]);

  const { local, cloud } = useMemo(() => {
    void treeTick;
    const rows = withoutLinkedWorktrees(allProjectGroups);
    const listed = new Set(rows.flatMap((group) => group.conversations.map((chat) => chat.id)));
    const byPath = publishedWorktreeChats();
    return settingsProjectLists(rows, {
      worktrees: (path) => worktreesOf(path, byPath, listed),
      running: (id) => chatHasRunningTurn(runningTurns, id),
    });
  }, [allProjectGroups, runningTurns, treeTick]);

  const order = { query, sort, favorites };
  const localItems = arrangeSettingsProjects(local, { ...order, groups });
  const cloudItems = arrangeSettingsProjects(cloud, order);
  const machines = settingsProjectsByMachine(cloudItems);
  const searching = query.trim().length > 0;
  const total = local.length + cloud.length;
  const openKey = workspace ? tabProjectKey(workspace) : "";

  function toggleFavorite(path: string) {
    saveProjectFavorites(toggleProjectFavorite(loadProjectFavorites(), path));
    // The sidebar keeps its own copy and follows this event.
    window.dispatchEvent(new Event(PROJECT_PATHS_EVENT));
  }

  function open(row: SettingsProject) {
    if (row.missing) {
      setLocating(row);
      return;
    }
    closeSettings();
    blurBrowser();
    if (!isSameProject(row.path, openKey)) switchToProject(row.path);
  }

  function add() {
    // The folder picker opens underneath this dialog.
    closeSettings();
    openFolder();
  }

  async function changeGroups(change: Promise<unknown>) {
    try {
      await change;
      publishProjectGroups(await api.listProjectGroups());
    } catch (err) {
      fail(err);
    }
  }

  async function removeGroup(path: string) {
    try {
      await api.deleteProjectGroup(path);
      await forgetProjectRow(path);
      publishProjectGroups(await api.listProjectGroups());
      if (!isSameProject(path, workspace)) return;
      const next = [...local, ...cloud].find((row) => !isSameProject(row.path, path));
      if (next) switchToProject(next.path);
    } catch (err) {
      fail(err);
    }
  }

  async function remove(path: string, mode: ProjectDeleteMode) {
    await deleteProjectFromSidebar(path, mode);
    if (mode !== "worktrees") return;
    const next = await api.gitWorktrees(path).catch(() => null);
    if (next) publishWorktreeList(path, next);
    bumpFileRefresh();
  }

  const hasServer = (path: string) => allProjectGroups.some((group) => group.server && isSameProject(group.path, path));

  const line = (item: SettingsProjectItem) => {
    const { row } = item;
    return (
      <ProjectLine
        key={row.path}
        item={item}
        current={isSameProject(row.path, openKey)}
        favorite={isProjectFavorite(favorites, row.path)}
        menuOpen={menu?.item.row.path === row.path}
        onOpen={() => open(row)}
        onFavorite={() => toggleFavorite(row.path)}
        onNewChat={() => void startNewChat("chat", row.path)}
        onMenu={(x, y) => setMenu({ x, y, item })}
        onCloseMenu={() => setMenu(null)}
      />
    );
  };

  function renderMenu({ x, y, item }: { x: number; y: number; item: SettingsProjectItem }) {
    const { row, group } = item;
    const isGroup = item.members != null;
    const onDisk = row.place === "local" && !hasServer(row.path);
    const then = (run: () => void) => () => {
      setMenu(null);
      run();
    };
    return (
      <ProjectContextMenu
        x={x}
        y={y}
        zIndex={85}
        name={row.name}
        path={row.remotePath || row.path}
        onNewChat={row.missing ? undefined : then(() => void startNewChat("chat", row.path))}
        onCaptain={row.missing ? undefined : then(() => void startNewChat("captain", row.path))}
        favorite={isProjectFavorite(favorites, row.path)}
        onFavorite={group ? undefined : then(() => toggleFavorite(row.path))}
        onSettings={row.missing ? undefined : then(() => setSettings(row))}
        onLocate={row.missing ? then(() => setLocating(row)) : undefined}
        onReveal={onDisk && !row.missing && !isGroup ? then(() => void revealProject(row.path).catch(fail)) : undefined}
        onCopied={() => {
          setMenu(null);
          setFlash({ kind: "ok", text: "Copied the path." });
        }}
        addTargets={onDisk && !isGroup && !group ? groups.map(({ path, name }) => ({ path, name })) : undefined}
        onAddTo={(target) => {
          setMenu(null);
          void changeGroups(api.addGroupMember(target, row.path));
        }}
        removeLabel={group ? "Remove from group" : isGroup ? "Remove group" : "Remove project"}
        removeDanger={!group}
        onDelete={then(() => {
          if (group) void changeGroups(api.removeGroupMember(group, row.path));
          else setRemoving(item);
        })}
      />
    );
  }

  return (
    <Page
      title="Projects"
      text={`Every project on ${thisComputer()} and on your paired machines. Click one to open it.`}
      action={
        <Button size="sm" variant="primary" onClick={add}>
          <Symbol name="plus" className="size-3" />
          Add project
        </Button>
      }
    >
      {total === 0 ? (
        sidebarReady === false ? (
          <ListSkeleton label="Loading projects" className="py-2" />
        ) : (
          <EmptyState icon="folder" title="No projects yet" text="Open a folder, clone a repo, or connect a machine to get started.">
            <Button size="sm" onClick={add}>
              Add project
            </Button>
            <Button size="sm" onClick={() => openServers()}>
              Connect a machine
            </Button>
          </EmptyState>
        )
      ) : (
        <div className="-mt-3 -mb-3 flex flex-wrap items-center gap-3">
          <SearchField value={query} onChange={setQuery} label="Search projects" className="min-w-40 flex-1" />
          <div className="flex items-center gap-1.5">
            <span className="text-[12px] text-muted">Sort by</span>
            <Segmented
              look="flat"
              label="Sort projects"
              value={sort}
              options={SETTINGS_PROJECT_SORTS}
              onChange={(next) => {
                lastSort = next;
                setSort(next);
              }}
            />
          </div>
        </div>
      )}

      {searching && !localItems.length && !cloudItems.length ? (
        <EmptyState icon="magnifyingglass" title="No matching projects" text={`Nothing matches “${query.trim()}”.`}>
          <Button size="sm" onClick={() => setQuery("")}>
            Clear search
          </Button>
        </EmptyState>
      ) : null}

      {total > 0 && (localItems.length > 0 || !searching) ? (
        <Group title={`On ${thisComputer()}`} note={localItems.length ? countLabel(localItems.filter((item) => item.members == null).length, "project") : undefined}>
          {localItems.length ? localItems.map(line) : <Empty>No local projects yet.</Empty>}
        </Group>
      ) : null}

      {machines.map(({ machine, items }) => (
        <Group key={machine} title={machine === "Cloud" ? "In the cloud" : `On ${machine}`} note={countLabel(items.length, "project")}>
          {items.map(line)}
        </Group>
      ))}

      {total > 0 && !cloud.length && !searching ? (
        <Group title="In the cloud">
          <div className="flex items-center gap-3 px-3.5 py-2">
            <Tile icon="server.rack" />
            <div className="min-w-0 flex-1">
              <div className={labelClass}>No cloud projects yet</div>
              <div className={detailClass}>Pair a machine to run agents on a server.</div>
            </div>
            <Button size="sm" onClick={() => openServers()}>
              Open servers
            </Button>
          </div>
        </Group>
      ) : null}

      {menu ? renderMenu(menu) : null}
      {settings ? (
        <ProjectSettingsView
          name={settings.name}
          path={settings.path}
          hosted={settings.place === "cloud"}
          onClose={() => setSettings(null)}
        />
      ) : null}
      {locating ? (
        <LocateFolderDialog
          name={locating.name}
          path={locating.path}
          zClass={LAYER}
          onCancel={() => setLocating(null)}
          onConfirm={async (to) => {
            await relocateProject(locating.path, to);
            setLocating(null);
          }}
        />
      ) : null}
      {removing && removing.members != null ? (
        <RemoveGroupDialog
          name={removing.row.name}
          chats={removing.row.chats}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            void removeGroup(removing.row.path);
            setRemoving(null);
          }}
        />
      ) : removing ? (
        <DeleteProjectDialog
          name={removing.row.name}
          path={removing.row.path}
          zClass={LAYER}
          appManaged={isAppProject(removing.row.path, projectsRoot) || isAppProject(removing.row.path, legacyProjectsRoot)}
          onCancel={() => setRemoving(null)}
          onConfirm={(mode) => {
            void remove(removing.row.path, mode);
            setRemoving(null);
          }}
        />
      ) : null}
    </Page>
  );
}

function ProjectLine({
  item,
  current,
  favorite,
  menuOpen,
  onOpen,
  onFavorite,
  onNewChat,
  onMenu,
  onCloseMenu,
}: {
  item: SettingsProjectItem;
  current: boolean;
  favorite: boolean;
  menuOpen: boolean;
  onOpen: () => void;
  onFavorite: () => void;
  onNewChat: () => void;
  onMenu: (x: number, y: number) => void;
  onCloseMenu: () => void;
}) {
  const { row, depth, members } = item;
  const isGroup = members != null;
  const cloud = row.place === "cloud";
  const where = isGroup ? `Group of ${countLabel(members, "project")}` : cloud ? row.remotePath || row.machine : shortPath(row.path);
  const age = activeLabel(row.activeAt);
  return (
    <div
      className={cn(
        "group/row relative flex items-center gap-3 rounded-[10px] px-3.5 py-2",
        controlTransition,
        menuOpen ? "bg-ink/[0.05]" : "hover:bg-ink/[0.04]",
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(event.clientX, event.clientY);
      }}
    >
      {depth ? <span aria-hidden className="absolute inset-y-0 left-[29px] w-px bg-ink/10" /> : null}
      <button
        type="button"
        onClick={onOpen}
        aria-label={row.missing ? `Locate ${row.name}` : `Open ${row.name}`}
        // The click area covers the row. Controls on the right sit above it.
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-[10px] focus-visible:after:ring-2 focus-visible:after:ring-accent/30 focus-visible:after:ring-inset",
          depth > 0 && "ml-8",
        )}
      >
        <Tile
          path={row.path}
          icon={row.missing ? "exclamationmark.triangle" : isGroup ? "square.stack" : cloud ? "server.rack" : undefined}
          tone={row.missing ? "text-err" : undefined}
        />
        <span className="block min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn("truncate", labelClass)}>{row.name}</span>
            {row.missing ? <Tag tone="err">Folder not found</Tag> : current ? <Tag tone="accent">Current</Tag> : null}
            {row.running ? (
              <Tag tone="ok" title={`${countLabel(row.running, "chat")} working`}>
                <span className="size-1.5 animate-pulse rounded-full bg-ok motion-reduce:animate-none" />
                Working
              </Tag>
            ) : null}
            {row.worktrees.length ? (
              <Tag title={row.worktrees.join(", ")}>
                <Symbol name="arrow.triangle.branch" className="size-2.5" />
                {row.worktrees.length}
                <span className="sr-only"> worktrees</span>
              </Tag>
            ) : null}
          </span>
          <span className={cn("block truncate", detailClass)} title={isGroup ? undefined : row.remotePath || row.path}>
            {where}
          </span>
        </span>
      </button>
      {row.missing ? (
        <Button size="sm" className="relative" onClick={onOpen}>
          Locate
        </Button>
      ) : (
        <span
          className="relative flex shrink-0 cursor-pointer items-center gap-3 text-[12px] text-muted tabular-nums"
          title={row.archived ? `${countLabel(row.chats, "open chat")}, ${row.archived} archived` : undefined}
          onClick={onOpen}
        >
          <span className="w-16 text-right">{row.chats ? countLabel(row.chats, "chat") : "No chats"}</span>
          <span className="w-16 text-right max-md:hidden">{age || "—"}</span>
        </span>
      )}
      <div className="relative -mr-1.5 flex shrink-0 items-center">
        {row.missing ? null : depth ? (
          <span className="size-7" />
        ) : (
          <RowAction
            icon={favorite ? "star.fill" : "star"}
            label={favorite ? `Unfavorite ${row.name}` : `Favorite ${row.name}`}
            pressed={favorite}
            className={favorite ? "text-warn!" : hoverActions}
            onClick={onFavorite}
          />
        )}
        {row.missing ? null : (
          <RowAction icon="plus" label={`New chat in ${row.name}`} className={hoverActions} onClick={onNewChat} />
        )}
        <RowAction
          icon="ellipsis"
          label={`More for ${row.name}`}
          expanded={menuOpen}
          className={menuOpen ? "bg-wash text-ink!" : undefined}
          onClick={(event) => {
            if (menuOpen) {
              onCloseMenu();
              return;
            }
            const box = event.currentTarget.getBoundingClientRect();
            onMenu(box.right - 180, box.bottom + 4);
          }}
        />
      </div>
    </div>
  );
}
