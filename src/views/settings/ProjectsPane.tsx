import { Symbol } from "../../components/Symbol";
import { settingsProjectLists, type SettingsProject } from "../../lib/settings-projects";
import { useMain } from "../main/context";
import { Group, Page } from "./SettingsChrome";

export function ProjectsPane() {
  const { allProjectGroups } = useMain();
  const { local, cloud } = settingsProjectLists(allProjectGroups);
  return (
    <Page
      title="Projects"
      text="Folders on this Mac, and projects that live on a paired machine. Both lists are the ones already stored on this computer."
    >
      <ProjectGroup title="On this Mac" empty="No local projects yet." rows={local} />
      <ProjectGroup title="In the cloud" empty="No cloud projects yet." rows={cloud} />
    </Page>
  );
}

function ProjectGroup({ title, empty, rows }: { title: string; empty: string; rows: SettingsProject[] }) {
  return (
    <Group title={title} text={rows.length ? `${rows.length}` : undefined}>
      {rows.length === 0 ? (
        <p className="m-0 px-3.5 py-3 text-[12px] leading-relaxed text-muted">{empty}</p>
      ) : (
        rows.map((row) => <ProjectLine key={row.path} row={row} />)
      )}
    </Group>
  );
}

function ProjectLine({ row }: { row: SettingsProject }) {
  const cloud = row.place === "cloud";
  const where = cloud ? [row.machine, row.remotePath].filter(Boolean).join(" · ") : row.path;
  const chats = row.chats === 1 ? "1 chat" : `${row.chats} chats`;
  return (
    <div className="flex items-center gap-2 px-3.5 py-2">
      <Symbol name={cloud ? "cloud" : "folder"} className="size-3.5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-ink">{row.name}</div>
        <div className="truncate font-mono text-[11px] text-muted" title={where}>
          {where || row.path}
        </div>
      </div>
      <span className="shrink-0 text-[11px] text-muted">{chats}</span>
    </div>
  );
}
