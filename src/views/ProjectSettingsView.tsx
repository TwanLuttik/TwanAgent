import { useEffect, useState } from "react";
import { Button } from "../components/Button";
import { DeleteWorktreeDialog } from "../components/projects/ProjectRows";
import { Dialog, DialogDescription, DialogTitle } from "../components/ui/dialog";
import { iconButtonClass } from "../components/ui/styles";
import { Symbol } from "../components/Symbol";
import { bumpFileRefresh } from "../lib/file-structure";
import {
  settingsWorktreeRemove,
  settingsWorktreeRows,
  type SettingsWorktreeRow,
} from "../lib/project-settings-worktrees";
import type { GitWorktree, McpCatalogRow } from "../lib/tauri";
import * as api from "../lib/tauri";
import { useApp } from "../state/app-state";
import { useMain, useSidebar } from "./main/context";
import { Choice, Group } from "./settings/SettingsChrome";

const MCP_MODES = [
  { id: "default", label: "Default" },
  { id: "on", label: "On" },
  { id: "off", label: "Off" },
] as const;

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
  const { workspace } = useMain();
  const { switchToProject } = useSidebar();
  const [servers, setServers] = useState<McpCatalogRow[]>([]);
  const [trees, setTrees] = useState<GitWorktree[] | null>(null);
  const [pending, setPending] = useState<SettingsWorktreeRow | null>(null);

  function reload() {
    void api.mcpCatalog(path).then(setServers).catch((err) => setFlash({ kind: "err", text: String(err) }));
  }

  useEffect(() => {
    if (hosted) return;
    let gone = false;
    setServers([]);
    void api.mcpCatalog(path).then(
      (rows) => {
        if (!gone) setServers(rows);
      },
      (err) => {
        if (!gone) setFlash({ kind: "err", text: String(err) });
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
  const linked = rows.some((row) => !row.main);

  function confirmRemove() {
    if (!pending || !trees) return;
    const plan = settingsWorktreeRemove(trees, pending.path, String(workspace ?? ""));
    setPending(null);
    if (!plan) return;
    if (plan.switchTo) switchToProject(plan.switchTo);
    void api
      .gitWorktreeRemove(plan.owner, plan.path)
      .then((next) => {
        setTrees(next);
        bumpFileRefresh();
      })
      .catch((err) => setFlash({ kind: "err", text: String(err) }));
  }

  return (
    <>
      <Dialog
        label={name}
        onClose={pending ? undefined : onClose}
        width="xl"
        className="flex max-h-[min(760px,calc(100%-2rem))] flex-col"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <DialogTitle>{name}</DialogTitle>
            <DialogDescription>Project</DialogDescription>
          </div>
          {onClose && !pending ? (
            <button type="button" aria-label="Close" onClick={onClose} className={iconButtonClass}>
              <Symbol name="xmark" className="size-3.5" />
            </button>
          ) : null}
        </div>
        <div className="mt-4 grid min-h-0 flex-1 gap-5 overflow-auto">
          <Group title="Folder">
            <p className="m-0 px-3.5 py-3 font-mono text-[12px] leading-relaxed break-all text-ink">{path}</p>
          </Group>
          <Group
            title="MCP"
            text={
              hosted
                ? "This project runs on a paired machine. Turn a server on or off from the chat MCP list. That writes the machine."
                : "Default follows the app. On and Off apply only to this project."
            }
          >
            {hosted || servers.length === 0 ? (
              hosted ? null : <p className="m-0 px-3.5 py-3 text-[12px] text-muted">No servers yet.</p>
            ) : null}
            {hosted
              ? null
              : servers.map((row) => {
                  const mode = row.project_enabled == null ? "default" : row.project_enabled ? "on" : "off";
                  return (
                    <Choice
                      key={row.name}
                      title={row.name}
                      text={`${row.transport === "http" ? "HTTP" : "Local"} · ${row.enabled ? "On" : "Off"} for this project`}
                      value={mode}
                      options={MCP_MODES}
                      onChange={(next) => {
                        void api
                          .mcpSetProject(path, row.name, next)
                          .then(reload)
                          .catch((err) => setFlash({ kind: "err", text: String(err) }));
                      }}
                    />
                  );
                })}
          </Group>
          {hosted ? null : (
            <Group title="Worktrees" text="Linked checkouts of this project. The main folder stays.">
              {trees == null ? (
                <p className="m-0 px-3.5 py-3 text-[12px] text-muted">Checking worktrees…</p>
              ) : (
                rows.map((row) => (
                  <div key={row.path} className="flex items-center gap-3 px-3.5 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-ink">{row.label}</div>
                      <div className="truncate font-mono text-[11px] text-muted" title={row.path}>
                        {row.folder}
                      </div>
                    </div>
                    {row.deletable ? (
                      <Button type="button" size="sm" variant="danger" onClick={() => setPending(row)}>
                        Delete
                      </Button>
                    ) : (
                      <span className="shrink-0 text-[12px] text-muted">Main</span>
                    )}
                  </div>
                ))
              )}
              {trees != null && !linked ? (
                <p className="m-0 px-3.5 py-3 text-[12px] text-muted">No linked worktrees.</p>
              ) : null}
            </Group>
          )}
        </div>
      </Dialog>
      {pending ? (
        <DeleteWorktreeDialog name={pending.label} onCancel={() => setPending(null)} onConfirm={confirmRemove} />
      ) : null}
    </>
  );
}
