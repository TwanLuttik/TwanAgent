import { useState } from "react";
import { Symbol } from "../../components/Symbol";
import { IconButton } from "../../components/ui/button";
import { controlTransition } from "../../components/ui/styles";
import { StageCheck } from "../../components/workspace/gitBits";
import { cn } from "../../lib/cn";
import { activeLabel, countLabel, shortPath } from "../../lib/settings-projects";
import { rowAgeLabel } from "../../lib/storage-cache";
import {
  appBytes,
  cleanableOf,
  percentOf,
  worktreeLabel,
  type PickState,
  type StorageItem,
} from "../../lib/storage-clean";
import type { CleanableKind } from "../../lib/tauri";
import { formatBytes } from "../../lib/usage";
import { detailClass, labelClass } from "./SettingsChrome";
import { Tag, Tile } from "./SettingsList";
import { appHint, FolderList, REPO_HINT } from "./StorageCleaner";

const SIZE_COL = "w-[68px] shrink-0 text-right";
const FREE_COL = "w-[76px] shrink-0 text-right";
const CHECK_COL = "w-[22px] shrink-0";
const OPEN_COL = "w-5 shrink-0";

export function Check({
  state,
  label,
  title,
  disabled,
  onToggle,
}: {
  state: PickState;
  label: string;
  title?: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <span className={cn("relative z-[1] flex", CHECK_COL, disabled && "opacity-40 [&_button]:cursor-default")}>
      <StageCheck state={state} label={label} title={title ?? label} disabled={disabled} onToggle={onToggle} />
    </span>
  );
}

export function StorageHead({
  checks,
  state,
  disabled,
  onToggle,
}: {
  checks: boolean;
  state: PickState;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center gap-2.5 px-3.5 pb-1 text-[11px] text-muted">
      {checks ? (
        <Check state={state} label="Select all projects" disabled={disabled} onToggle={onToggle} />
      ) : null}
      <span className="min-w-0 flex-1">Project</span>
      <span className={SIZE_COL} title={REPO_HINT}>
        Repo
      </span>
      <span className={SIZE_COL}>TwanAgent</span>
      {checks ? <span className={FREE_COL}>Can free</span> : null}
      <span className={OPEN_COL} />
      <span className={OPEN_COL} />
    </div>
  );
}

const size = (bytes: number | null | undefined) => (bytes == null ? "—" : formatBytes(bytes));

export function StorageLine({
  item,
  largest,
  skip,
  checks,
  state,
  pickable,
  locked,
  measuring,
  now,
  onRefresh,
  onToggle,
}: {
  item: StorageItem;
  /** Bytes of the largest top-level row, which fills the bar. */
  largest: number;
  skip: ReadonlySet<CleanableKind>;
  checks: boolean;
  state: PickState;
  pickable: boolean;
  locked: boolean;
  /** This row is being measured or waits for it. */
  measuring: boolean;
  now: number;
  onRefresh: () => void;
  onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { row, depth, members, totals } = item;
  const isGroup = members != null;
  const folders = isGroup ? [] : cleanableOf(row, skip);
  const trees = row.storage?.worktrees ?? [];
  const expandable = !isGroup && (folders.length > 0 || trees.length > 0);
  const age = activeLabel(row.activeAt);
  const chats = totals.chats ? countLabel(totals.chats, "chat") : "No chats";
  const where = isGroup ? `Group of ${countLabel(members.length, "project")}` : shortPath(row.path);
  const blocked = row.busy && totals.savings > 0;
  const canPick = checks && pickable && !locked;
  const act = canPick ? onToggle : expandable ? () => setOpen(!open) : undefined;
  const fill = percentOf(totals.bytes ?? 0, largest);
  const freeShare = percentOf(totals.savings, totals.bytes ?? 0);
  const times = (members ?? [row]).flatMap((item) => (item.storage?.measuredAt ? [item.storage.measuredAt] : []));
  const measuredAt = times.length ? Math.min(...times) : null;
  const measured = measuring ? "Measuring…" : rowAgeLabel(measuredAt, now);

  return (
    <div className="relative">
      {depth ? <span aria-hidden className="absolute inset-y-0 w-px bg-ink/10" style={{ left: checks ? 61 : 29 }} /> : null}
      <div
        className={cn(
          "group/row relative flex items-center gap-2.5 rounded-[10px] px-3.5 py-2",
          controlTransition,
          state === "all" && checks ? "bg-ok/[0.07] hover:bg-ok/[0.1]" : "hover:bg-ink/[0.04]",
        )}
      >
        {checks ? (
          pickable || blocked ? (
            <Check
              state={state}
              label={isGroup ? `Select every project in ${row.name}` : `Select ${row.name}`}
              title={blocked ? "A chat is working here. Clean up after it finishes." : undefined}
              disabled={!canPick}
              onToggle={onToggle}
            />
          ) : (
            <span className={CHECK_COL} />
          )
        ) : null}
        <button
          type="button"
          disabled={!act}
          onClick={act}
          tabIndex={canPick ? -1 : undefined}
          aria-expanded={!canPick && expandable ? open : undefined}
          // The click area covers the row. Controls beside it sit above it.
          className={cn(
            "flex min-w-0 flex-1 items-center gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-[10px] enabled:cursor-pointer focus-visible:after:ring-2 focus-visible:after:ring-accent/30 focus-visible:after:ring-inset",
            depth > 0 && "ml-8",
          )}
        >
          <Tile
            path={row.path}
            icon={row.missing ? "exclamationmark.triangle" : isGroup ? "square.stack" : undefined}
            tone={row.missing ? "text-err" : undefined}
          />
          <span className="block min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className={cn("truncate", labelClass, isGroup && "font-medium")}>{row.name}</span>
              {row.missing ? <Tag tone="err">Folder not found</Tag> : null}
              {row.busy && !isGroup ? (
                <Tag tone="ok" title="A chat is working here. Clean up after it finishes.">
                  <span className="size-1.5 animate-pulse rounded-full bg-ok motion-reduce:animate-none" />
                  Working
                </Tag>
              ) : null}
              {trees.length ? (
                <Tag title={trees.map((tree) => tree.branch).join(", ")}>
                  <Symbol name="arrow.triangle.branch" className="size-2.5" />
                  {trees.length}
                  <span className="sr-only"> worktrees</span>
                </Tag>
              ) : null}
            </span>
            <span
              className={cn("block truncate", detailClass)}
              title={[isGroup ? "" : row.path, age ? `Active ${age.toLowerCase()}` : "", measuredAt ? `Measured ${new Date(measuredAt).toLocaleString()}` : ""]
                .filter(Boolean)
                .join(" · ") || undefined}
            >
              {chats} · {measured ? `${measured} · ` : ""}
              {where}
            </span>
          </span>
        </button>
        <span
          className={cn(SIZE_COL, "text-[12px] tabular-nums", isGroup ? "font-medium text-ink" : "text-ink/85")}
          title={REPO_HINT}
        >
          <span className="sr-only">Repo data </span>
          {totals.bytes == null && measuring && !row.missing ? "…" : size(totals.split?.repo ?? totals.bytes)}
          {fill > 0 ? (
            <span aria-hidden className="mt-1 ml-auto flex h-[3px] w-full justify-end">
              <span className="flex h-full min-w-[3px] overflow-hidden rounded-full bg-accent/70" style={{ width: `${fill}%` }}>
                <span className="ml-auto h-full bg-ok" style={{ width: `${freeShare}%` }} />
              </span>
            </span>
          ) : null}
        </span>
        <span className={cn(SIZE_COL, "text-[12px] text-muted tabular-nums")} title={totals.split ? appHint(totals.split) : undefined}>
          <span className="sr-only">TwanAgent data </span>
          {size(appBytes(totals.split))}
        </span>
        {checks ? (
          <span
            className={cn(
              FREE_COL,
              "text-[12px] tabular-nums",
              totals.savings > 0 && !blocked ? "text-ok" : "text-muted",
              state !== "none" && "font-medium",
            )}
          >
            <span className="sr-only">Can free </span>
            {totals.savings > 0 ? formatBytes(totals.savings) : "—"}
          </span>
        ) : null}
        {row.missing ? (
          <span className={OPEN_COL} />
        ) : (
          <IconButton
            tone="flat"
            size="sm"
            className={cn(
              "relative z-[1]",
              !measuring && "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
            )}
            label={measuring ? `Measuring ${row.name}` : `Measure ${row.name} again`}
            disabled={measuring || locked}
            onClick={onRefresh}
          >
            <Symbol name="arrow.clockwise" className={cn("size-3", measuring && "animate-spin motion-reduce:animate-none")} />
          </IconButton>
        )}
        {expandable ? (
          <IconButton
            tone="flat"
            size="sm"
            className="relative z-[1]"
            label={`${open ? "Hide" : "Show"} details for ${row.name}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Symbol name={open ? "chevron.down" : "chevron.right"} className="size-3" />
          </IconButton>
        ) : (
          <span className={OPEN_COL} />
        )}
      </div>
      {open && expandable ? (
        <div className="mr-3.5 mb-2 grid gap-2.5 rounded-[8px] bg-ink/[0.03] px-3 py-2" style={{ marginLeft: (checks ? 46 : 14) + (depth ? 32 : 0) + 44 }}>
          {folders.length ? (
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted">Generated folders</div>
              <FolderList folders={folders} treeLabel={(tree) => worktreeLabel(row.storage, tree)} />
            </div>
          ) : null}
          {trees.length ? (
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted">Worktrees</div>
              <ul className="m-0 grid list-none gap-0.5 p-0 text-[12px]">
                {trees.map((tree) => (
                  <li key={tree.path} className="flex min-w-0 items-center gap-2 py-0.5" title={tree.path}>
                    <Symbol name="arrow.triangle.branch" className="size-3 shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate text-ink/85">{tree.branch}</span>
                    <span className="shrink-0 text-muted tabular-nums">{size(tree.bytes)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CloudStorageLine({ item }: { item: StorageItem }) {
  const { row } = item;
  const age = activeLabel(row.activeAt);
  return (
    <div className={cn("flex items-center gap-3 rounded-[10px] px-3.5 py-2 hover:bg-ink/[0.04]", controlTransition)}>
      <Tile path={row.path} icon="server.rack" />
      <div className="min-w-0 flex-1">
        <div className={cn("truncate", labelClass)}>{row.name}</div>
        <div className={cn("truncate", detailClass)} title={row.remotePath}>
          {row.remotePath || row.machine}
        </div>
      </div>
      <span className="flex shrink-0 items-center gap-3 text-[12px] text-muted tabular-nums">
        <span className="w-16 text-right">{row.chats ? countLabel(row.chats, "chat") : "No chats"}</span>
        <span className="w-16 text-right max-md:hidden">{age || "—"}</span>
      </span>
    </div>
  );
}
