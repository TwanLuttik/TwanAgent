import { useMemo, useState } from "react";
import { MACRO_ICON } from "../../components/captain/MacroBits";
import { MacroEditor } from "../../components/captain/MacroEditor";
import { MacroProposalRow, MacroRow, MacroRunHere } from "../../components/captain/MacroList";
import { ListSkeleton } from "../../components/Skeleton";
import { Symbol } from "../../components/Symbol";
import { Button } from "../../components/ui/button";
import { useCaptainSelect } from "../../hooks/useCaptainSelect";
import { useMacros } from "../../hooks/useMacros";
import { blankMacro, groupMacros, isLive, plural, sameProject } from "../../lib/captain-macros";
import { captainCan } from "../../lib/captain-settings";
import { isCaptainProject } from "../../lib/create-captain";
import { saveMacro } from "../../lib/macro-store";
import { folderName } from "../../lib/project-rows";
import { settingsProjectLists } from "../../lib/settings-projects";
import { withoutLinkedWorktrees } from "../../lib/worktree";
import { useMainSlice } from "../main/context";
import { Group, Page } from "./SettingsChrome";
import { EmptyState, SearchField } from "./SettingsList";

const FIELDS = ["allProjectGroups", "workspace"] as const;

export function MacrosPane() {
  const { allProjectGroups, workspace } = useMainSlice(FIELDS);
  const captains = useCaptainSelect((view) => view.captains);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);

  const projects = useMemo(() => {
    const { local, cloud } = settingsProjectLists(withoutLinkedWorktrees(allProjectGroups));
    return [...local, ...cloud].filter((p) => !p.missing && isCaptainProject(p.path)).map((p) => ({ path: p.path, remote: p.place === "cloud", name: p.machine ? `${p.name} (${p.machine})` : p.name }));
  }, [allProjectGroups]);

  const servers = useMemo(() => {
    const out = projects.filter((p) => p.remote).map((p) => p.path);
    for (const c of captains) if (c.remote && captainCan(c, "macros") && c.home && !out.some((p) => sameProject(p, c.home))) out.push(c.home);
    return out;
  }, [projects, captains]);
  const board = useMacros({ servers });

  const nameOf = (path: string) => projects.find((p) => sameProject(p.path, path))?.name ?? folderName(path);
  const groups = groupMacros(board.macros, query, nameOf);
  const proposals = board.proposals.filter((p) => p.status === "pending");
  const orphans = board.runs.filter((r) => isLive(r) && !board.macros.some((m) => m.id === r.macro_id));
  const here = projects.find((p) => sameProject(p.path, workspace || ""))?.path ?? projects[0]?.path ?? "";
  const empty = !board.macros.length && !proposals.length;

  const create = (
    <Button size="sm" variant="primary" disabled={!projects.length} onClick={() => setAdding(true)}>
      <Symbol name="plus" className="size-3" />
      New macro
    </Button>
  );

  return (
    <Page
      title="Macros"
      text="Fixed sequences of steps that run directly, without an agent loop. Run them yourself or let a captain start them."
      action={
        empty ? null : (
          <div className="flex items-center gap-2">
            {board.macros.length > 3 || query ? <SearchField label="Search macros" value={query} onChange={setQuery} className="w-44" /> : null}
            {create}
          </div>
        )
      }
    >
      {board.error ? (
        <p role="alert" className="m-0 rounded-[10px] bg-err/10 px-3 py-2 text-[12px] text-err">
          {board.error}
        </p>
      ) : null}
      {adding ? (
        <MacroEditor start={blankMacro(here)} title="New macro" saveLabel="Create" projects={projects.map((p) => ({ value: p.path, label: p.name }))} projectName={nameOf(here)} onSave={(m) => saveMacro(m)} onClose={() => setAdding(false)} />
      ) : null}
      {!board.loaded ? (
        <ListSkeleton label="Loading macros" rows={3} />
      ) : empty ? (
        <EmptyState icon={MACRO_ICON} title="No macros yet" text={projects.length ? "Make one here, or ask a captain to turn work it repeats into a macro." : "Add a project first. Every macro belongs to one."}>
          {projects.length ? create : null}
        </EmptyState>
      ) : null}
      {orphans.map((r) => (
        <MacroRunHere key={r.id} run={r} />
      ))}
      {proposals.length && !query ? (
        <section className="grid gap-2">
          <h3 className="m-0 text-[13px] font-medium text-ink">Proposed by captains</h3>
          {proposals.map((p) => (
            <MacroProposalRow key={p.id} proposal={p} author={captains.find((c) => c.id === p.captain_id)?.name || "A captain"} projectName={nameOf(p.draft.project)} />
          ))}
        </section>
      ) : null}
      {query && !groups.length ? <p className="m-0 text-[12px] text-muted">No macros match that search.</p> : null}
      {groups.map((g) => (
        <Group key={g.project} title={g.name} note={plural(g.macros.length, "macro")}>
          {g.macros.map((m) => (
            <MacroRow key={m.id} macro={m} runs={board.runs} projectName={g.name} />
          ))}
        </Group>
      ))}
    </Page>
  );
}
