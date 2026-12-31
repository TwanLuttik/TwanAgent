import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { useInnerEscape } from "../../components/ui/dialog";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { isMacOS } from "../../components/WindowButtons";
import { isLinkedWorktreePath, isSameProject } from "../../lib/all-projects";
import { isGlobalCaptainHome } from "../../lib/captain-profile";
import { cn } from "../../lib/cn";
import { folderName } from "../../lib/core";
import {
  PERMISSION_ACTIONS,
  PERMISSION_MODES,
  permissionEffect,
  type PermissionAction,
  type PermissionEffect,
  type PermissionMode,
} from "../../lib/permission";
import { setProviderFolders, useProviderStatus } from "../../lib/provider-status";
import { approvedFolders, countLabel, parentPath, settingsProjectLists, shortPath, type ApprovedFolder } from "../../lib/settings-projects";
import * as api from "../../lib/tauri";
import { tabProjectKey, tabTitleFor, worktreeListsFor } from "../../lib/worktree";
import { useApp } from "../../state/app-state";
import { useMainSlice, useSidebar } from "../main/context";
import { detailClass, Empty, Group, labelClass, Page } from "./SettingsChrome";
import { CopyAction, EmptyState, hoverActions, revealLabel, RowAction, SearchField, Tag, Tile } from "./SettingsList";

const FIELDS = ["activeId", "conversations", "allProjectGroups", "workspace", "projectsRoot", "shellWaits"] as const;

export function PermissionsPane({ mode, onMode }: { mode: PermissionMode; onMode: (id: PermissionMode) => void }) {
  const { activeId, conversations, allProjectGroups, workspace, projectsRoot, shellWaits } = useMainSlice(FIELDS);
  const rows = (conversations ?? []) as { id: string; title?: string; kind?: string | null }[];
  const chat = activeId
    ? (rows.find((row) => row.id === activeId) ??
      allProjectGroups.flatMap((group) => group.conversations).find((row) => row.id === activeId))
    : undefined;
  const home = String(workspace ?? "");
  const project = isGlobalCaptainHome(home)
    ? ""
    : allProjectGroups.find((group) => isSameProject(group.path, tabProjectKey(home)))?.name || (home ? folderName(home) : "");
  const title = activeId ? chat?.title?.trim() || tabTitleFor(activeId) || "This chat" : "New chat";
  const waiting = Boolean(activeId) && (shellWaits ?? []).some((wait) => wait.chatId === activeId);

  return (
    <Page title="Permissions" text="What the agent may do in a chat, and which folders TwanAgent can open.">
      <Group
        title="Chat permissions"
        text={
          activeId
            ? "Applies to the open chat. A new chat you start from here uses the same choice."
            : "Applies to the chat you are about to start."
        }
      >
        <div className="px-3.5 pt-1.5">
          <div className="mb-3 flex min-w-0 items-center gap-2 text-[12px] text-muted">
            <Symbol name="bubble.left" className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate font-medium text-ink" title={title}>
              {title}
            </span>
            {project ? <span className="max-w-[40%] shrink-0 truncate">in {project}</span> : null}
          </div>
          <ModeMatrix mode={mode} onMode={onMode} />
          {waiting ? (
            <Note tone="warn">A command is waiting for approval. Approve all runs it now, and Read only skips it.</Note>
          ) : null}
          {chat?.kind === "captain" ? (
            <Note>This captain's own approval rules, in its settings, can override these. Read only always blocks changes.</Note>
          ) : null}
        </div>
      </Group>
      <FolderAccess groups={allProjectGroups} projectsRoot={String(projectsRoot ?? "")} workspace={home} />
    </Page>
  );
}

function Note({ tone, children }: { tone?: "warn"; children: string }) {
  return (
    <p
      className={cn(
        "mt-3 mb-0 flex items-start gap-2 rounded-[10px] px-3 py-2 text-[12px] leading-[1.45]",
        tone === "warn" ? "bg-warn/10 text-ink" : "bg-ink/[0.03] text-muted",
      )}
    >
      <Symbol name={tone === "warn" ? "exclamationmark.triangle" : "info.circle"} className={cn("mt-px size-3.5 shrink-0", tone && "text-warn")} />
      {children}
    </p>
  );
}

/** Strictest first, so moving right grants more. */
const MODE_ORDER: { id: PermissionMode; icon: string; summary: string }[] = [
  { id: "read-only", icon: "eye", summary: "Looks, never touches" },
  { id: "ask", icon: "bubble.dots", summary: "Edits freely, asks before commands" },
  { id: "approve-all", icon: "bolt", summary: "Works without stopping" },
];

const ACTION_ICON: Record<PermissionAction, string> = { read: "doc.text.magnifyingglass", edit: "pencil", shell: "terminal" };

const EFFECT: Record<PermissionEffect, { label: string; icon: string; tone: string }> = {
  allow: { label: "Allowed", icon: "checkmark", tone: "text-ok" },
  ask: { label: "Asks first", icon: "bubble.dots", tone: "text-warn" },
  block: { label: "Blocked", icon: "xmark", tone: "text-err" },
};

const modeLabel = (id: PermissionMode) => PERMISSION_MODES.find((item) => item.id === id)?.label ?? id;

/** Every mode side by side. The whole column picks that mode. */
function ModeMatrix({ mode, onMode }: { mode: PermissionMode; onMode: (id: PermissionMode) => void }) {
  const picked = Math.max(0, MODE_ORDER.findIndex((item) => item.id === mode));
  const span = `1 / span ${PERMISSION_ACTIONS.length + 1}`;

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (picked + step + MODE_ORDER.length) % MODE_ORDER.length;
    onMode(MODE_ORDER[next].id);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  }

  return (
    <div
      className="grid grid-cols-[minmax(150px,1fr)_minmax(0,2.4fr)] gap-x-3"
      style={{ gridTemplateRows: `auto repeat(${PERMISSION_ACTIONS.length}, auto)` }}
    >
      <div className="grid grid-rows-subgrid" style={{ gridRow: span }}>
        <div />
        {PERMISSION_ACTIONS.map((action) => (
          <div key={action.id} className="flex items-center gap-2.5 py-2.5">
            <Symbol name={ACTION_ICON[action.id]} className="size-3.5 shrink-0 text-muted" />
            <div className="min-w-0">
              <div className={labelClass}>{action.label}</div>
              <div className={detailClass}>{action.detail}</div>
            </div>
          </div>
        ))}
      </div>
      <div
        role="radiogroup"
        aria-label="Chat permissions"
        onKeyDown={onKey}
        className="relative grid grid-cols-3 grid-rows-subgrid"
        style={{ gridRow: span }}
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 w-1/3 px-0.5 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
          style={{ transform: `translateX(${picked * 100}%)` }}
        >
          <span className="block size-full rounded-[12px] bg-accent/[0.08] ring-1 ring-accent/45 ring-inset" />
        </span>
        {MODE_ORDER.map((item, index) => {
          const on = index === picked;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onMode(item.id)}
              className={cn(
                "relative mx-0.5 grid cursor-pointer grid-rows-subgrid rounded-[12px] text-left",
                controlTransition,
                focusRing,
                !on && "bg-ink/[0.03] hover:bg-ink/[0.06]",
              )}
              style={{ gridColumn: index + 1, gridRow: span }}
            >
              <span className="block px-3 pt-3 pb-2.5">
                <span className="flex items-center gap-2">
                  <Symbol name={item.icon} className={cn("size-3.5 shrink-0", on ? "text-accent" : "text-muted")} />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{modeLabel(item.id)}</span>
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-full",
                      controlTransition,
                      on ? "bg-accent text-on-accent" : "ring-1 ring-ink/20 ring-inset",
                    )}
                  >
                    {on ? <Symbol name="checkmark" className="size-2.5" /> : null}
                  </span>
                </span>
                <span className="mt-1 block text-[12px] leading-[1.35] text-muted">{item.summary}</span>
              </span>
              {PERMISSION_ACTIONS.map((action) => {
                const effect = EFFECT[permissionEffect(item.id, action.id)];
                return (
                  <span key={action.id} className="mx-3 flex items-center gap-1.5 border-t border-ink/[0.06] text-[12px]">
                    <span className="sr-only">{action.label}: </span>
                    <Symbol name={effect.icon} className={cn("size-3 shrink-0", on ? effect.tone : "text-muted/70")} />
                    <span className={cn("truncate", on ? cn("font-medium", effect.tone) : "text-muted")}>{effect.label}</span>
                  </span>
                );
              })}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function FolderAccess({
  groups,
  projectsRoot,
  workspace,
}: {
  groups: Parameters<typeof settingsProjectLists>[0];
  projectsRoot: string;
  workspace: string;
}) {
  const { setFlash } = useApp();
  const { rememberOpenedProject } = useSidebar();
  const { folders } = useProviderStatus();
  const [loaded, setLoaded] = useState(folders.length > 0);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState("");
  const [confirm, setConfirm] = useState("");
  const [query, setQuery] = useState("");
  const [showManaged, setShowManaged] = useState(false);

  const fail = (err: unknown) => setFlash({ kind: "err", text: String(err) });
  const reload = () => api.openedWorkspaces().then(setProviderFolders);

  useEffect(() => {
    // The cached list is read once at launch. Projects opened since then belong here too.
    void api
      .openedWorkspaces()
      .then(setProviderFolders)
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  const projects = useMemo(() => {
    const { local, cloud } = settingsProjectLists(groups);
    return [...local, ...cloud];
  }, [groups]);
  const { added, managed } = approvedFolders(folders, projects, projectsRoot, query);
  const searching = query.trim().length > 0;

  async function add() {
    setAdding(true);
    try {
      const path = await api.pickDir();
      if (!path) return;
      const opened = await api.openFolder(path);
      // Approving a folder also saves it as a project, unless it is a linked worktree.
      const known = worktreeListsFor(opened);
      const trees = known.length ? known : await api.gitWorktrees(opened).catch(() => []);
      if (!isLinkedWorktreePath(opened, trees)) rememberOpenedProject(opened);
      await reload();
      setQuery("");
      setFlash({ kind: "ok", text: `Allowed ${folderName(opened)}.` });
    } catch (err) {
      fail(err);
    } finally {
      setAdding(false);
    }
  }

  async function remove(folder: ApprovedFolder) {
    setRemoving(folder.path);
    try {
      await api.forgetWorkspace(folder.path);
      await reload();
      setConfirm("");
      setFlash({ kind: "ok", text: `Removed access to ${folder.name}.` });
    } catch (err) {
      fail(err);
    } finally {
      setRemoving("");
    }
  }

  const line = (folder: ApprovedFolder, fixed: boolean) => (
    <FolderLine
      key={folder.path}
      folder={folder}
      current={isSameProject(folder.path, workspace)}
      fixed={fixed}
      confirming={confirm === folder.path}
      busy={removing === folder.path}
      onReveal={() => void api.revealFolder(folder.path).catch(fail)}
      onConfirm={(on) => setConfirm(on ? folder.path : "")}
      onRemove={() => void remove(folder)}
    />
  );

  return (
    <Group
      title="Folder access"
      text={`TwanAgent remembers the folders you open${isMacOS() ? ", so macOS doesn't ask again" : ""}. Adding one also adds it to your projects.`}
      action={
        <Button size="sm" disabled={adding} onClick={() => void add()}>
          <Symbol name="plus" className="size-3" />
          {adding ? "Opening…" : "Add folder"}
        </Button>
      }
    >
      {folders.length > 6 || searching ? (
        <div className="px-3.5 pt-1.5 pb-2">
          <SearchField value={query} onChange={setQuery} label="Search folders" />
        </div>
      ) : null}
      {!loaded ? (
        <Empty>Checking folders…</Empty>
      ) : folders.length === 0 && !projectsRoot ? (
        <div className="px-3.5 pt-1.5">
          <EmptyState icon="folder" title="No folders yet" text="Add a folder or open a project, and it shows up here." />
        </div>
      ) : searching && !added.length && !managed.length ? (
        <Empty>No folders match “{query.trim()}”.</Empty>
      ) : null}
      {projectsRoot && !searching ? (
        <div>
          <div className="group/row flex items-center gap-3 rounded-[10px] px-3.5 py-2">
            <Tile icon="square.stack" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className={cn("truncate", labelClass)}>Projects folder</span>
                <Tag title="TwanAgent keeps its own projects here">Always allowed</Tag>
              </div>
              <div className={cn("truncate", detailClass)} title={projectsRoot}>
                Everything in {shortPath(projectsRoot)}
              </div>
            </div>
            <CopyAction text={projectsRoot} className={hoverActions} />
            {managed.length ? (
              <button
                type="button"
                aria-expanded={showManaged}
                onClick={() => setShowManaged((open) => !open)}
                className={cn(
                  "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[12px] text-muted tabular-nums hover:bg-wash hover:text-ink",
                  controlTransition,
                  focusRing,
                )}
              >
                {countLabel(managed.length, "folder")}
                <Symbol name="chevron.down" className={cn("size-3 transition-transform duration-200", showManaged && "rotate-180")} />
              </button>
            ) : null}
          </div>
          {showManaged ? <div className="pl-6">{managed.map((folder) => line(folder, true))}</div> : null}
        </div>
      ) : null}
      {added.map((folder) => line(folder, false))}
      {searching ? managed.map((folder) => line(folder, true)) : null}
      {loaded && projectsRoot && !searching && !added.length ? (
        <Empty>No other folders. Add one from anywhere else on your disk.</Empty>
      ) : null}
    </Group>
  );
}

function FolderLine({
  folder,
  current,
  fixed,
  confirming,
  busy,
  onReveal,
  onConfirm,
  onRemove,
}: {
  folder: ApprovedFolder;
  current: boolean;
  /** Inside the projects folder, so access can't be taken away. */
  fixed: boolean;
  confirming: boolean;
  busy: boolean;
  onReveal: () => void;
  onConfirm: (on: boolean) => void;
  onRemove: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, confirming && !busy, () => onConfirm(false));
  const cloud = folder.project?.place === "cloud";
  const worktree = !folder.project && isLinkedWorktreePath(folder.path, worktreeListsFor(folder.path));
  const where = cloud ? [folder.project?.machine, folder.project?.remotePath].filter(Boolean).join(" · ") : parentPath(folder.path);
  return (
    <div ref={ref} className={cn("rounded-[10px]", confirming && "bg-err/[0.07]")}>
      <div className={cn("group/row flex items-center gap-3 rounded-[10px] px-3.5 py-2", controlTransition, !confirming && "hover:bg-ink/[0.04]")}>
        <Tile path={folder.path} icon={cloud ? "server.rack" : folder.project ? undefined : worktree ? "arrow.triangle.branch" : "folder"} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn("truncate", labelClass)}>{folder.name}</span>
            {current ? <Tag tone="accent">Current</Tag> : null}
            {worktree ? <Tag>Worktree</Tag> : fixed || folder.project ? null : <Tag>Not in projects</Tag>}
          </div>
          <div className={cn("truncate", detailClass)} title={folder.path}>
            {where || folder.path}
          </div>
        </div>
        {confirming ? (
          <div className="flex shrink-0 gap-1.5">
            <Button size="sm" disabled={busy} autoFocus onClick={() => onConfirm(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={onRemove}>
              {busy ? "Removing…" : "Remove"}
            </Button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            {cloud ? null : <RowAction icon="arrow.up.forward" label={revealLabel()} className={hoverActions} onClick={onReveal} />}
            <CopyAction text={folder.project?.remotePath || folder.path} className={hoverActions} />
            {fixed ? null : <RowAction icon="trash" label={`Remove access to ${folder.name}`} danger className={hoverActions} onClick={() => onConfirm(true)} />}
          </div>
        )}
      </div>
      {confirming ? (
        <p className="m-0 pr-3.5 pb-2.5 pl-[58px] text-[12px] leading-[1.45] text-muted" role="alert">
          {folder.project || worktree
            ? `The ${worktree ? "worktree" : "project"} stays in your list, and opening a chat in it restores access. Nothing on disk is deleted.`
            : "TwanAgent forgets this folder until you add it again. Nothing on disk is deleted."}
        </p>
      ) : null}
    </div>
  );
}
