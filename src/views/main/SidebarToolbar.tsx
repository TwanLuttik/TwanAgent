import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnchoredMenu, MenuItem } from "../../components/ContextMenu";
import { ProjectMark } from "../../components/ProjectMark";
import { Symbol } from "../../components/Symbol";
import { isMacOS } from "../../components/WindowButtons";
import { menuItemClass } from "../../components/ui/styles";
import { isSameProject } from "../../lib/all-projects";
import { SidebarSearch } from "./SidebarSearch";

export type SidebarProjectChoice = {
  path: string;
  name: string;
  remote?: boolean;
};

const textButtonClass =
  "inline-flex max-w-[11rem] cursor-pointer items-center gap-1 text-[11px] font-medium text-ink/80 hover:text-ink disabled:cursor-default disabled:opacity-35";

function menuAnchor(node: HTMLElement | null) {
  if (!node) return { x: 0, y: 0 };
  const box = node.getBoundingClientRect();
  return { x: box.right, y: box.bottom + 6 };
}

export function SidebarToolbar({
  query,
  onQuery,
  projects,
  projectPath,
  onProject,
  onNew,
  onCaptain,
  projectsOpen,
  onToggleProjects,
}: {
  query: string;
  onQuery: (next: string) => void;
  projects: readonly SidebarProjectChoice[];
  /** Empty shows every project's chats. */
  projectPath: string;
  onProject: (path: string) => void;
  onNew: () => void;
  onCaptain: () => void;
  /** The folder tree, with every chat under its project. */
  projectsOpen: boolean;
  onToggleProjects: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<"add" | "filter" | null>(null);
  const [anchor, setAnchor] = useState({ x: 0, y: 0 });
  const picked = projects.find((project) => isSameProject(project.path, projectPath));

  useEffect(() => {
    if (!menu) return;
    function close(event: MouseEvent) {
      const target = event.target;
      if (target instanceof Node && bar.current?.contains(target)) return;
      setMenu(null);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
    }
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  function toggle(next: "add" | "filter", node: HTMLElement | null) {
    if (menu === next) {
      setMenu(null);
      return;
    }
    setAnchor(menuAnchor(node));
    setMenu(next);
  }

  return (
    <div ref={bar} className="relative z-20 px-2 pt-2 pb-1">
      <SidebarSearch flush query={query} onQuery={onQuery} />
      <div className="flex items-center gap-1 px-1.5 pt-1.5">
        <button
          type="button"
          aria-pressed={projectsOpen}
          aria-label="Chats by project"
          title="Chats by project"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={onToggleProjects}
          className={`flex size-6 shrink-0 items-center justify-center rounded-[6px] ${
            projectsOpen ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
          }`}
        >
          <Symbol name="list.tree" className="size-3.5" />
        </button>
        <div className="ml-auto flex items-center justify-end gap-3">
        <button
          ref={filterButton}
          type="button"
          aria-expanded={menu === "filter"}
          aria-haspopup="menu"
          title={picked ? picked.name : "All projects"}
          aria-label={picked ? `Project filter, ${picked.name}` : "Filter by project"}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => toggle("filter", filterButton.current)}
          className={textButtonClass}
        >
          <span className="truncate">{picked ? picked.name : "All projects"}</span>
          <Symbol name="chevron.down" className="size-2.5 shrink-0 text-muted" />
        </button>
        <button
          ref={addButton}
          type="button"
          aria-expanded={menu === "add"}
          aria-haspopup="menu"
          title="New"
          aria-label="New"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => toggle("add", addButton.current)}
          className={textButtonClass}
        >
          <span>New</span>
          <Symbol name="chevron.down" className="size-2.5 shrink-0 text-muted" />
        </button>
        </div>
      </div>
      {menu === "add" ? (
        <AnchoredMenu x={anchor.x} y={anchor.y} label="New">
          <MenuItem
            onClick={() => {
              setMenu(null);
              onNew();
            }}
          >
            <span className="flex-1">New chat</span>
            <span className="text-[11px] text-muted">{isMacOS() ? "⌘N" : "Ctrl+N"}</span>
          </MenuItem>
          <MenuItem
            onClick={() => {
              setMenu(null);
              onCaptain();
            }}
          >
            Captain
          </MenuItem>
        </AnchoredMenu>
      ) : null}
      {menu === "filter" ? (
        <AnchoredMenu x={anchor.x} y={anchor.y} label="Projects" className="w-56">
          <div className="max-h-80 overflow-y-auto">
            <FilterRow
              label="All projects"
              selected={!picked}
              onClick={() => {
                setMenu(null);
                onProject("");
              }}
            />
            {projects.map((project) => (
              <FilterRow
                key={project.path}
                label={project.name}
                selected={isSameProject(project.path, projectPath)}
                mark={<ProjectMark path={project.path} remote={project.remote} className="size-4" />}
                onClick={() => {
                  setMenu(null);
                  onProject(isSameProject(project.path, projectPath) ? "" : project.path);
                }}
              />
            ))}
          </div>
        </AnchoredMenu>
      ) : null}
    </div>
  );
}

function FilterRow({
  label,
  selected,
  mark,
  onClick,
}: {
  label: string;
  selected: boolean;
  mark?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`${menuItemClass} cursor-pointer ${selected ? "bg-select text-ink" : "text-ink/80"}`}
    >
      {mark ?? <Symbol name={selected ? "folder.fill" : "folder"} className="size-4 shrink-0 text-muted" />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}
