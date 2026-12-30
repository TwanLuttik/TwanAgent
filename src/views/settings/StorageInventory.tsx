import type { ReactNode } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { useStorageInventory } from "../../hooks/useStorageInventory";
import { measuredLabel } from "../../lib/storage-cache";
import { formatBytes } from "../../lib/usage";
import { Empty, Group } from "./SettingsChrome";

/** Local projects, their chats and open worktrees, plus the cloud projects on paired machines. */
export function StorageInventory() {
  const { local, cloud, measuredAt, measuring, refresh } = useStorageInventory();
  const age = measuring ? "" : measuredLabel(measuredAt);

  const worktrees = (local ?? []).reduce((sum, row) => sum + row.worktrees.length, 0);
  const chats = (local ?? []).reduce((sum, row) => sum + (row.chats ?? 0), 0);
  const cloudChats = (cloud ?? []).reduce((sum, row) => sum + (row.chats ?? 0), 0);
  return (
    <>
      <div className="grid grid-cols-3 gap-6">
        <CountTile label="Projects" value={local == null ? "—" : String(local.length)} />
        <CountTile label="Chats" value={local == null ? "—" : String(chats)} />
        <CountTile label="Worktrees" value={local == null ? "—" : String(worktrees)} />
      </div>
      <StorageGroup
        title="On this Mac"
        action={
          local && local.length > 0 ? (
            <div className="flex items-center gap-3">
              {age ? <span className="text-[12px] text-muted tabular-nums">{age}</span> : null}
              <Button size="sm" disabled={measuring} onClick={refresh}>
                {measuring ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
          ) : undefined
        }
        empty={local == null ? "Checking…" : "No saved projects yet."}
        rows={local}
        render={(project) => (
          <ProjectLine
            key={project.path}
            icon="folder"
            name={project.name}
            hint={project.path}
            size={project.bytes}
            count={project.chats}
            chips={project.worktrees.map((tree) => ({
              label: tree.branch,
              detail: tree.bytes == null ? "" : formatBytes(tree.bytes),
            }))}
          />
        )}
      />
      <StorageGroup
        title="Cloud"
        note={cloud && cloud.length > 0 ? `${cloudChats} ${cloudChats === 1 ? "chat" : "chats"}` : undefined}
        empty={cloud == null ? "Checking…" : "No cloud projects yet."}
        rows={cloud}
        render={(project) => (
          <ProjectLine
            key={project.id}
            icon="cloud"
            name={project.name}
            hint={project.host || project.path}
            title={project.host ? `${project.host} · ${project.path}` : project.path}
            count={project.chats}
          />
        )}
      />
    </>
  );
}

function CountTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-[12px] text-muted">{label}</div>
      <div className="mt-1.5 truncate text-[24px] leading-none font-semibold tracking-tight text-ink tabular-nums">{value}</div>
    </div>
  );
}

function StorageGroup<T>({
  title,
  note,
  action,
  empty,
  rows,
  render,
}: {
  title: string;
  note?: string;
  action?: ReactNode;
  empty: string;
  rows: T[] | null;
  render: (row: T) => ReactNode;
}) {
  return (
    <Group title={title} note={note} action={action}>
      {!rows || rows.length === 0 ? <Empty>{empty}</Empty> : rows.map(render)}
    </Group>
  );
}

function ProjectLine({
  icon,
  name,
  hint,
  title,
  size,
  count,
  chips = [],
}: {
  icon: string;
  name: string;
  hint: string;
  title?: string;
  size?: number | null;
  count: number | null;
  chips?: { label: string; detail: string }[];
}) {
  return (
    <div className="grid gap-1 rounded-[8px] px-3.5 py-2 hover:bg-wash" title={title ?? hint}>
      <div className="flex min-w-0 items-center gap-2">
        <Symbol name={icon} className="size-3.5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{name}</span>
        {size != null ? <span className="shrink-0 text-[11px] tabular-nums text-muted">{formatBytes(size)}</span> : null}
        <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-muted">
          {count == null ? "—" : `${count} ${count === 1 ? "chat" : "chats"}`}
        </span>
      </div>
      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1 pl-5">
          {chips.map((chip) => (
            <span
              key={chip.label}
              className="inline-flex max-w-full items-center gap-1 rounded-full bg-wash px-1.5 py-0.5 text-[11px] text-muted"
            >
              <Symbol name="arrow.triangle.branch" className="size-2.5 shrink-0" />
              <span className="truncate">{chip.label}</span>
              {chip.detail ? <span className="shrink-0 tabular-nums text-muted/80">{chip.detail}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
