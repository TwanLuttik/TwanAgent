import type { ReactNode } from "react";
import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { useStorageInventory } from "../../hooks/useStorageInventory";
import { measuredLabel, splitTotal, sumSplits, type StorageSplit } from "../../lib/storage-cache";
import { formatBytes } from "../../lib/usage";
import { Empty, Group } from "./SettingsChrome";

/** Local projects, their chats and open worktrees, plus the cloud projects on paired machines. */
export function StorageInventory() {
  const { local, cloud, measuredAt, measuring, refresh } = useStorageInventory();
  const age = measuring ? "" : measuredLabel(measuredAt);

  const worktrees = (local ?? []).reduce((sum, row) => sum + row.worktrees.length, 0);
  const chats = (local ?? []).reduce((sum, row) => sum + (row.chats ?? 0), 0);
  const cloudChats = (cloud ?? []).reduce((sum, row) => sum + (row.chats ?? 0), 0);
  const sum = local ? sumSplits(local) : null;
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
        head={sum ? <SplitSummary split={sum} /> : null}
        render={(project) => (
          <ProjectLine
            key={project.path}
            icon="folder"
            name={project.name}
            hint={project.path}
            columns={sum != null}
            size={project.bytes}
            split={project.split}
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

const REPO_HINT = "Project files, git history, and worktrees";
const SIZE_COL = "w-[76px] shrink-0 text-right";
const COUNT_COL = "w-14 shrink-0 text-right";

function appHint(split: StorageSplit): string {
  return `Chats ${formatBytes(split.chatData)} · Attachments ${formatBytes(split.attachments)}`;
}

function Swatch({ app = false }: { app?: boolean }) {
  return <span className={`size-2 shrink-0 rounded-full ${app ? "bg-warn" : "bg-accent"}`} />;
}

function SplitSummary({ split }: { split: StorageSplit }) {
  const { repo, app, total } = splitTotal(split);
  return (
    <div className="px-3.5 pt-1.5 pb-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px] text-muted tabular-nums">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span className="flex items-center gap-1.5" title={REPO_HINT}>
            <Swatch />
            Repo data <span className="font-medium text-ink">{formatBytes(repo)}</span>
          </span>
          <span className="flex items-center gap-1.5" title={appHint(split)}>
            <Swatch app />
            TwanAgent data <span className="font-medium text-ink">{formatBytes(app)}</span>
          </span>
        </div>
        <span>{formatBytes(total)} total</span>
      </div>
      <div className="mt-2.5 flex h-2 gap-0.5 overflow-hidden rounded-full bg-wash" aria-hidden>
        {repo > 0 ? <div className="min-w-1 bg-accent" style={{ width: `${(repo / total) * 100}%` }} /> : null}
        {/* Keep a visible sliver: chats are often a tiny share of the repos. */}
        {app > 0 ? <div className="min-w-1 flex-1 bg-warn" /> : null}
      </div>
      <p className="mt-2 mb-0 text-[11px] leading-relaxed text-muted">
        Repo data covers project files, git history, and worktrees. TwanAgent data covers chats (
        {formatBytes(split.chatData)}) and attachments ({formatBytes(split.attachments)}).
      </p>
      <div className="mt-3 flex items-center gap-2 text-[11px] text-muted" aria-hidden>
        <span className="min-w-0 flex-1 truncate">Project</span>
        <span className={SIZE_COL}>Repo</span>
        <span className={SIZE_COL}>TwanAgent</span>
        <span className={COUNT_COL}>Chats</span>
      </div>
    </div>
  );
}

function SizeCell({ label, bytes, hint }: { label: string; bytes: number | undefined; hint?: string }) {
  return (
    <span className={`${SIZE_COL} truncate text-[11px] tabular-nums text-muted`} title={hint}>
      <span className="sr-only">{label} </span>
      {bytes == null ? "—" : formatBytes(bytes)}
    </span>
  );
}

function StorageGroup<T>({
  title,
  note,
  action,
  head,
  empty,
  rows,
  render,
}: {
  title: string;
  note?: string;
  action?: ReactNode;
  head?: ReactNode;
  empty: string;
  rows: T[] | null;
  render: (row: T) => ReactNode;
}) {
  return (
    <Group title={title} note={note} action={action}>
      {head}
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
  columns = false,
  split,
  count,
  chips = [],
}: {
  icon: string;
  name: string;
  hint: string;
  title?: string;
  size?: number | null;
  /** Show the size as repo and TwanAgent columns. */
  columns?: boolean;
  split?: StorageSplit;
  count: number | null;
  chips?: { label: string; detail: string }[];
}) {
  return (
    <div className="grid gap-1 rounded-[8px] px-3.5 py-2 hover:bg-wash" title={title ?? hint}>
      <div className="flex min-w-0 items-center gap-2">
        <Symbol name={icon} className="size-3.5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{name}</span>
        {columns ? (
          <>
            <SizeCell label="Repo data" bytes={split?.repo} hint={REPO_HINT} />
            <SizeCell label="TwanAgent data" bytes={split && splitTotal(split).app} hint={split && appHint(split)} />
          </>
        ) : size != null ? (
          <span className="shrink-0 text-[11px] tabular-nums text-muted">{formatBytes(size)}</span>
        ) : null}
        <span className={`${COUNT_COL} text-[11px] tabular-nums text-muted`}>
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
