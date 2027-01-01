import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { AnchoredMenu, MenuItem, MenuLabel, MenuSeparator } from "../../components/ContextMenu";
import { ProjectMark } from "../../components/ProjectMark";
import { Symbol } from "../../components/Symbol";
import { isMacOS } from "../../components/WindowButtons";
import { menuItemClass } from "../../components/ui/styles";
import { favoriteProjectsFirst, isProjectFavorite, isSameProject, type SidebarChatOrder } from "../../lib/all-projects";
import { tip } from "../../lib/tooltip";
import { SidebarSearch } from "./SidebarSearch";

export type SidebarProjectChoice = {
  path: string;
  name: string;
  remote?: boolean;
};

type Menu = "add" | "filter" | "view";

const iconButtonClass =
  "flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] transition-colors duration-150";

export const SidebarToolbar = memo(function SidebarToolbar({
  query,
  onQuery,
  projects,
  projectPath,
  onProject,
  favorites = [],
  onToggleFavorite,
  onNew,
  onNewDialog,
  onCaptain,
  projectsOpen,
  onToggleProjects,
  chatOrder,
  onChatOrder,
}: {
  query: string;
  onQuery: (next: string) => void;
  projects: readonly SidebarProjectChoice[];
  /** Empty shows every project's chats. */
  projectPath: string;
  onProject: (path: string) => void;
  favorites?: readonly string[];
  onToggleFavorite?: (path: string) => void;
  onNew: () => void;
  onNewDialog: () => void;
  onCaptain: () => void;
  /** The folder tree, with every chat under its project. */
  projectsOpen: boolean;
  onToggleProjects: () => void;
  chatOrder: SidebarChatOrder;
  onChatOrder: (next: SidebarChatOrder) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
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

  function opener(next: Menu, alignRight = 0) {
    return {
      type: "button" as const,
      "aria-expanded": menu === next,
      "aria-haspopup": "menu" as const,
      onMouseDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
      onClick: (event: { currentTarget: HTMLElement }) => {
        if (menu === next) {
          setMenu(null);
          return;
        }
        const box = event.currentTarget.getBoundingClientRect();
        setAnchor({ x: alignRight ? Math.max(8, box.right - alignRight) : box.left, y: box.bottom + 6 });
        setMenu(next);
      },
    };
  }
  const choose = (run: () => void) => () => {
    setMenu(null);
    run();
  };
  const showTree = (tree: boolean) =>
    choose(() => {
      if (tree !== projectsOpen) onToggleProjects();
    });
  const mac = isMacOS();

  return (
    <div ref={bar} data-tip-group="bottom" className="relative z-20 flex flex-col gap-1.5 px-2 pt-1 pb-1.5">
      <SidebarSearch flush query={query} onQuery={onQuery} />
      <div className="flex items-center gap-0.5">
        <button
          {...opener("filter")}
          aria-label={picked ? `Project filter, ${picked.name}` : "Filter by project"}
          className={`flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[12px] font-medium transition-colors duration-150 ${
            menu === "filter" ? "bg-wash text-ink" : picked ? "text-ink hover:bg-wash" : "text-muted hover:bg-wash hover:text-ink"
          }`}
        >
          {picked ? (
            <ProjectMark path={picked.path} remote={Boolean(picked.remote)} className="size-3.5" />
          ) : (
            <Symbol name="rectangle.stack" className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{picked ? picked.name : "All projects"}</span>
          <Symbol name="chevron.down" className="size-3 shrink-0 opacity-70" />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            {...opener("view", 200)}
            {...tip("View options")}
            aria-label="View options"
            className={`${iconButtonClass} ${menu === "view" ? "bg-wash text-ink" : "text-muted hover:bg-wash hover:text-ink"}`}
          >
            <Symbol name="slider.horizontal.3" className="size-[15px]" />
          </button>
          <button
            {...opener("add", 220)}
            {...tip("New")}
            aria-label="New"
            className={`${iconButtonClass} ${menu === "add" ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"}`}
          >
            <Symbol name="rail.compose" className="size-[15px]" />
          </button>
        </div>
      </div>
      {menu === "add" ? (
        <AnchoredMenu x={anchor.x} y={anchor.y} label="New" className="w-[220px]">
          <MenuItem onClick={choose(onNew)}>
            <span className="flex-1">New chat</span>
            <span className="text-[11px] text-muted">{mac ? "⌘N" : "Ctrl+N"}</span>
          </MenuItem>
          <MenuItem onClick={choose(onNewDialog)}>
            <span className="flex-1 whitespace-nowrap">New chat in dialog</span>
            <span className="pl-3 text-[11px] whitespace-nowrap text-muted">{mac ? "⇧⌘N" : "Ctrl+Shift+N"}</span>
          </MenuItem>
          <MenuItem onClick={choose(onCaptain)}>Captain</MenuItem>
        </AnchoredMenu>
      ) : null}
      {menu === "view" ? (
        <AnchoredMenu x={anchor.x} y={anchor.y} label="View" className="w-[200px]">
          <MenuLabel>Show chats</MenuLabel>
          <Choice label="In one list" selected={!projectsOpen} onClick={showTree(false)} />
          <Choice label="By project" selected={projectsOpen} onClick={showTree(true)} />
          {projectsOpen ? (
            <>
              <MenuSeparator />
              <MenuLabel>Order</MenuLabel>
              <Choice label="Manual order" selected={chatOrder !== "finished"} onClick={choose(() => onChatOrder("manual"))} />
              <Choice label="Newest finished" selected={chatOrder === "finished"} onClick={choose(() => onChatOrder("finished"))} />
            </>
          ) : null}
        </AnchoredMenu>
      ) : null}
      {menu === "filter" ? (
        <AnchoredMenu x={anchor.x} y={anchor.y} label="Projects" className="w-[264px]">
          <div className="flex h-8 items-center">
            <Choice
              label="All projects"
              selected={!picked}
              mark={<Symbol name="rectangle.stack" className="size-4 shrink-0 text-muted" />}
              onClick={choose(() => onProject(""))}
            />
          </div>
          <MenuSeparator />
          <div className="max-h-[min(360px,60vh)] overflow-y-auto">
            {favoriteProjectsFirst([...projects], favorites).map((project) => {
              const selected = isSameProject(project.path, projectPath);
              const favorite = isProjectFavorite(favorites, project.path);
              return (
                <div key={project.path} className={`group/row flex h-8 items-center rounded-[5px] ${selected ? "bg-select" : "hover:bg-wash"}`}>
                  <Choice
                    label={project.name}
                    selected={selected}
                    bare
                    mark={<ProjectMark path={project.path} remote={project.remote} className="size-4" />}
                    onClick={choose(() => onProject(selected ? "" : project.path))}
                  />
                  {onToggleFavorite ? (
                    <button
                      type="button"
                      aria-label={favorite ? `Unfavorite ${project.name}` : `Favorite ${project.name}`}
                      aria-pressed={favorite}
                      {...tip(favorite ? "Remove from favorites" : "Add to favorites", { side: "right" })}
                      onClick={() => onToggleFavorite(project.path)}
                      className={`mr-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] ${
                        favorite ? "text-warn" : "text-muted opacity-0 group-hover/row:opacity-100 hover:text-ink focus-visible:opacity-100"
                      }`}
                    >
                      <Symbol name={favorite ? "star.fill" : "star"} className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              );
            })}
            {projects.length ? null : <p className="px-2 py-2 text-[12px] text-muted">No projects yet</p>}
          </div>
        </AnchoredMenu>
      ) : null}
    </div>
  );
});

function Choice({
  label,
  selected,
  mark,
  bare = false,
  onClick,
}: {
  label: string;
  selected: boolean;
  mark?: ReactNode;
  /** The row around it paints the background. */
  bare?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onClick}
      className={`${bare ? "flex h-full w-full items-center gap-2 rounded-[5px] px-2 py-1 text-left text-[13px]" : menuItemClass} min-w-0 cursor-pointer ${
        selected ? "text-ink" : "text-ink/80"
      }`}
    >
      {mark}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {selected ? <Symbol name="checkmark" className="size-3.5 shrink-0 text-accent" /> : null}
    </button>
  );
}
