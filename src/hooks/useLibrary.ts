import { useEffect, useRef } from "react";
import { isMacOS } from "../components/WindowButtons";
import { expectSidebarChat, isSameProject, prependChatInGroups, prependProjectChat } from "../lib/all-projects";
import { rememberShownTranscript } from "../lib/chat-window";
import type { ChatMessage } from "../lib/core";
import type { EditorState } from "../lib/editor";
import { registerHostedTailReset } from "../lib/hosted";
import { isNewChatDialogHotkey, isNewChatHotkey, isSettingsHotkey } from "../lib/hotkeys";
import type { TabItem } from "../lib/split-pane";
import { createPersistQueue } from "../lib/persist-queue";
import * as api from "../lib/tauri";
import { refuseLeavingOverlay } from "../lib/overlay";
import { noteScreenTranscript } from "../lib/transcript-open";
import { acceptCreatedChat } from "../lib/worktree";
import { bindCaptains } from "./library/captains";
import { bindChildCaptains } from "./library/child-captains";
import { useChildCaptainRows } from "./useChildCaptainRows";
import { useCaptainModels, useFollowedCaptainModels } from "./useCaptainModels";
import { bindChatSettings } from "./library/chat-settings";
import { bindHosted } from "./library/hosted";
import { bindOpenChat, type NewChatKind } from "./library/open-chat";
import { bindPersist } from "./library/persist";
import { bindProjectActions } from "./library/projects";
import { createLibraryScope, type HostedCatch, type LibraryDeps, type PersistPayload } from "./library/scope";

export type { LibraryDeps, RunTurn } from "./library/scope";

export function useLibrary(deps: LibraryDeps) {
  const {
    messages, activeId, hostedChats, openSettings, conversationsRef, workspaceRef,
    setAllProjectGroups, setConversations,
  } = deps;
  const openTabsRef = useRef<TabItem[]>(deps.openTabs ?? []);
  openTabsRef.current = deps.openTabs ?? openTabsRef.current;
  const editorsByProjectRef = useRef<Record<string, EditorState>>({});
  const hostedChatsRef = useRef(hostedChats);
  hostedChatsRef.current = hostedChats;
  const hostedWatchesRef = useRef(
    new Map<string, { streamId: string; ws: string; stop: () => void; attempt: number }>(),
  );
  const rejoinedHostedRef = useRef(new Set<string>());
  const hostedHoldRef = useRef(new Set<string>());
  const hostedCatchRef = useRef(new Map<string, HostedCatch>());
  const hostedCreatedRef = useRef(new Map<string, string>());
  const stopAllHostedRef = useRef<() => void>(() => {});
  const persistGen = useRef(new Map<string, number>());
  const persistTrail = useRef<ReturnType<typeof createPersistQueue<PersistPayload>> | null>(null);
  const shownMessages = useRef(new Map<string, ChatMessage[]>());
  const shownId = useRef(activeId);
  const shownList = useRef(messages);
  const openingChatRef = useRef("");
  shownId.current = rememberShownTranscript(
    shownMessages.current,
    shownId.current,
    activeId,
    messages,
    shownList.current,
  );
  shownList.current = messages;
  noteScreenTranscript(shownId.current);
  const expandProjectRef = useRef<(path: string) => void>(() => {});
  const startNewChatRef = useRef<(kind?: NewChatKind) => void>(() => {});
  const revealListedChatRef = useRef<((id: string) => boolean) | null>(null);
  const blurBrowserRef = useRef<(() => void) | null>(null);
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;

  const scope = createLibraryScope(deps, {
    openTabsRef,
    editorsByProjectRef,
    hostedChatsRef,
    hostedWatchesRef,
    rejoinedHostedRef,
    hostedHoldRef,
    hostedCatchRef,
    hostedCreatedRef,
    stopAllHostedRef,
    persistGen,
    persistTrail,
    shownMessages,
    shownId,
    shownList,
    openingChatRef,
    expandProjectRef,
    startNewChatRef,
    revealListedChatRef,
    blurBrowserRef,
    openSettingsRef,
  });
  const projects = bindProjectActions(scope);
  bindChatSettings(scope);
  const open = bindOpenChat(scope);
  const hosted = bindHosted(scope);
  const persisted = bindPersist(scope);
  const captains = bindCaptains(scope);
  const childCaptains = bindChildCaptains(scope);
  useChildCaptainRows(
    () => {
      childCaptains.fillChildRows();
      captains.followPhoneLooks();
    },
    deps.allProjectGroups,
    deps.conversations,
    deps.workspace,
  );
  useCaptainModels(captains.settleCaptainModels, deps.models.length, deps.allProjectGroups, deps.conversations.length);
  useFollowedCaptainModels(captains.followCaptainModel, captains.followRemoteModels);

  useEffect(() => () => stopAllHostedRef.current(), []);
  useEffect(() => {
    registerHostedTailReset((chatId) => {
      const box = hostedCatchRef.current.get(chatId);
      if (box) window.clearTimeout(box.timer);
      hostedCatchRef.current.delete(chatId);
    });
    return () => registerHostedTailReset(null);
  }, []);
  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | undefined;
    void api.onConversationCreated((event) => {
      if (gone) return;
      try {
        const path = event.workspace;
        const chat = event.conversation;
        if (!path || !chat?.id) return;
        const main = acceptCreatedChat(path, chat, event.worktrees);
        if (main) expandProjectRef.current(main);
        expandProjectRef.current(path);
        expectSidebarChat(chat.id);
        if (event.hosted) void scope.ensureHostedWatch(path, chat.id);
        // The project list and the thread list read this copy, not the open
        // conversation state. Updating only one of them is why a new chat is missing.
        setAllProjectGroups((prev) => prependChatInGroups(prev, path, chat));
        if (isSameProject(path, workspaceRef.current)) {
          setConversations((current) => {
            const next = prependProjectChat(current, chat);
            conversationsRef.current = next;
            return next;
          });
        }
      } catch {
        /* a bad payload should not take the window down */
      }
    }).then((stop) => {
      if (gone) stop();
      else unlisten = stop;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [conversationsRef, setAllProjectGroups, setConversations, workspaceRef]);
  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      const mac = isMacOS();
      if ((isSettingsHotkey(ev, mac) || isNewChatDialogHotkey(ev, mac) || isNewChatHotkey(ev, mac)) && refuseLeavingOverlay()) {
        ev.preventDefault();
        return;
      }
      if (isSettingsHotkey(ev, isMacOS())) {
        ev.preventDefault();
        openSettingsRef.current();
        return;
      }
      if (isNewChatDialogHotkey(ev, isMacOS())) {
        ev.preventDefault();
        startNewChatRef.current("dialog");
        return;
      }
      if (!isNewChatHotkey(ev, isMacOS())) return;
      ev.preventDefault();
      void startNewChatRef.current();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return {
    closeFileTab: projects.closeFileTab,
    openFolder: projects.openFolder,
    toggleProjectCollapsed: projects.toggleProjectCollapsed,
    reorderProjects: projects.reorderProjects,
    clearWorkspace: projects.clearWorkspace,
    deleteProjectFromSidebar: projects.deleteProjectFromSidebar,
    relocateProject: projects.relocateProject,
    forgetProjectRow: projects.forgetProjectRow,
    adoptWorktreeName: projects.adoptWorktreeName,
    placeChatOnWorktree: projects.placeChatOnWorktree,
    applyWorkspace: projects.applyWorkspace,
    assignDraftProject: projects.assignDraftProject,
    startNewChat: open.startNewChat,
    createCaptain: captains.createCaptain,
    updateCaptain: captains.updateCaptain,
    openSidebarChat: open.openSidebarChat,
    openProjectFromSidebar: projects.openProjectFromSidebar,
    switchToProject: projects.switchToProject,
    rememberOpenedProject: projects.rememberOpenedProject,
    openChat: open.openChat,
    revealListedChatRef,
    blurBrowserRef,
    toggleSubagent: projects.toggleSubagent,
    archiveChat: persisted.archiveChat,
    archiveChats: persisted.archiveChats,
    removeChat: persisted.removeChat,
    persist: persisted.persist,
    watchHosted: hosted.watchHosted,
    armHostedRuns: hosted.armHostedRuns,
    noteHostedTranscript: hosted.noteHostedTranscript,
    reorderChats: projects.reorderChats,
    shownMessages,
    shownId,
    openingChatRef,
  };
}
