import { useCallback, useEffect, useLayoutEffect, useRef, useState, memo } from "react";
import { Symbol } from "../../components/Symbol";
import { headerBarClass, isWindows, WindowButtons } from "../../components/WindowButtons";
import { toggleProjectFavorite, type SidebarChatOrder } from "../../lib/all-projects";
import { tip } from "../../lib/tooltip";
import type { ProjectGit } from "../../lib/project-git";
import type { GitWorktree } from "../../lib/tauri.ts";
import type { TodoBadge } from "../../lib/todo";
import { PROJECT_PATHS_EVENT, SIDEBAR_DEFAULT, loadProjectFavorites, loadSidebarChatOrder, saveProjectFavorites, saveSidebarChatOrder, saveSidebarWidth } from "../../lib/prefs";
import type { ConversationSummary } from "../../lib/tauri";
import { useMainSlice } from "./context";
import { ProjectsNav } from "./ProjectsNav";
import { RAIL_WIDTH } from "./SidebarRail";

export const AppSidebar = memo(function AppSidebar() {
  const {
    closeServers,
    onSidebarResizeStart,
    openFolder,
    openServers,
    showServers,
    setSidebarWidth,
    openSettings,
    openUsage,
    openDocs,
    sidebarDragging,
    sidebarWidth,
    sidebarCollapsed,
    setSidebarCollapsed,
  } = useMainSlice(
    ["showServers", "sidebarDragging", "sidebarWidth", "sidebarCollapsed"],
    ["closeServers", "onSidebarResizeStart", "openFolder", "openServers", "setSidebarWidth", "openSettings", "openUsage", "openDocs", "setSidebarCollapsed"],
  );
  const [usageHover, setUsageHover] = useState(false);
  const [chatOrder, setChatOrder] = useState<SidebarChatOrder>(loadSidebarChatOrder);
  const chooseChatOrder = useCallback((next: SidebarChatOrder) => {
    setChatOrder(next);
    saveSidebarChatOrder(next);
  }, []);
  const sidebarRef = useRef<HTMLElement>(null);
  // Rows are clicked, not tabbed. A focused control is what WKWebView paints as a selection bar.
  useLayoutEffect(() => {
    const root = sidebarRef.current;
    if (!root) return;
    const skip = (scope: HTMLElement) => {
      for (const el of scope.querySelectorAll<HTMLElement>("button, [role='button']")) {
        if (el.tabIndex !== -1) el.tabIndex = -1;
      }
    };
    skip(root);
    // A running chat swaps its label often. Look only at what was added.
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.tabIndex !== -1 && node.matches("button, [role='button']")) node.tabIndex = -1;
          if (node.childElementCount) skip(node);
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const [favoritePaths, setFavoritePaths] = useState(loadProjectFavorites);
  useEffect(() => {
    const refresh = () => {
      setFavoritePaths(loadProjectFavorites());
    };
    window.addEventListener(PROJECT_PATHS_EVENT, refresh);
    return () => window.removeEventListener(PROJECT_PATHS_EVENT, refresh);
  }, []);
  const toggleFavorite = useCallback((path: string) => {
    setFavoritePaths((prev) => {
      const next = toggleProjectFavorite(prev, path);
      saveProjectFavorites(next);
      return next;
    });
  }, []);
  const [archiveOpen, setArchiveOpen] = useState<Record<string, boolean>>({});
  const [gitByProject, setGitByProject] = useState<Record<string, ProjectGit>>({});
  const [worktreesByRepo, setWorktreesByRepo] = useState<Record<string, GitWorktree[]>>({});
  const [worktreeChats, setWorktreeChats] = useState<Record<string, ConversationSummary[]>>({});
  const [todoByChat, setTodoByChat] = useState<Record<string, TodoBadge>>({});

  const collapsed = sidebarCollapsed;
  const [railHost, setRailHost] = useState<HTMLDivElement | null>(null);

  return (
    <aside
      ref={sidebarRef}
      className={`relative flex shrink-0 flex-col overflow-hidden bg-transparent ${collapsed ? "z-10" : "z-0"} ${sidebarDragging ? "" : "transition-[width] duration-200 ease-out"}`}
      style={{ width: collapsed ? RAIL_WIDTH : sidebarWidth }}
    >
      {collapsed ? <div ref={setRailHost} className="absolute inset-0 z-30" /> : null}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        title="Drag to resize"
        hidden={collapsed}
        onPointerDown={onSidebarResizeStart}
        onDoubleClick={() => {
          setSidebarWidth(SIDEBAR_DEFAULT);
          saveSidebarWidth(SIDEBAR_DEFAULT);
        }}
        className="group absolute inset-y-0 right-0 z-20 w-2 cursor-col-resize touch-none"
      >
        <span
          aria-hidden
          className={`pointer-events-none absolute inset-y-0 right-0 w-0.5 ${
            sidebarDragging ? "bg-accent/40" : "group-hover:bg-accent/30"
          }`}
        />
      </div>
      <div className={collapsed ? "hidden" : "contents"}>
      <div data-tip-group="bottom" className={`relative z-30 flex shrink-0 items-center gap-0.5 pr-2 ${headerBarClass()}`} data-tauri-drag-region>
        {isWindows() ? null : <WindowButtons />}
        <HeaderButton label="Hide sidebar" icon="sidebar.left" onClick={() => setSidebarCollapsed(true)} className={isWindows() ? "ml-2" : ""} />
        <div className="h-full min-w-0 flex-1" data-tauri-drag-region />
        <HeaderButton label="Servers" icon="server.rack" on={showServers} onClick={showServers ? closeServers : openServers} />
        <HeaderButton label="Add project" icon="folder.badge.plus" onClick={openFolder} />
      </div>
      <div className="relative z-10 flex min-h-0 flex-1 flex-col">
        <ProjectsNav
          usageHover={usageHover}
          setUsageHover={setUsageHover}
          archiveOpen={archiveOpen}
          setArchiveOpen={setArchiveOpen}
          gitByProject={gitByProject}
          setGitByProject={setGitByProject}
          worktreesByRepo={worktreesByRepo}
          setWorktreesByRepo={setWorktreesByRepo}
          worktreeChats={worktreeChats}
          setWorktreeChats={setWorktreeChats}
          todoByChat={todoByChat}
          setTodoByChat={setTodoByChat}
          openSettings={openSettings}
          openUsage={openUsage}
          openDocs={openDocs}
          chatOrder={chatOrder}
          onChatOrder={chooseChatOrder}
          favoritePaths={favoritePaths}
          onToggleFavorite={toggleFavorite}
          railHost={collapsed ? railHost : null}
          onExpand={() => setSidebarCollapsed(false)}
        />
      </div>
      </div>
    </aside>
  );
});

function HeaderButton({
  label,
  icon,
  on,
  onClick,
  className = "",
}: {
  label: string;
  icon: string;
  on?: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      {...tip(label)}
      onClick={onClick}
      className={`flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] transition-colors duration-150 ${
        on ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
      } ${className}`}
    >
      <Symbol name={icon} className="size-4" />
    </button>
  );
}
