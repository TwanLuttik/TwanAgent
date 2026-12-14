export type ThreadSourceId = "github" | "folder" | "git" | "empty";

export type ThreadSource = {
  id: ThreadSourceId;
  title: string;
  hint: string;
};

/** Where a new project can live. The machine count includes this Mac. */
export function threadSources(query: string, machines: number): ThreadSource[] {
  const extra = Math.max(0, machines - 1);
  const rows: ThreadSource[] = [
    { id: "github", title: "GitHub repository", hint: "Install the GitHub App" },
    {
      id: "folder",
      title: "Folder on a machine",
      hint: extra > 0 ? `This Mac, ${extra} more` : "This Mac",
    },
    { id: "git", title: "Git URL", hint: "Clone onto this Mac" },
    { id: "empty", title: "Empty project", hint: "No repository yet" },
  ];
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter(
    (row) => row.title.toLowerCase().includes(needle) || row.hint.toLowerCase().includes(needle),
  );
}
