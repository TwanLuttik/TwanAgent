import { nowIso } from "../../lib/core";
import { isSameProject, prependChatInGroups, prependProjectChat, renameConversationInGroups, patchProjectConversations } from "../../lib/all-projects";
import { rememberTabTitle } from "../../lib/worktree";
import { captainHome, isGlobalCaptainHome, type CaptainProfile } from "../../lib/captain-profile";
import { isCaptainProject } from "../../lib/create-captain";
import { captainWorking, type CaptainSetup } from "../../lib/captain-settings";
import { captainError, captainOverview, captainRecord, relocateCaptain, saveCaptain, saveCaptainRoutine } from "../../lib/captain-store";
import { newConversationId } from "../../lib/turn-prompt";
import { chatHasRunningTurn } from "../../lib/turn";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import type { LibraryScope } from "./scope";

export function bindCaptains(scope: LibraryScope) {
  const {
    allProjectGroups,
    runningTurns,
    workspaceRef,
    activeIdRef,
    conversationsRef,
    setConversations,
    setAllProjectGroups,
    rememberTabHome,
    setFlash,
    openTabsRef,
  } = scope;

  async function createCaptain(input: Pick<CaptainProfile, "name" | "project" | "avatar" | "color" | "seed"> & CaptainSetup) {
    const title = input.name.trim();
    if (!title) return false;
    const project = input.project.trim();
    if (!isCaptainProject(project)) {
      setFlash({ kind: "err", text: "Choose a project for this captain." });
      return false;
    }
    const home = project;
    const id = newConversationId();
    const now = nowIso();
    const created: ConversationSummary = {
      id,
      title,
      created_at: now,
      updated_at: now,
      kind: "captain",
    };
    let saved = created;
    try {
      saved = await api.saveConversation(home, { ...created, messages: [] });
    } catch (e) {
      setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      return false;
    }
    const row: ConversationSummary = { ...created, ...saved, title, kind: "captain" };
    try {
      await saveCaptain(
        { id, name: title, project, avatar: input.avatar, color: input.color, seed: input.seed },
        { settings: input.settings },
      );
      if (input.routine) await saveCaptainRoutine(id, { ...input.routine, enabled: true }, home);
    } catch (e) {
      // The conversation exists. Creating again would make a second captain.
      setFlash({ kind: "err", text: `Captain settings were not saved: ${captainError(e)}` });
    }
    setAllProjectGroups((prev) => prependChatInGroups(prev, home, row));
    const switching = !isSameProject(home, workspaceRef.current);
    const entering = allProjectGroups.find((group) => isSameProject(group.path, home));
    const next = prependProjectChat(
      switching ? (entering?.conversations ?? []) : conversationsRef.current,
      row,
    );
    // openChat switches the workspace before its first await, and that switch
    // puts the project's old list back. Restore this captain after that.
    const opening = scope.openChat(id, openTabsRef.current, home);
    conversationsRef.current = next;
    setConversations(next);
    await opening;
    return true;
  }

  /** Name, avatar, and project for a captain that already exists. */
  async function updateCaptain(input: CaptainProfile & CaptainSetup & { from: string }) {
    const title = input.name.trim();
    const id = input.id.trim();
    if (!title || !id) return false;
    const project = input.project.trim();
    if (!isCaptainProject(project)) {
      setFlash({ kind: "err", text: "Choose a project for this captain." });
      return false;
    }
    const from = input.from.trim();
    const fromHome = captainHome(from);
    const nextHome = project;
    const moved = !isSameProject(fromHome, nextHome);
    if (moved && (chatHasRunningTurn(runningTurns, id) || captainWorking(captainOverview(), id))) {
      setFlash({ kind: "err", text: "Wait for this captain to finish before changing its project." });
      return false;
    }
    const profile: CaptainProfile = {
      id,
      name: title,
      project,
      avatar: input.avatar,
      color: input.color,
      seed: input.seed,
    };
    let savedTitle = title;
    let savedUpdated = "";
    let savedCreated = "";
    if (moved) {
      try {
        const carried = await relocateCaptain(profile, fromHome);
        if (carried.handled) {
          savedTitle = carried.conversation?.title || title;
          savedUpdated = carried.conversation?.updated_at || "";
          savedCreated = carried.conversation?.created_at || "";
          if (carried.warning) setFlash({ kind: "err", text: carried.warning });
        } else {
          const existing = await api.getConversation(fromHome, id);
          const saved = await api.saveConversation(nextHome, { ...existing, title, kind: "captain" });
          try {
            await api.deleteConversation(fromHome, id);
          } catch (error) {
            await api.deleteConversation(nextHome, id).catch(() => undefined);
            throw error;
          }
          savedTitle = saved.title || title;
          savedUpdated = saved.updated_at || existing.updated_at;
          savedCreated = saved.created_at || existing.created_at;
        }
      } catch (e) {
        setFlash({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return false;
      }
    } else if (!captainRecord(id)?.remote) {
      // A server renames its own copy when the profile is saved.
      try {
        const existing = await api.getConversation(fromHome, id);
        const saved = await api.saveConversation(fromHome, { ...existing, title, kind: "captain" });
        savedTitle = saved.title || title;
        savedUpdated = saved.updated_at || existing.updated_at;
        savedCreated = saved.created_at || existing.created_at;
      } catch {
        // The icon still updates. The transcript can keep its old title until the next save.
      }
    }
    try {
      await saveCaptain(profile, { from, settings: input.settings });
    } catch (e) {
      setFlash({ kind: "err", text: captainError(e) });
      // After a move the conversation is already elsewhere, so the lists still have to follow.
      if (!moved) return false;
    }
    rememberTabTitle(id, savedTitle);
    const summary: ConversationSummary = {
      id,
      title: savedTitle,
      created_at: savedCreated,
      updated_at: savedUpdated,
      kind: "captain",
    };
    setAllProjectGroups((prev) => {
      let groups = prev;
      if (!isGlobalCaptainHome(fromHome)) {
        const group = groups.find((row) => isSameProject(row.path, fromHome));
        if (group) {
          const kept = group.conversations
            .map((row) => (row.id === id ? { ...row, title: savedTitle, kind: "captain" } : row))
            .filter((row) => !moved || row.id !== id);
          groups = patchProjectConversations(groups, fromHome, kept);
        }
      }
      if (!moved) return renameConversationInGroups(groups, id, { title: savedTitle, kind: "captain" }).groups;
      return prependChatInGroups(groups, nextHome, summary);
    });
    setConversations((rows) => {
      const inFrom = isSameProject(fromHome, workspaceRef.current);
      const inNext = isSameProject(nextHome, workspaceRef.current);
      let next = rows;
      if (inFrom && moved) next = next.filter((row) => row.id !== id);
      else if (rows.some((row) => row.id === id)) {
        next = next.map((row) => (row.id === id ? { ...row, title: savedTitle, kind: "captain" } : row));
      }
      if (inNext && moved) next = prependProjectChat(next, summary);
      if (next === rows) return rows;
      conversationsRef.current = next;
      return next;
    });
    if (!moved) return true;
    rememberTabHome(id, nextHome, true);
    if (activeIdRef.current !== id) return true;
    // Opening switches the workspace and puts that project's old list back.
    // Put this captain on the list after that switch starts.
    const opening = scope.openChat(id, openTabsRef.current, nextHome);
    setConversations((rows) => {
      const next = prependProjectChat(
        rows.filter((row) => row.id !== id),
        summary,
      );
      conversationsRef.current = next;
      return next;
    });
    await opening;
    return true;
  }

  return {
    createCaptain,
    updateCaptain,
  };
}
