import { useEffect, useState } from "react";
import { Button } from "../components/Button";
import { McpMark } from "../components/McpMark";
import { DeleteWorktreeDialog } from "../components/projects/ProjectRows";
import { Symbol } from "../components/Symbol";
import { IconButton } from "../components/ui/button";
import { Dialog, DialogTitle } from "../components/ui/dialog";
import { Segmented } from "../components/ui/nav";
import { isSameProject } from "../lib/all-projects";
import { cn } from "../lib/cn";
import { bumpFileRefresh } from "../lib/file-structure";
import { findMcpTemplate } from "../lib/mcp";
import { useGroupMembers } from "../lib/project-groups";
import {
  settingsWorktreeRemove,
  settingsWorktreeRows,
  type SettingsWorktreeRow,
} from "../lib/project-settings-worktrees";
import { countLabel, shortPath } from "../lib/settings-projects";
import type { GitWorktree, McpCatalogRow } from "../lib/tauri";
import * as api from "../lib/tauri";
import { publishWorktreeList } from "../lib/worktree";
import { useApp } from "../state/app-state";
import { useSidebar } from "./main/context";
import { detailClass, Empty, FlatChromeProvider, Group, labelClass } from "./settings/SettingsChrome";
import { CopyAction, revealLabel, revealProject, RowAction, Tag, thisComputer, Tile } from "./settings/SettingsList";

const MCP_MODES = [
  { id: "default", label: "Default" },
  { id: "on", label: "On" },
  { id: "off", label: "Off" },
] as const;

type McpMode = (typeof MCP_MODES)[number]["id"];

const mcpMode = (row: McpCatalogRow): McpMode => (row.project_enabled == null ? "default" : row.project_enabled ? "on" : "off");

export function ProjectSettingsView({
  name,
  path,
  hosted = false,
  onClose,
}: {
  name: string;
  path: string;
  /** Paired-machine projects follow that machine's grok config, not this database. */
  hosted?: boolean;
  onClose?: () => void;
}) {
  const { setFlash } = useApp();
  const { workspace, switchToProject, allProjectGroups } = useSidebar();
  const members = useGroupMembers(path);
  const [servers, setServers] = useState<McpCatalogRow[] | null>(null);
  const [trees, setTrees] = useState<GitWorktree[] | null>(null);
  const [pending, setPending] = useState<SettingsWorktreeRow | null>(null);
  const [removing, setRemoving] = useState("");

  const fail = (err: unknown) => setFlash({ kind: "err", text: String(err) });

  function reload() {
    void api.mcpCatalog(path).then(setServers).catch(fail);
  }

  useEffect(() => {
    if (hosted) return;
    let gone = false;
    setServers(null);
    void api.mcpCatalog(path).then(
      (rows) => {
        if (!gone) setServers(rows);
      },
      (err) => {
        if (gone) return;
        setServers([]);
        setFlash({ kind: "err", text: String(err) });
      },
    );
    return () => {
      gone = true;
    };
  }, [path, hosted]);

  useEffect(() => {
    if (hosted) return;
    let gone = false;
    setTrees(null);
    setPending(null);
    void api.gitWorktrees(path).then(
      (rows) => {
        if (!gone) setTrees(rows);
      },
      () => {
        if (!gone) setTrees([]);
      },
    );
    return () => {
      gone = true;
    };
  }, [path, hosted]);

  const rows = settingsWorktreeRows(trees ?? []);
  const linked = rows.filter((row) => !row.main).length;
  const server = allProjectGroups?.find((group) => isSameProject(group.path, path))?.server;
  const machine = server?.machineName?.trim() || server?.host?.trim() || "";
  const shownPath = (hosted && server?.remotePath) || path;

  function setMode(row: McpCatalogRow, next: McpMode) {
    if (next === mcpMode(row)) return;
    // Move the control now. The reload settles it either way.
    const chosen = next === "default" ? null : next === "on";
    setServers((list) =>
      (list ?? []).map((item) =>
        item.name === row.name ? { ...item, project_enabled: chosen, enabled: chosen ?? item.default_enabled } : item,
      ),
    );
    void api.mcpSetProject(path, row.name, next).catch(fail).then(reload);
  }

  function confirmRemove() {
    if (!pending || !trees) return;
    const plan = settingsWorktreeRemove(trees, pending.path, String(workspace ?? ""));
    setPending(null);
    if (!plan) return;
    if (plan.switchTo) switchToProject(plan.switchTo);
    setRemoving(plan.path);
    void api
      .gitWorktreeRemove(plan.owner, plan.path)
      .then((next) => {
        setTrees(next);
        publishWorktreeList(plan.owner, next);
        bumpFileRefresh();
      })
      .catch(fail)
      .finally(() => setRemoving(""));
  }

  return (
    <>
      <Dialog
        label={name}
        onClose={pending ? undefined : onClose}
        width="lg"
        flush
        className="flex max-h-[min(720px,calc(100%-2rem))] flex-col"
      >
        <header className="flex shrink-0 items-center gap-3 pt-5 pr-4 pb-4 pl-[22px]">
          <Tile path={path} icon={hosted ? "server.rack" : members ? "square.stack" : undefined} />
          <div className="min-w-0 flex-1">
            <div className="truncate">
              <DialogTitle>{name}</DialogTitle>
            </div>
            <p className={cn("mb-0 truncate", detailClass)}>
              {hosted ? `Project on ${machine || "a paired machine"}` : members ? "Project group" : `Project on ${thisComputer()}`}
            </p>
          </div>
          {onClose ? (
            <IconButton tone="flat" label="Close" disabled={Boolean(pending)} onClick={onClose}>
              <Symbol name="xmark" className="size-3.5" />
            </IconButton>
          ) : null}
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] gap-6 overflow-y-auto px-[22px] pt-1 pb-6">
          <FlatChromeProvider>
            <Group title="Folder">
              <div className="flex items-center gap-3 px-3.5">
                <p className="m-0 min-w-0 flex-1 font-mono text-[12px] leading-relaxed break-all text-ink select-text" title={shownPath}>
                  {hosted ? shownPath : shortPath(shownPath)}
                </p>
                <div className="flex shrink-0 items-center">
                  <CopyAction text={shownPath} />
                  {hosted || server || members ? null : (
                    <RowAction icon="arrow.up.forward" label={revealLabel()} onClick={() => void revealProject(path).catch(fail)} />
                  )}
                </div>
              </div>
            </Group>

            {members?.length ? (
              <Group title="Projects in this group" note={countLabel(members.length, "project")}>
                {members.map((member) => (
                  <div key={member.path} className="flex items-center gap-3 px-3.5 py-2">
                    <Tile path={member.path} />
                    <div className="min-w-0 flex-1">
                      <div className={cn("truncate", labelClass)}>{member.name || member.alias}</div>
                      <div className={cn("truncate", detailClass)} title={member.path}>
                        {shortPath(member.path)}
                      </div>
                    </div>
                  </div>
                ))}
              </Group>
            ) : null}

            <Group
              title="MCP servers"
              text={hosted ? undefined : "Default follows your app settings. On and Off apply only to this project."}
            >
              {hosted ? (
                <Empty>This project runs on a paired machine. Turn servers on or off from the MCP list in one of its chats.</Empty>
              ) : servers == null ? (
                <Empty>Checking servers…</Empty>
              ) : servers.length === 0 ? (
                <Empty>No servers yet. Add one under MCP in Settings.</Empty>
              ) : (
                servers.map((row) => {
                  const mode = mcpMode(row);
                  const mark = findMcpTemplate(row)?.id ?? (row.transport === "http" ? "http" : "stdio");
                  return (
                    <div key={row.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2">
                      <McpMark id={mark} className={cn("size-8 shrink-0", !row.enabled && "opacity-50")} />
                      <div className="min-w-32 flex-1">
                        <div className={cn("truncate", labelClass)}>{row.name}</div>
                        <div className={cn("flex items-center gap-1.5", detailClass)}>
                          <span className={cn("size-1.5 shrink-0 rounded-full", row.enabled ? "bg-ok" : "bg-muted/50")} />
                          <span className="truncate">
                            {row.enabled ? "On" : "Off"}
                            {mode === "default" ? " by default" : " for this project"} · {row.transport === "http" ? "HTTP" : "Local"}
                          </span>
                        </div>
                      </div>
                      <Segmented look="flat" label={row.name} value={mode} options={MCP_MODES} onChange={(next) => setMode(row, next)} />
                    </div>
                  );
                })
              )}
            </Group>

            {hosted || members ? null : (
              <Group title="Worktrees" text="Linked checkouts of this project. The main folder stays.">
                {trees == null ? (
                  <Empty>Checking worktrees…</Empty>
                ) : (
                  rows.map((row) => (
                    <div key={row.path} className="flex items-center gap-3 px-3.5 py-2">
                      <Tile icon="arrow.triangle.branch" />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={cn("truncate", labelClass)}>{row.label}</span>
                          {row.main ? <Tag>Main checkout</Tag> : null}
                          {linked > 0 && isSameProject(row.path, String(workspace ?? "")) ? <Tag tone="accent">Current</Tag> : null}
                        </div>
                        <div className={cn("truncate", detailClass)} title={row.path}>
                          {row.folder}
                        </div>
                      </div>
                      {row.deletable ? (
                        <Button size="sm" variant="toolbar-danger" disabled={Boolean(removing)} onClick={() => setPending(row)}>
                          {removing === row.path ? "Deleting…" : "Delete"}
                        </Button>
                      ) : null}
                    </div>
                  ))
                )}
                {trees != null && !linked ? <Empty>No linked worktrees.</Empty> : null}
              </Group>
            )}
          </FlatChromeProvider>
        </div>
      </Dialog>
      {pending ? (
        <DeleteWorktreeDialog name={pending.label} onCancel={() => setPending(null)} onConfirm={confirmRemove} />
      ) : null}
    </>
  );
}
