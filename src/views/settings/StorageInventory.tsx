import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../../components/Button";
import { ListSkeleton } from "../../components/Skeleton";
import { Segmented } from "../../components/ui/nav";
import { useStorageCleaner, useStorageInventory } from "../../hooks/useStorageInventory";
import { projectKey } from "../../lib/core";
import { publishProjectGroups, useProjectGroups } from "../../lib/project-groups";
import { countLabel, settingsProjectsByMachine } from "../../lib/settings-projects";
import { measuredLabel } from "../../lib/storage-cache";
import {
  arrangeStorage,
  cleanPlan,
  pickable,
  pickState,
  savingsByKind,
  STORAGE_SORTS,
  storageLists,
  storageTotals,
  togglePicked,
  worktreeLabel,
  type CleanPlan,
  type StorageItem,
  type StorageSort,
} from "../../lib/storage-clean";
import * as api from "../../lib/tauri";
import { chatHasRunningTurn } from "../../lib/turn";
import { publishedWorktreeChats, subscribeWorktreeLists, withoutLinkedWorktrees, worktreeNameRevision } from "../../lib/worktree";
import { useSidebar } from "../main/context";
import { Empty, Group } from "./SettingsChrome";
import { EmptyState, SearchField, thisComputer } from "./SettingsList";
import { CleanBar, ConfirmCleanDialog, KindPicker, StorageOverview } from "./StorageCleaner";
import { CloudStorageLine, StorageHead, StorageLine } from "./StorageRow";

/** Kept while the app runs, like the order on the Projects page. */
let lastSort: StorageSort = "size";

const NONE = new Set<never>();

/** Local projects in their groups, with what each takes and can free, then cloud projects per machine. */
export function StorageInventory() {
  const { local, cloud, measuredAt, measuring, scanning, refresh, refreshOne, cancel, now } = useStorageInventory();
  const cleaner = useStorageCleaner();
  const { allProjectGroups, runningTurns, sidebarReady } = useSidebar();
  const groups = useProjectGroups();
  const treeTick = useSyncExternalStore(subscribeWorktreeLists, worktreeNameRevision, worktreeNameRevision);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState(lastSort);
  const [picked, setPicked] = useState<ReadonlySet<string>>(NONE);
  const [skip, setSkip] = useState<ReadonlySet<api.CleanableKind>>(NONE);
  // The dialog holds the plan it opened with, so it deletes exactly what it lists.
  const [confirming, setConfirming] = useState<CleanPlan | null>(null);

  useEffect(() => {
    let live = true;
    api.listProjectGroups().then(
      (rows) => {
        if (live && Array.isArray(rows)) publishProjectGroups(rows);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  const lists = useMemo(() => {
    void treeTick;
    const treeChats = new Map(Object.entries(publishedWorktreeChats()).map(([path, chats]) => [projectKey(path), chats]));
    return storageLists(sidebarReady === false ? [] : withoutLinkedWorktrees(allProjectGroups), local ?? [], cloud ?? [], {
      groups,
      worktreeChats: (path) => treeChats.get(projectKey(path)) ?? [],
      running: (id) => chatHasRunningTurn(runningTurns, id),
    });
  }, [allProjectGroups, sidebarReady, local, cloud, groups, runningTurns, treeTick]);

  const busy = useRef(new Set<string>());
  useEffect(() => {
    busy.current = new Set(lists.local.filter((row) => row.busy).map((row) => projectKey(row.path)));
  }, [lists]);

  const items = arrangeStorage(lists.local, { query, sort, groups, skip });
  const cloudItems = arrangeStorage(lists.cloud, { query, sort: sort === "name" ? "name" : "recent" });
  const machines = settingsProjectsByMachine(cloudItems);

  const kinds = savingsByKind(lists.local);
  const checks = kinds.length > 0;
  const totals = storageTotals(lists.local, skip);
  const plan = cleanPlan(lists.local, picked, skip);
  const shownKeys = pickable(items.filter((item) => !item.members).map((item) => item.row), skip);
  const shownState = pickState(shownKeys, picked);
  const available = cleanPlan(lists.local, new Set(shownKeys), skip).bytes;
  const cleaning = cleaner.phase.phase === "cleaning";
  const largest = Math.max(0, ...items.filter((item) => item.depth === 0).map((item) => item.totals.bytes ?? 0));

  const groupKeys = new Set(groups.map((group) => projectKey(group.path)));
  const projectCount = lists.local.filter((row) => !groupKeys.has(projectKey(row.path))).length;
  const treeCount = lists.local.reduce((sum, row) => sum + (row.storage?.worktrees.length ?? 0), 0);
  const counts = [countLabel(projectCount, "project"), countLabel(totals.chats, "chat"), countLabel(treeCount, "worktree")].join(" · ");
  const searching = query.trim().length > 0;
  const age = measuring ? "" : measuredLabel(measuredAt, now);
  const loading = local == null;

  function pick(keys: readonly string[]) {
    cleaner.dismiss();
    setPicked((now) => togglePicked(now, keys));
  }

  function toggleKind(kind: api.CleanableKind) {
    setSkip((now) => {
      const next = new Set(now);
      if (!next.delete(kind)) next.add(kind);
      return next;
    });
  }

  function clean({ jobs }: CleanPlan) {
    setConfirming(null);
    setPicked(NONE);
    void cleaner.start(jobs, (path) => busy.current.has(projectKey(path)));
  }

  const line = (item: StorageItem) => {
    const keys = pickable(item.shown ?? [item.row], skip);
    const rows = (item.members ?? [item.row]).filter((row) => !row.missing);
    return (
      <StorageLine
        key={item.row.path}
        item={item}
        largest={largest}
        skip={skip}
        checks={checks}
        state={pickState(keys, picked)}
        pickable={keys.length > 0}
        locked={cleaning}
        measuring={rows.some((row) => scanning.has(projectKey(row.path)))}
        now={now}
        onRefresh={() => rows.forEach((row) => refreshOne(row.path, row.name))}
        onToggle={() => pick(keys)}
      />
    );
  };

  return (
    <>
      {loading ? (
        <ListSkeleton label="Measuring projects" rows={6} className="py-2" />
      ) : (
        <>
          {totals.split ? (
            <StorageOverview split={totals.split} freeable={totals.savings} picked={plan.bytes} counts={counts} />
          ) : lists.local.length ? (
            <p className="m-0 text-[12px] text-muted tabular-nums">{counts}</p>
          ) : null}

          {lists.local.length ? (
            <Group
              title="Clean up"
              text={
                checks
                  ? "Remove dependencies, build output, and caches your projects can rebuild. Choose what to include, then select projects below."
                  : measuring
                    ? "Looking for generated folders…"
                    : "No generated folders to remove. This looks for node_modules, Rust target folders, and other output your projects can rebuild."
              }
            >
              {checks ? (
                <div className="px-3.5">
                  <KindPicker kinds={kinds} skip={skip} disabled={cleaning} onToggle={toggleKind} />
                </div>
              ) : null}
            </Group>
          ) : null}

          {lists.local.length + lists.cloud.length > 0 ? (
            <div className="-my-3 flex flex-wrap items-center gap-3">
              <SearchField value={query} onChange={setQuery} label="Search projects" className="min-w-40 flex-1" />
              <div className="flex items-center gap-1.5">
                <span className="text-[12px] text-muted">Sort by</span>
                <Segmented
                  look="flat"
                  label="Sort projects"
                  value={sort}
                  options={STORAGE_SORTS}
                  onChange={(next) => {
                    lastSort = next;
                    setSort(next);
                  }}
                />
              </div>
            </div>
          ) : null}

          {searching && !items.length && !cloudItems.length ? (
            <EmptyState icon="magnifyingglass" title="No matching projects" text={`Nothing matches “${query.trim()}”.`}>
              <Button size="sm" onClick={() => setQuery("")}>
                Clear search
              </Button>
            </EmptyState>
          ) : null}

          {items.length > 0 || !searching ? (
            <Group
              title={`On ${thisComputer()}`}
              action={
                lists.local.length ? (
                  <div className="flex items-center gap-3">
                    {age ? <span className="text-[12px] text-muted tabular-nums">{age}</span> : null}
                    {measuring ? (
                      <>
                        <span className="text-[12px] text-muted tabular-nums">
                          {scanning.size ? `Measuring, ${scanning.size} left…` : "Measuring…"}
                        </span>
                        <Button size="sm" onClick={cancel}>
                          Stop
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" disabled={cleaning} onClick={refresh}>
                        Refresh
                      </Button>
                    )}
                  </div>
                ) : undefined
              }
            >
              {items.length ? (
                <>
                  <StorageHead
                    checks={checks}
                    state={shownState}
                    disabled={cleaning || !shownKeys.length}
                    onToggle={() => pick(shownKeys)}
                  />
                  {items.map(line)}
                </>
              ) : (
                <Empty>No local projects yet.</Empty>
              )}
            </Group>
          ) : null}

          {checks || cleaner.phase.phase !== "idle" ? (
            <CleanBar
              phase={cleaner.phase}
              projects={plan.jobs.length}
              folders={plan.folders}
              bytes={plan.bytes}
              available={available}
              onSelectAll={shownKeys.length && shownState !== "all" ? () => pick(shownKeys) : undefined}
              onClear={() => setPicked(NONE)}
              onClean={() => setConfirming(plan)}
              onDismiss={cleaner.dismiss}
            />
          ) : null}
        </>
      )}

      {machines.map(({ machine, items: rows }) => (
        <Group
          key={machine}
          title={machine === "Cloud" ? "In the cloud" : `On ${machine}`}
          note={`${countLabel(rows.length, "project")} · stored on the machine`}
        >
          {rows.map((item) => (
            <CloudStorageLine key={item.row.path} item={item} />
          ))}
        </Group>
      ))}
      {!lists.cloud.length && !searching && cloud != null ? (
        <Group title="In the cloud">
          <Empty>No cloud projects yet.</Empty>
        </Group>
      ) : null}

      {confirming ? (
        <ConfirmCleanDialog
          {...confirming}
          treeLabel={(project, tree) =>
            worktreeLabel(lists.local.find((row) => row.path === project)?.storage ?? null, tree)
          }
          onCancel={() => setConfirming(null)}
          onConfirm={() => clean(confirming)}
        />
      ) : null}
    </>
  );
}
