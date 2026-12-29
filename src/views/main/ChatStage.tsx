import { startTransition, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Editor } from "../../components/Editor";
import { Workspace } from "../../components/Workspace";
import { BrowserPane } from "./BrowserPane";
import { afterInput } from "../../lib/after-input";
import { isSameProject } from "../../lib/all-projects";
import { overlayCoversChat } from "../../lib/overlay";
import { holdPaneSelection, paneProjectFollow } from "../../lib/pane-follow";
import { filePanePending } from "../../lib/pane-sessions";
import {
  editorFileView,
  markdownViewForTab,
  pinEditorTab,
  selectChatTab,
  selectEditorTab,
  setEditorMarkdownView,
} from "../../lib/editor";
import { splitGroupForChat } from "../../lib/split-pane";
import { peekComposerDraft, publishComposerDraft } from "../../lib/composer-draft";
import { appendSelectionToDraft } from "../../lib/editor-selection";
import { PANE_DEFAULT, PANE_MAX, PANE_MIN, loadMarkdownOpenMode, loadPaneWidth, saveComposerDraft, savePaneWidth } from "../../lib/prefs";
import { markPaneResizing, markPaneSliding, requestPaneFit } from "../../lib/terminal-fit";
import { ServersDialog } from "../../components/ServersDialog";
import { ProjectSettingsView } from "../ProjectSettingsView";
import { SETTINGS_TABS } from "../SettingsView";
import { SettingsDialog } from "../settings/SettingsDialog";
import { PullRequestView } from "../PullRequestView";
import { UsageView } from "../UsageView";
import { Symbol } from "../../components/Symbol";
import { isMacOS, isWindows, WindowButtons } from "../../components/WindowButtons";
import { CenterTabs } from "./AppChrome";
import { useMain, useSidebar } from "./context";
import { CaptainTeamPane } from "../../components/CaptainTeamPane";
import { captainMemberPick, subscribeCaptainMember } from "../../lib/captain";
import { ChatColumn } from "./ChatColumn";
import { SplitRow } from "./SplitChatPane";

export function ChatStage() {
  const {
    activeId,
    conversations,
    messages,
    openingId,
    allProjectGroups,
    applyWorkspace,
    closeFileTab,
    closeOverlays,
    closeProjectSettings,
    closeServers,
    closeSettings,
    closeUsage,
    dirtyFiles,
    editor,
    folderOpen,
    opened,
    openChat,
    openWorkspaceFile,
    overlay,
    pendingClosePath,
    setDirtyFiles,
    setDrafts,
    setEditor,
    settingsTab,
    bumpFiles,
    chatTabs,
    tabItems,
    splitChatIds,
    tabMenu,
    setTabMenu,
    splitChat,
    splitSelected,
    unsplitChat,
    focusSplitPane,
    closeChatTab,
    runningTurns,
    paneCollapsed,
    setPaneCollapsed,
    sidebarCollapsed,
    setSidebarCollapsed,
    workspace,
    browser,
    blurBrowser,
    selectBrowserTab,
    closeBrowserTab,
    pulls,
    selectPullTab,
    closePullTab,
    notePullTitle,
  } = useMain();
  const { openProjectFromSidebar, rememberOpenedProject } = useSidebar();
  const fullPage = overlayCoversChat(overlay);
  const settingsOpen = overlay.kind === "settings";
  const settingsSection = SETTINGS_TABS.find((row) => row.id === settingsTab);
  const pullTab = pulls.tabs.find((tab) => tab.id === pulls.activeId) ?? null;
  const pullOpen = pulls.focused && pullTab != null && !settingsOpen && !fullPage;
  const chatHidden = fullPage || settingsOpen || pullOpen;
  // A new chat has no transcript yet. The files pane stays with a real conversation.
  const newChat = !activeId && messages.length === 0 && !openingId;
  const [paneWorkspace, setPaneWorkspace] = useState(workspace);
  // A click between chats in this project must not unmount the file pane.
  // `activeId` is empty for a frame while the next transcript loads.
  const [paneChat, setPaneChat] = useState(activeId);
  const paneProjectRef = useRef(workspace);
  // The highlight belongs to the tree still on screen. Pointing it at the next
  // project's file would reconcile that whole tree on the click.
  const heldPaneSelection = useRef<string | null>(editor.activePath ?? null);
  const paneSwitching = filePanePending(paneWorkspace, workspace);
  if (!paneSwitching) heldPaneSelection.current = editor.activePath ?? null;
  const paneSelectedPath = holdPaneSelection(paneSwitching, heldPaneSelection.current, editor.activePath ?? null);
  const [paneWidth, setPaneWidth] = useState(loadPaneWidth);
  const paneSlotRef = useRef<HTMLDivElement>(null);
  const paneBodyRef = useRef<HTMLDivElement>(null);
  const paneWidthRef = useRef(paneWidth);
  paneWidthRef.current = paneWidth;
  // The slot stays mounted while closed so opening only changes its width.
  // Mounting it at full width on the click left the open with no start frame.
  const [paneSliding, setPaneSliding] = useState(false);
  const [paneResizing, setPaneResizing] = useState(false);
  // Off until the user opens or closes, so a pane that loads open does not slide in.
  const [paneMotion, setPaneMotion] = useState(false);
  const paneAvailable = Boolean(paneWorkspace && (activeId || paneChat) && !newChat && !chatHidden);
  function slidePane(collapsed: boolean) {
    const reduce =
      typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduce) {
      setPaneMotion(true);
      setPaneSliding(true);
    }
    setPaneCollapsed(collapsed);
  }
  useEffect(() => {
    if (!workspace || !opened) return;
    // The same folder can come back under a canonical path. That is not a new
    // project: keep the tree mounted and point it at the spelling now in use.
    // Leaving the pane on the old spelling made `pending` stay true, so the
    // right sidebar spinner never left, including for an existing chat.
    // A different project waits. Rebuilding files and the terminal in this
    // effect is what freezes the conversation that was just selected.
    if (paneProjectFollow(paneProjectRef.current, workspace) === "now") {
      paneProjectRef.current = workspace;
      setPaneWorkspace(workspace);
      return;
    }
    const next = workspace;
    return afterInput(() => {
      paneProjectRef.current = next;
      startTransition(() => setPaneWorkspace(next));
    });
  }, [workspace, opened]);
  useEffect(() => {
    if (activeId) setPaneChat(activeId);
  }, [activeId]);
  const wasPaneSliding = useRef(false);
  useLayoutEffect(() => {
    markPaneSliding(paneSliding);
    if (wasPaneSliding.current && !paneSliding) requestPaneFit();
    wasPaneSliding.current = paneSliding;
    return () => markPaneSliding(false);
  }, [paneSliding]);
  useEffect(() => () => markPaneResizing(false), []);
  const browserTab = browser.focused
    ? (browser.tabs.find((tab) => tab.id === browser.activeId) ?? null)
    : null;
  // Open, or still sliding shut. The pane column includes the header, so the
  // chat tabs grow into that space as it closes.
  const captainId =
    (conversations as { id: string; kind?: string | null }[]).find((row) => row.id === activeId)?.kind === "captain"
      ? activeId
      : "";
  const [paneMode, setPaneMode] = useState<"team" | "files">("team");
  const memberPick = useSyncExternalStore(subscribeCaptainMember, captainMemberPick, captainMemberPick);
  const seenMemberPick = useRef(0);
  useEffect(() => {
    if (captainId) setPaneMode("team");
  }, [captainId]);
  useEffect(() => {
    if (!memberPick.memberId || memberPick.nonce === seenMemberPick.current) return;
    if (memberPick.captainId !== captainId) return;
    seenMemberPick.current = memberPick.nonce;
    setPaneMode("team");
    if (paneCollapsed) slidePane(false);
  }, [memberPick, captainId, paneCollapsed]);
  const showTeam = Boolean(captainId) && paneMode === "team";
  const paneShown = paneAvailable && (!paneCollapsed || paneSliding);

  // Conversations sit straight on the window background. Other screens keep their fill.
  const chatShown = !chatHidden && !browserTab && !(editor.focus === "file" && editor.activePath && opened);

  return (
    <div className={`relative z-10 flex min-h-0 min-w-0 flex-1 bg-transparent ${paneShown ? "gap-2" : ""}`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="chrome-tab-row relative z-10 flex h-11 shrink-0 items-stretch bg-transparent" data-tauri-drag-region>
        {sidebarCollapsed ? (
          <button
            type="button"
            aria-label="Show sidebar"
            title="Show sidebar"
            onClick={() => setSidebarCollapsed(false)}
            className={`${isMacOS() ? "ml-9 mr-2" : "ml-2"} flex size-7 shrink-0 items-center justify-center self-center rounded-[6px] text-muted hover:bg-wash hover:text-ink`}
          >
            <Symbol name="sidebar.left" className="size-3.5" />
          </button>
        ) : null}
        {!fullPage ? (
          <CenterTabs
            editor={editor}
            chats={chatTabs}
            items={tabItems}
            activeChatId={activeId}
            runningTurns={runningTurns}
            dirtyFiles={dirtyFiles}
            pendingClosePath={pendingClosePath}
            menu={tabMenu}
            settings={
              settingsOpen
                ? { label: settingsSection?.label ?? "Settings", icon: settingsSection?.icon ?? "gear" }
                : null
            }
            onCloseSettings={closeSettings}
            browser={browser}
            pulls={pulls}
            onPull={(id) => {
              if (settingsOpen) closeSettings();
              selectPullTab(id);
            }}
            onClosePull={closePullTab}
            onBrowser={(id) => {
              if (settingsOpen) closeSettings();
              selectBrowserTab(id);
            }}
            onCloseBrowser={closeBrowserTab}
            onChat={(id) => {
              if (settingsOpen) closeSettings();
              blurBrowser();
              setEditor((prev: typeof editor) => selectChatTab(prev));
              const group = splitGroupForChat(tabItems, id);
              if (group) {
                const pane = group.chatIds[0] === id ? 0 : 1;
                focusSplitPane(group.id, pane);
                return;
              }
              if (id !== activeId) void openChat(id);
            }}
            onCloseChat={closeChatTab}
            onFile={(path) => {
              if (settingsOpen) closeSettings();
              blurBrowser();
              setEditor((prev: typeof editor) => selectEditorTab(prev, path));
            }}
            onCloseFile={closeFileTab}
            onMenu={setTabMenu}
            onSplit={splitChat}
            onSplitSelected={splitSelected}
            onUnsplit={unsplitChat}
            onCloseMenu={() => setTabMenu(null)}
          />
        ) : (
          <div className="min-h-11 min-w-0 flex-1 self-stretch" data-tauri-drag-region />
        )}
        {isWindows() && !paneShown ? <WindowButtons /> : null}
      </div>
      <div
        className={`relative z-10 flex min-h-0 flex-1 border ${chatShown ? "border-transparent bg-transparent" : "border-line/35 bg-canvas"} ${
          paneShown ? "rounded-tl-[12px] rounded-tr-[12px]" : "rounded-tl-[12px]"
        }`}
      >
        {/* Clip sits inside the stroke so the top-left curve is not cut off. */}
        <div
          className={`flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-tl-[11px] ${paneShown ? "rounded-tr-[11px]" : ""}`}
        >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {overlay.kind === "project" ? (
            <ProjectSettingsView
              name={overlay.name}
              path={overlay.path}
              hosted={allProjectGroups.some((group) => group.remote && isSameProject(group.path, overlay.path))}
              onClose={folderOpen ? undefined : closeProjectSettings}
            />
          ) : null}
          {overlay.kind === "usage" ? (
            <UsageView onClose={folderOpen ? undefined : closeUsage} />
          ) : null}
          {overlay.kind === "servers" ? (
            <ServersDialog
              onClose={folderOpen ? () => undefined : closeServers}
              onOpenProject={(path, name) => applyWorkspace(path, "", name, true)}
            />
          ) : null}
          {/* Settings fills this canvas and keeps the tab bar. Stay mounted after the first open. */}
          <div className={settingsOpen ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
            <SettingsDialog />
          </div>
          {pullTab ? (
            <div className={pullOpen ? "flex min-h-0 min-w-0 flex-1" : "hidden"}>
              <PullRequestView
                key={pullTab.id}
                owner={pullTab.owner}
                repo={pullTab.repo}
                number={pullTab.number}
                onClose={blurBrowser}
                onTitle={(title) => notePullTitle(pullTab.id, title)}
              />
            </div>
          ) : null}
          {/* Chat and the file editor stay mounted under a full-page screen. */}
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col"
            style={chatHidden ? { display: "none" } : undefined}
          >
          {browserTab ? (
            <BrowserPane tab={browserTab} covered={chatHidden} />
          ) : editor.focus === "file" && editor.activePath && opened ? (
            <Editor
              workspace={workspace}
              path={editor.activePath}
              fileView={editorFileView(editor.tabs.find((tab: { path: string }) => tab.path === editor.activePath))}
              markdownView={markdownViewForTab(
                editor.activePath,
                loadMarkdownOpenMode(),
                editor.tabs.find((tab: { path: string }) => tab.path === editor.activePath)?.markdownView,
              )}
              onMarkdownView={(mode) =>
                setEditor((prev: typeof editor) => setEditorMarkdownView(prev, editor.activePath ?? "", mode))
              }
              onDirty={(path, dirty) => {
                setDirtyFiles((prev: Record<string, boolean>) => (prev[path] === dirty ? prev : { ...prev, [path]: dirty }));
                if (dirty) setEditor((prev: typeof editor) => pinEditorTab(prev, path));
              }}
              onSendToChat={(snippet) => {
                closeOverlays();
                setEditor((prev: typeof editor) => selectChatTab(prev));
                const base = peekComposerDraft(activeId) ?? "";
                const next = appendSelectionToDraft(base, snippet);
                saveComposerDraft(activeId, next);
                setDrafts(publishComposerDraft(activeId, next));
              }}
            />
          ) : splitChatIds.length > 1 && editor.focus === "chat" ? (
            <SplitRow ids={splitChatIds} />
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1" data-drop-chat={activeId || undefined}>
              <ChatColumn paneClosed={paneCollapsed && !paneSliding} />
            </div>
          )}
          </div>
        </div>
        {paneAvailable && paneCollapsed ? (
          <button
            type="button"
            aria-label={captainId ? "Show team" : "Show files"}
            title={captainId ? "Show team" : "Show files"}
            onClick={() => slidePane(false)}
            className="absolute top-2 right-2 z-30 flex size-7 items-center justify-center rounded-[6px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="sidebar.right" className="size-3.5" />
          </button>
        ) : null}
        </div>
      </div>
      </div>
        {paneAvailable ? (
          <div
            ref={paneSlotRef}
            data-pane-sliding={paneSliding ? "" : undefined}
            onTransitionEnd={(event) => {
              if (event.target !== event.currentTarget || event.propertyName !== "width") return;
              setPaneSliding(false);
            }}
            className={`relative min-h-0 shrink-0 self-stretch ${
              paneMotion && !paneResizing
                ? "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                : ""
            } ${paneSliding ? "will-change-[width]" : ""}`}
            style={{ width: paneCollapsed ? 0 : paneWidth }}
          >
            <div className="absolute inset-0 flex overflow-hidden">
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize workspace pane"
              title="Drag to resize"
              onPointerDown={(event) => {
                event.preventDefault();
                const handle = event.currentTarget;
                const slot = paneSlotRef.current;
                const body = paneBodyRef.current;
                if (!slot || !body) return;
                handle.setPointerCapture(event.pointerId);
                setPaneResizing(true);
                markPaneResizing(true);
                slot.setAttribute("data-pane-resizing", "");
                const right = slot.getBoundingClientRect().right;
                let latest = paneWidthRef.current;
                const move = (ev: PointerEvent) => {
                  latest = Math.min(PANE_MAX, Math.max(PANE_MIN, Math.round(right - ev.clientX)));
                  slot.style.width = `${latest}px`;
                  body.style.width = `${latest}px`;
                };
                const up = (ev: PointerEvent) => {
                  handle.releasePointerCapture(ev.pointerId);
                  handle.removeEventListener("pointermove", move);
                  handle.removeEventListener("pointerup", up);
                  handle.removeEventListener("pointercancel", up);
                  slot.removeAttribute("data-pane-resizing");
                  markPaneResizing(false);
                  setPaneResizing(false);
                  paneWidthRef.current = latest;
                  setPaneWidth(latest);
                  savePaneWidth(latest);
                  requestPaneFit();
                };
                handle.addEventListener("pointermove", move);
                handle.addEventListener("pointerup", up);
                handle.addEventListener("pointercancel", up);
              }}
              onDoubleClick={() => {
                setPaneWidth(PANE_DEFAULT);
                savePaneWidth(PANE_DEFAULT);
                requestPaneFit();
              }}
              data-tauri-drag-region="false"
              className="group absolute top-11 bottom-0 left-0 z-30 w-2 cursor-col-resize touch-none"
            >
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-0 w-0.5 group-hover:bg-accent/30"
              />
            </div>
            <div ref={paneBodyRef} className="relative h-full min-h-0 shrink-0" style={{ width: paneWidth }}>
              <div
                className={showTeam ? "pointer-events-none invisible absolute inset-0 overflow-hidden" : "h-full"}
                inert={showTeam ? true : undefined}
              >
                <Workspace
                  workspace={paneWorkspace}
                  selectedPath={paneSelectedPath}
                  onOpenFile={openWorkspaceFile}
                  onRefresh={bumpFiles}
                  onOpenWorkspace={(path) => {
                    rememberOpenedProject(path);
                    openProjectFromSidebar(path);
                  }}
                  onCollapse={() => slidePane(true)}
                  onShowTeam={captainId && !showTeam ? () => setPaneMode("team") : undefined}
                  pending={paneSwitching}
                  caption={isWindows() && paneShown ? <WindowButtons /> : null}
                />
              </div>
              {showTeam ? (
                <CaptainTeamPane
                  chatId={captainId}
                  onShowFiles={() => setPaneMode("files")}
                  onCollapse={() => slidePane(true)}
                  caption={isWindows() && paneShown ? <WindowButtons /> : null}
                />
              ) : null}
            </div>
            </div>
          </div>
        ) : null}
    </div>
  );
}
