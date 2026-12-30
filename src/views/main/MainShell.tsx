import { OpenLinks, WorkspaceFileLinks } from "../../components/ChatMarkdown";
import { BrowserHost } from "./BrowserPane";
import { CaptainWatcher } from "../../components/CaptainWatcher";
import { CommandPalette } from "../../components/CommandPalette";
import { DeleteProjectDialog, ProjectContextMenu } from "../../components/AllProjectsList";
import { Flash } from "../../components/Flash";
import { FolderDialog } from "../../components/FolderDialog";
import { isAppProject } from "../../lib/all-projects";
import { isMacOS, WindowButtons } from "../../components/WindowButtons";
import { SpaceCorner } from "../../components/SpaceCorner";
import { AppSidebar } from "./AppSidebar";
import { ChatStage } from "./ChatStage";
import { useMain } from "./context";
import { LandingScreen } from "./LandingScreen";
import { CreateCaptainDialog } from "./CreateCaptainDialog";
import { NewThreadModal } from "./NewThreadModal";
import { newThreadOpen } from "../../lib/new-thread-open";
import { DocsDialog } from "../docs/DocsDialog";
import { SettingsDialog } from "../settings/SettingsDialog";
import { UsageDialog } from "../usage/UsageDialog";

export function MainShell() {
  const { showLanding } = useMain();
  return (
    <>
      <CommandPalette />
      <DocsDialog />
      <UsageDialog />
      <SettingsDialog />
      {showLanding ? <LandingScreen /> : <WorkspaceShell />}
      <NewThreadModal />
      <CreateCaptainDialog />
      <CaptainWatcher />
    </>
  );
}

function WorkspaceShell() {
  const {
    applyWorkspace,
    assignDraftProject,
    deleteProjectFromSidebar,
    folderOpen,
    legacyProjectsRoot,
    openProjectSettings,
    pendingDeleteProject,
    projectMenu,
    projectsRoot,
    recents,
    setFolderOpen,
    setPendingDeleteProject,
    setProjectMenu,
    sidebarCollapsed,
    startNewChat,
    openWorkspaceFile,
    openBrowserLink,
    workspace,
  } = useMain();

  return (
    <OpenLinks open={openBrowserLink}>
    <WorkspaceFileLinks workspace={workspace || null} onOpenFile={openWorkspaceFile}>
      <div className="relative isolate flex h-full min-w-0 overflow-hidden bg-sidebar">
        <SpaceCorner />
        {sidebarCollapsed && isMacOS() ? (
          <div className="pointer-events-none absolute top-0 left-0 z-40 flex h-11 items-center">
            <div className="pointer-events-auto">
              <WindowButtons />
            </div>
          </div>
        ) : null}
        <Flash />
        {folderOpen ? (
          <FolderDialog
            onClose={() => setFolderOpen(false)}
            onPick={(path) => {
              if (newThreadOpen()) assignDraftProject(path);
              else applyWorkspace(path);
            }}
            showProjects
            recents={recents}
          />
        ) : null}
        <BrowserHost />
        <AppSidebar />
        {projectMenu ? (
          <ProjectContextMenu
            x={projectMenu.x}
            y={projectMenu.y}
            name={projectMenu.name}
            path={projectMenu.path}
            onNewChat={() => {
              void startNewChat();
              setProjectMenu(null);
            }}
            onCaptain={() => {
              void startNewChat("captain");
              setProjectMenu(null);
            }}
            onSettings={() => {
              openProjectSettings(projectMenu.path, projectMenu.name);
              setProjectMenu(null);
            }}
            onDelete={() => {
              setPendingDeleteProject({ path: projectMenu.path, name: projectMenu.name });
              setProjectMenu(null);
            }}
            onCopied={() => setProjectMenu(null)}
          />
        ) : null}
        {pendingDeleteProject ? (
          <DeleteProjectDialog
            name={pendingDeleteProject.name}
            path={pendingDeleteProject.path}
            appManaged={
              isAppProject(pendingDeleteProject.path, projectsRoot) ||
              isAppProject(pendingDeleteProject.path, legacyProjectsRoot)
            }
            onCancel={() => setPendingDeleteProject(null)}
            onConfirm={(mode) => {
              void deleteProjectFromSidebar(pendingDeleteProject.path, mode);
              setPendingDeleteProject(null);
            }}
          />
        ) : null}
        <ChatStage />
      </div>
    </WorkspaceFileLinks>
    </OpenLinks>
  );
}
