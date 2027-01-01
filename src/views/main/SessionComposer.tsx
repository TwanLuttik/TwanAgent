import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Composer } from "../../components/Composer";
import { ProviderSetupNotice } from "../../components/composer/ProviderSetupNotice";
import { useChatUsage } from "../../hooks/useLiveTurns";
import { bumpFileRefresh } from "../../lib/file-structure";
import * as api from "../../lib/tauri";
import {
  provisionalWorktreeName,
  publishWorktreeList,
  subscribeWorktreeLists,
  worktreeChoices,
  worktreeListsFor,
  worktreeNameForChat,
  worktreeNameFromPrompt,
  worktreeNameRevision,
} from "../../lib/worktree";
import { contextWindowForModel } from "../../lib/context";
import { providerProfile, providerReadyFor, providerSetupPrompt } from "../../lib/provider";
import { requestProviderSetup } from "../../lib/provider-setup";
import { imagesForChat, setImagesForChat } from "../../lib/image";
import { folderName, projectKey, type ChatImage } from "../../lib/core";
import { isGlobalCaptainHome } from "../../lib/captain-profile";
import { projectVocabulary, rewriteEffort } from "../../lib/dictation-cleanup";
import { speechReady } from "../../hooks/useSpeech";
import { todosFromMessages } from "../../lib/todo";
import { setNewThreadOpen } from "../../lib/new-thread-open";
import { chatProviderAccount, pendingChatAccount, subscribePendingChatAccount } from "../../lib/provider-account";
import { useComposerDraft } from "../../lib/composer-draft";
import { chatHasRunningTurn, composerSettingsForChat, draftForChat } from "../../lib/turn";
import { useGroupMembers, useProjectGroups } from "../../lib/project-groups";
import { useCaptainProfile } from "../../components/CaptainChannel";
import { ReplyBanner } from "../../components/captain/ReplyBanner";
import { useApp } from "../../state/app-state";
import { useMain } from "./context";

export const SessionComposer = memo(function SessionComposer({
  placement,
  chatId,
}: {
  placement: "landing" | "chat" | "thread";
  /** Split panes pass the chat this input belongs to. The focused chat is the default. */
  chatId?: string;
}) {
  const {
    activeId,
    addPromptImages,
    pickPromptImages,
    pickRecording,
    contextWindow,
    conversations,
    draft,
    drafts,
    draftImages,
    draftPastes,
    mentionFiles,
    allProjectGroups,
    applyWorkspace,
    assignDraftProject,
    effort,
    messages,
    model,
    models,
    openFolder,
    permission,
    pickContextWindow,
    pickEffort,
    pickModel,
    pickProviderAccount,
    pickPermission,
    pickPlanMode,
    planMode,
    draftPlanPending,
    reloadRuntime,
    recheckRuntime,
    openSettings,
    setSettingsTab,
    remoteWorkspace,
    runtime,
    runningTurns,
    send,
    setDraft,
    setChatDraft,
    setDraftPastes,
    setDraftImages,
    stop,
    workspace,
  } = useMain();
  const { setFlash } = useApp();
  const groupMembers = useGroupMembers(workspace);
  const projectGroups = useProjectGroups();
  const [checkingOut, setCheckingOut] = useState(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const checkoutLock = useRef(false);
  const createLock = useRef(false);
  const [runServer, setRunServer] = useState("");
  const worktreeTick = useSyncExternalStore(subscribeWorktreeLists, worktreeNameRevision, worktreeNameRevision);
  void worktreeTick;
  const threadDraft = "new-thread";
  const boundId = placement === "thread" ? threadDraft : (chatId ?? activeId);
  const chatUsage = useChatUsage(boundId);
  const suggestedWorktree =
    worktreeNameForChat(boundId) ||
    worktreeNameFromPrompt(
      String((placement === "thread" ? undefined : messages.find((item: { role: string; content?: string | null }) => item.role === "user"))?.content ?? ""),
    );
  async function openPullRequest(number: number) {
    const here = workspace;
    if (!here || createLock.current || checkoutLock.current || !number) return;
    // A checkout that is already here just opens. The spinner is for the fetch.
    const branch = `pr/${number}`;
    const already = worktreeListsFor(here).some((row) => row.branch === branch);
    checkoutLock.current = true;
    if (!already) setCheckingOut(number);
    try {
      const added = await api.gitPullRequestCheckout(here, number);
      if (workspaceRef.current !== here) return;
      publishWorktreeList(here, added.worktrees);
      bumpFileRefresh();
      if (added.opened) {
        if (placement === "thread") assignDraftProject(added.opened);
        else applyWorkspace(added.opened);
      }
    } catch (err) {
      if (workspaceRef.current === here) setFlash({ kind: "err", text: String(err) });
    } finally {
      checkoutLock.current = false;
      setCheckingOut(0);
    }
  }
  async function createWorktree(branch: string) {
    // An empty name still checks out a folder. A later reply replaces that branch.
    const here = workspace;
    const name = branch.trim() || suggestedWorktree || provisionalWorktreeName();
    if (!here || createLock.current || checkoutLock.current) return;
    createLock.current = true;
    try {
      const added = await api.gitWorktreeAdd(here, name, true);
      if (workspaceRef.current !== here) return;
      publishWorktreeList(here, added.worktrees);
      bumpFileRefresh();
      if (added.opened) {
        if (placement === "thread") assignDraftProject(added.opened);
        else applyWorkspace(added.opened);
      }
    } catch (err) {
      if (workspaceRef.current === here) setFlash({ kind: "err", text: String(err) });
    } finally {
      createLock.current = false;
    }
  }
  const focused = placement !== "thread" && (!boundId || boundId === activeId);
  const row = conversations.find((item: { id: string }) => item.id === boundId);
  const pendingAccount = useSyncExternalStore(
    subscribePendingChatAccount,
    pendingChatAccount,
    pendingChatAccount,
  );
  const drafting = placement === "thread" || !boundId;
  const accountId = drafting ? pendingAccount : chatProviderAccount(row?.provider_account);
  const settings = focused
    ? { model, effort, contextWindow, permission }
    : composerSettingsForChat(
        {
          model: row?.model,
          effort: row?.effort,
          contextWindow: row?.context_window,
          permission: row?.permission,
        },
        models,
        { model, effort, contextWindow, permission },
      );
  const draftKey = focused ? activeId : boundId;
  const boundDraft = useComposerDraft(draftKey, focused ? draft : draftForChat(drafts, boundId));
  const boundImages = imagesForChat(draftImages, boundId);
  const writeDraft = focused ? setDraft : (text: string) => setChatDraft(boundId, text);
  const todos = useMemo(
    () => (boundId === activeId ? todosFromMessages(messages) : []),
    [boundId, activeId, messages],
  );
  const landing = placement === "landing";
  const thread = placement === "thread";
  const captain = placement === "chat" && row?.kind === "captain";
  const captainName = useCaptainProfile(captain ? boundId : "", captain ? (row?.title ?? "") : "").name.trim() || "Captain";
  const projectOpen = !captain && (drafting || (focused && messages.length === 0));
  // The dialog picks settings for a chat that does not exist yet.
  const settingsId = thread ? "" : boundId;
  const localProject =
    Boolean(workspace) &&
    !remoteWorkspace &&
    !allProjectGroups.some((group) => projectKey(group.path) === projectKey(workspace) && group.remote);
  const showServer = projectOpen && localProject;
  useEffect(() => {
    setRunServer("");
  }, [workspace, boundId]);
  const profile = providerProfile(settings.model);
  const { ready: providerReady, hint } = providerReadyFor(settings.model, runtime?.providers, runtime?.ready);
  const blocked = Boolean(runtime) && !providerReady;
  // A CLI login happens in a terminal. Look again when this window comes back.
  useEffect(() => {
    if (!blocked) return;
    const onFocus = () => recheckRuntime();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [blocked, recheckRuntime]);
  const ask = `Ask ${profile.agentName}…`;
  const message = captain ? `Message ${captainName}` : `Message ${profile.agentName}…`;
  const openVoiceSettings = () => {
    if (thread) setNewThreadOpen(false);
    setSettingsTab("voice");
    openSettings();
  };
  const dictationTerms = () => {
    const project = !workspace || isGlobalCaptainHome(workspace)
      ? ""
      : allProjectGroups.find((group) => projectKey(group.path) === projectKey(workspace))?.name || folderName(workspace);
    const recent = boundId === activeId
      ? (messages as { role: string; content?: string | null }[])
          .slice(-30)
          .filter((item) => (item.role === "user" || item.role === "assistant") && typeof item.content === "string")
          .map((item) => item.content)
          .join("\n")
      : "";
    return projectVocabulary(project, mentionFiles ?? [], `${recent}\n${boundDraft}`);
  };
  const efforts = models.find((item: { id: string }) => item.id === settings.model)?.efforts ?? [];
  return (
    <Composer
      dictationOwner={draftKey}
      onVoiceSettings={openVoiceSettings}
      onDictateCheck={async () => {
        if (await speechReady()) return true;
        openVoiceSettings();
        return false;
      }}
      dictationContext={{
        terms: dictationTerms,
        rewrite:
          providerReady && !remoteWorkspace
            ? {
                model: settings.model,
                effort: rewriteEffort(efforts),
                account: accountId ?? "",
                workspace: workspace ?? "",
                conversation: drafting ? "" : boundId,
              }
            : undefined,
        onNotice: (text) => setFlash({ kind: "err", text }),
      }}
      onTranscribeFile={() => void pickRecording(boundId)}
      onDictateError={(message) => setFlash({ kind: "err", text: message })}
      draft={boundDraft}
      onDraft={writeDraft}
      onSend={() => {
        if (!thread) {
          void send(boundId, undefined, showServer ? runServer : "");
          return;
        }
        const text = boundDraft;
        setNewThreadOpen(false, "keep");
        void send("", text, showServer ? runServer : "");
        setChatDraft(threadDraft, "");
      }}
      onStop={() => stop(boundId)}
      busy={chatHasRunningTurn(runningTurns, boundId)}
      ready={providerReady}
      notice={
        blocked ? (
          <ProviderSetupNotice
            text={hint || (profile.id === "xai" && runtime?.hint) || `${profile.agentName} isn’t connected yet.`}
            action={`Connect ${profile.agentName}`}
            onAction={() => {
              if (thread) setNewThreadOpen(false);
              requestProviderSetup(profile.id);
              setSettingsTab("providers");
              openSettings();
            }}
          />
        ) : captain ? (
          <ReplyBanner chatId={boundId} />
        ) : null
      }
      placeholder={
        !providerReady
          ? providerSetupPrompt(settings.model, landing || drafting ? "start" : "continue")
          : landing
            ? ask
            : message
      }
      workspace={workspace}
      projects={allProjectGroups}
      projectGroups={projectGroups}
      showProject={projectOpen}
      showServer={showServer}
      runServer={runServer}
      onRunServer={setRunServer}
      worktreeLocked={Boolean(boundId) && !projectOpen}
      showWorkspaceName={workspaceNameVisible(workspace, !projectOpen)}
      onOpenProject={(path, created) => {
        if (drafting) assignDraftProject(path, created);
        else applyWorkspace(path, "", created?.name ?? "", created?.remote ?? false);
      }}
      onOpenWorktree={
        thread || groupMembers || captain
          ? undefined
          : (path) => {
              // A new chat only picks where the first prompt lands. Opening the folder
              // would load a conversation that checkout already has.
              if (drafting) assignDraftProject(path);
              else applyWorkspace(path);
            }
      }
      onCreateWorktree={groupMembers ? undefined : (branch) => void createWorktree(branch)}
      onOpenPullRequest={groupMembers ? undefined : (number) => void openPullRequest(number)}
      checkingOutPullRequest={checkingOut}
      suggestedWorktree={suggestedWorktree}
      onOpenFolder={openFolder}
      models={models}
      onAccountsChange={() => reloadRuntime(true)}
      model={settings.model}
      onModel={(id) => pickModel(id, thread ? "" : boundId)}
      accountId={accountId}
      onAccount={
        remoteWorkspace
          ? undefined
          : (id) => pickProviderAccount(id, thread || !boundId ? "" : boundId)
      }
      lockedProviders={remoteWorkspace ? remoteWorkspace.providers ?? [] : null}
      effort={settings.effort}
      onEffort={(id) => pickEffort(id, settingsId)}
      contextWindow={settings.contextWindow}
      onContextWindow={(tokens) => pickContextWindow(tokens, settingsId)}
      permission={settings.permission}
      onPermission={(id) => pickPermission(id, boundId)}
      planMode={!profile.planMode ? undefined : thread ? (draftPlanPending ? "pending" : "off") : focused ? planMode : undefined}
      onPlanMode={profile.planMode && (focused || thread) ? (mode) => pickPlanMode(mode, boundId) : undefined}
      autoFocus={landing || thread}
      compact={!landing}
      inline={captain}
      tall={projectOpen}
      usage={landing || drafting ? undefined : chatUsage}
      usageWindow={
        landing
          ? undefined
          : settings.contextWindow > 0
            ? settings.contextWindow
            : contextWindowForModel(
                settings.model,
                models.find((item: { id: string; context_window?: number }) => item.id === settings.model)?.context_window,
              )
      }
      mentionFiles={mentionFiles}
      pastes={draftPastes}
      onPastes={setDraftPastes}
      images={boundImages}
      onImages={(next: ChatImage[]) =>
        setDraftImages((prev: Record<string, ChatImage[]>) => setImagesForChat(prev, boundId, next))
      }
      onAddImages={(files) => void addPromptImages(files, boundId)}
      onPickImages={() => void pickPromptImages(boundId)}
      todos={todos}
      commandChatId={landing ? "" : boundId}
    />
  );
});

/** The composer folder name repeats a linked checkout, whose branch is already on the worktree bar. */
function workspaceNameVisible(workspace: string, locked: boolean): boolean {
  if (!locked || !workspace) return true;
  const current = worktreeChoices(workspace, worktreeListsFor(workspace)).current;
  if (!current || current.main) return true;
  return folderName(workspace).toLowerCase() !== current.branch.toLowerCase();
}
