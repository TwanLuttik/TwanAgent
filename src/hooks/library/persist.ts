import { conversationTitleFrom, lastChatLine, nowIso, projectKey, type ChatMessage } from "../../lib/core";
import { isSameProject, patchSidebarConversations, sidebarUpdatedAt, forgetSidebarChat, renameConversationInGroups, patchProjectConversations } from "../../lib/all-projects";
import { usageToPersist, type ChatUsage } from "../../lib/context";
import { displayProjectMentions, mentionProjectsNow } from "../../lib/project-mention";
import { chatCheckout, forgetChatCheckout, markWorktreeChatSettled, rememberChatCheckout } from "../../lib/worktree";
import { persistableCompaction, persistableMessages } from "../../lib/image";
import { loadCaptainProfiles } from "../../lib/captain-profile";
import { captainRecord, deleteCaptainRecord, removeServerCaptain } from "../../lib/captain-store";
import { closeTabChat } from "../../lib/split-pane";
import { liveUsage } from "../../lib/live-turns";
import { canPersistTurn, clearPendingForChat, clearUnseenFinished, composerChipOwnsChat, modelIdForPersist } from "../../lib/turn";
import { rememberUsedModels, replyModelsUsed } from "../../lib/provider-stack";
import { loadConversation, loadModel, saveConversation } from "../../lib/prefs";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import { PERSIST_TRAIL_MS, createPersistQueue } from "../../lib/persist-queue";
import { removeCaptainFamily } from "./child-captains";
import type { LibraryScope, PersistPayload } from "./scope";

export function bindPersist(scope: LibraryScope) {
  const {
    workspace,
    conversations,
    activeId,
    runningId,
    compactionByChat,
    setCompactionByChat,
    model,
    reloadConversations,
    modelRef,
    workspaceRef,
    activeIdRef,
    abortRef,
    turnsRef,
    pendingRef,
    deletedIdsRef,
    conversationsRef,
    setConversations,
    setAllProjectGroups,
    setUsageByChat,
    setUnseenFinished,
    setPendingByChat,
    setOpenTabs,
    paintedChatsRef,
    setFlash,
    persistGen,
    persistTrail,
  } = scope;

  async function archiveChats(targets: { path: string; id: string }[], archived = true) {
    const seen = new Set<string>();
    const rows = targets.filter((row) => {
      if (!row.path || !row.id) return false;
      const key = `${projectKey(row.path)}\t${row.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const failed: { path: string; id: string }[] = [];
    for (const row of rows) {
      const ok = await archiveChat(row.id, archived, row.path);
      if (!ok) failed.push(row);
    }
    if (failed.length && failed.length < rows.length) {
      setFlash({ kind: "err", text: `Archived ${rows.length - failed.length} of ${rows.length} chats.` });
    }
    return failed;
  }

  async function archiveChat(id: string, archived = true, path = workspace): Promise<boolean> {
    if (!path) return false;
    if (archived) {
      setPendingByChat((prev) => {
        const next = clearPendingForChat(prev, id);
        pendingRef.current = next;
        return next;
      });
      const turn = turnsRef.current.get(id);
      if (turn) turn.abort();
      else if (runningId === id) abortRef.current?.abort();
    }
    // Paint the settle before the save. A fetch that started earlier must not put the row back.
    markWorktreeChatSettled(id, archived);
    let previous: boolean | undefined;
    const paint = (flag: boolean) => {
      const patch = (rows: ConversationSummary[]) =>
        rows.map((row) => (row.id === id ? { ...row, archived: flag } : row));
      if (isSameProject(path, workspaceRef.current)) {
        setConversations((rows) => {
          if (previous === undefined) previous = rows.find((row) => row.id === id)?.archived;
          return patch(rows);
        });
        return;
      }
      setAllProjectGroups((prev) => {
        const group = prev.find((row) => isSameProject(row.path, path));
        if (previous === undefined) previous = group?.conversations.find((row) => row.id === id)?.archived;
        if (!group) return prev;
        return patchProjectConversations(prev, path, patch(group.conversations));
      });
    };
    paint(archived);
    try {
      await api.archiveConversation(path, id, archived);
    } catch (e) {
      paint(previous === true);
      markWorktreeChatSettled(id, previous === true);
      setFlash({ kind: "err", text: String(e) });
      return false;
    }
    if (!archived) return true;
    setOpenTabs((prev) => {
      const closed = closeTabChat(prev, id);
      return closed.removed ? closed.items : prev;
    });
    if (loadConversation(path) === id) saveConversation(path, "");
    if (isSameProject(path, workspace) && activeId === id) {
      await reloadConversations(workspace);
    }
    return true;
  }

  /** `team` marks this chat as a captain and names its members. */
  async function removeChat(id: string, path = workspace, team?: readonly string[], removed = false): Promise<boolean> {
    if (!path) return false;
    if (!removed && captainRecord(id)) {
      const family = await removeCaptainFamily(scope, id, path, Array.isArray(team) ? team : [], removeOne);
      if (family !== null) return family;
    }
    return removeOne(id, path, team, removed);
  }

  async function removeOne(id: string, path: string, team?: readonly string[], removed = false): Promise<boolean> {
    deletedIdsRef.current.add(id);
    forgetSidebarChat(id);
    const checkout = chatCheckout(id);
    forgetChatCheckout(id);
    setUnseenFinished((prev) => clearUnseenFinished(prev, id));
    setPendingByChat((prev) => {
      const next = clearPendingForChat(prev, id);
      pendingRef.current = next;
      return next;
    });
    const turn = turnsRef.current.get(id);
    if (turn) turn.abort();
    else if (runningId === id) abortRef.current?.abort();
    setUsageByChat((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    let onServer = removed;
    try {
      if (!onServer) {
        const record = captainRecord(id);
        const listed = Array.isArray(team) || conversationsRef.current.find((row) => row.id === id)?.kind === "captain";
        if (record ? record.remote : listed) onServer = await removeServerCaptain(id, path);
      }
      if (!onServer) {
        for (const member of Array.isArray(team) ? team : []) await api.deleteConversation(path, member).catch(() => undefined);
        await api.deleteConversation(path, id);
      }
    } catch (e) {
      deletedIdsRef.current.delete(id);
      if (checkout) rememberChatCheckout(id, checkout);
      setFlash({ kind: "err", text: String(e) });
      return false;
    }
    if (loadConversation(path) === id) saveConversation(path, "");
    // Only a real delete drops captain data. Moving projects calls the API directly.
    if (!onServer && captainRecord(id)) void deleteCaptainRecord(id, path).catch(() => undefined);
    for (const member of Array.isArray(team) ? team : []) await removeOne(member, path, undefined, true);
    if (isSameProject(path, workspace)) {
      if (activeId === id || activeIdRef.current === id) {
        // The reload skips a chat that is still the one on screen. Leaving this
        // id there keeps the deleted transcript up, with no row under it.
        if (activeIdRef.current === id) activeIdRef.current = "";
        paintedChatsRef.current.delete(id);
        await reloadConversations(workspace);
      } else {
        setConversations((rows) => rows.filter((r) => r.id !== id));
      }
    } else {
      setAllProjectGroups((prev) => {
        const group = prev.find((row) => isSameProject(row.path, path));
        if (!group) return prev;
        return patchProjectConversations(
          prev,
          path,
          group.conversations.filter((row) => row.id !== id),
        );
      });
    }
    return true;
  }

  /** Sidebar title and preview keep `#name`. The saved transcript still has the path. */
  function projectMentionTitles(messages: ChatMessage[]): ChatMessage[] {
    const projects = mentionProjectsNow();
    if (!projects.length) return messages;
    let changed = false;
    const next = messages.map((message) => {
      if (message.role !== "user") return message;
      const content = String(message.content ?? "");
      const shown = displayProjectMentions(content, projects);
      if (shown === content) return message;
      changed = true;
      return { ...message, content: shown };
    });
    return changed ? next : messages;
  }

  async function writePersisted(id: string, payload: PersistPayload) {
    if (persistGen.current.get(id) !== payload.generation) return;
    if (!canPersistTurn(id, deletedIdsRef.current)) return;
    const { next, ws, usage, compaction } = payload;
    const titled = projectMentionTitles(next);
    // A captain's name lives on its profile. A later reply must not replace it.
    const named = loadCaptainProfiles().find((row) => row.id === id)?.name.trim() ?? "";
    const title = named || conversationTitleFrom(titled);
    const existing =
      conversationsRef.current.find((c) => c.id === id) ?? conversations.find((c) => c.id === id);
    // Opening a chat backfills a reply clock or a compaction notice. That is not a new reply.
    const now = sidebarUpdatedAt(payload.touch, existing?.updated_at, nowIso());
    const createdAt = existing?.created_at || now || nowIso();
    // Old terminal chats are normal chats now. Saving one drops that kind.
    const listedKind = existing?.kind === "terminal" ? "chat" : existing?.kind || "chat";
    const owner = captainRecord(id);
    const kind = listedKind === "chat" && (owner?.remote || owner?.child || owner?.phone?.made) ? "captain" : listedKind;
    // Until an assistant reply exists, the chip is the model only while it is
    // aimed at this chat. Selecting another conversation must not store that model.
    const chipModel = (modelRef.current || model || loadModel()).trim();
    const modelId = modelIdForPersist(next, existing?.model, chipModel, composerChipOwnsChat(id));
    const usedModels = (existing?.models_used ?? []).map((model) => model.trim()).filter(Boolean);
    const sent = usedModels[usedModels.length - 1] ?? "";
    const series = rememberUsedModels(replyModelsUsed(titled), sent);
    const saved = await api.saveConversation(ws, {
      id,
      title,
      created_at: createdAt,
      updated_at: now,
      kind,
      journey_id: existing?.journey_id ?? null,
      sort_order: existing?.sort_order ?? 0,
      effort: existing?.effort ?? null,
      model: modelId,
      context_window: existing?.context_window ?? null,
      permission: existing?.permission ?? null,
      archived: existing?.archived ?? false,
      ...(series.length ? { models_used: series } : {}),
      messages: persistableMessages(next),
      context_usage: usageToPersist(usage, liveUsage.get()[id]),
      compaction: persistableCompaction(compaction ?? compactionByChat[id]),
    });
    const sortOrder = typeof saved.sort_order === "number" ? saved.sort_order : (existing?.sort_order ?? 0);
    const journeyId = saved.journey_id ?? existing?.journey_id ?? null;
    const archivedFlag = saved.archived ?? existing?.archived ?? false;
    if (persistGen.current.get(id) !== payload.generation) return;
    const summary = {
      title,
      created_at: createdAt,
      // No clock means the list already has one. An empty stamp would wipe it.
      ...(now ? { updated_at: now } : {}),
      kind,
      effort: existing?.effort ?? null,
      model: modelId,
      context_window: existing?.context_window ?? null,
      permission: existing?.permission ?? null,
      preview: lastChatLine(titled),
      ...(series.length ? { models_used: series } : {}),
    };
    if (isSameProject(ws, workspaceRef.current)) {
      setConversations((rows) => {
        const prev = rows.find((row) => row.id === id);
        const nextRow = {
          id,
          ...summary,
          created_at: prev?.created_at ?? summary.created_at,
          updated_at: now || prev?.updated_at || "",
          journey_id: prev?.journey_id ?? journeyId,
          sort_order: sortOrder,
          archived: prev?.archived ?? archivedFlag,
        };
        const idx = rows.findIndex((r) => r.id === id);
        if (idx < 0) return [nextRow, ...rows];
        // A turn save rewrites the same title on every step. Keep the row so the sidebar does not rebuild.
        return patchSidebarConversations(rows, rows.map((r, i) => (i === idx ? { ...r, ...nextRow } : r)));
      });
      return;
    }
    setAllProjectGroups((groups) =>
      renameConversationInGroups(
        groups,
        id,
        {
          ...summary,
          journey_id: journeyId,
          sort_order: sortOrder,
          archived: archivedFlag,
        },
        ws,
      ).groups,
    );
  }

  if (!persistTrail.current) {
    persistTrail.current = createPersistQueue<PersistPayload>({
      delay: PERSIST_TRAIL_MS,
      write: writePersisted,
    });
  }

  async function persist(
    next: ChatMessage[],
    id: string,
    ws = workspace,
    usage?: ChatUsage,
    compaction?: { summary: string; through: number } | null,
    options?: { flush?: boolean; touch?: boolean },
  ) {
    if (compaction?.summary && compaction.through > 0) {
      setCompactionByChat((prev) =>
        prev[id]?.summary === compaction.summary && prev[id]?.through === compaction.through
          ? prev
          : { ...prev, [id]: compaction },
      );
    }
    if (!canPersistTurn(id, deletedIdsRef.current)) return;
    if (!ws || !id) return;
    const generation = (persistGen.current.get(id) ?? 0) + 1;
    persistGen.current.set(id, generation);
    const trail = persistTrail.current!;
    const payload: PersistPayload = {
      next,
      ws,
      usage,
      compaction,
      generation,
      ...(options?.touch === false ? { touch: false } : {}),
    };
    // Tool steps only schedule. The turn's last save flushes so the await sees this payload.
    if (options?.flush) {
      const queued = trail.enqueue(id, payload).catch(() => undefined);
      await trail.flush(id);
      await queued;
      return;
    }
    await trail.enqueue(id, payload);
  }
  scope.persist = persist;
  return {
    archiveChat,
    archiveChats,
    removeChat,
    persist,
  };
}
