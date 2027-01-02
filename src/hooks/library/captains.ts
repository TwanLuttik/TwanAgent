import { nowIso } from "../../lib/core";
import { moveBlocked } from "../../lib/captain-children";
import { isSameProject, prependChatInGroups, prependProjectChat, renameConversationInGroups, patchProjectConversations } from "../../lib/all-projects";
import { rememberTabTitle } from "../../lib/worktree";
import { captainHome, isGlobalCaptainHome, type CaptainProfile } from "../../lib/captain-profile";
import { isCaptainProject } from "../../lib/create-captain";
import { captainWorking, type CaptainSetup } from "../../lib/captain-settings";
import { lookPatch, movedLooks, phoneStart, type Look } from "../../lib/captain-phone";
import { captainError, captainOverview, captainRecord, relocateCaptain, saveCaptain, saveCaptainRoutine, setCaptainModel, shareCaptainStart } from "../../lib/captain-store";
import { captainModelChoice, captainModelOf, captainModels, loadCaptainDefaultModel, movedRemoteModels, pickCaptainModel, type CaptainModelChoice } from "../../lib/captain-model";
import { loadContextWindow, loadEffort, loadModel } from "../../lib/prefs";
import { newConversationId } from "../../lib/turn-prompt";
import { chatHasRunningTurn } from "../../lib/turn";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import type { LibraryScope } from "./scope";

/** Captains this session already looked at for a missing model. */
const settled = new Set<string>();
/** Server captains' models as last polled. */
const polled = new Map<string, string>();
/** The latest rename from a phone this window took in, per captain. */
const looks = new Map<string, number>();

const rowModel = (choice: CaptainModelChoice) => ({
  model: choice.model,
  effort: choice.effort || null,
  context_window: choice.context_window,
});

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

  const groupOf = (home: string) => allProjectGroups.find((group) => isSameProject(group.path, home));
  const onServer = (home: string) => {
    const group = groupOf(home);
    return Boolean(group?.remote || group?.server) || (isSameProject(home, workspaceRef.current) && scope.hostedChatsRef.current);
  };

  /** Captains created on a phone start on the model `startingModel` would pick. */
  function shareStartingModel() {
    shareCaptainStart(
      phoneStart(
        [loadCaptainDefaultModel(), loadModel(), scope.modelRef.current],
        loadEffort() || scope.effort || scope.defaultEffort,
        loadContextWindow() || scope.contextWindow,
      ),
    );
  }

  /** The model a captain without one gets. */
  async function startingModel(home: string, asked = ""): Promise<CaptainModelChoice | null> {
    const providers = onServer(home) ? ((await api.workspaceRemote(home).catch(() => null))?.providers ?? null) : null;
    const offered = captainModels(scope.models, providers);
    const model = pickCaptainModel(offered, asked, loadCaptainDefaultModel(), loadModel(), scope.modelRef.current);
    if (!model) return null;
    return captainModelChoice(model, scope.models, {
      effort: loadEffort() || scope.effort || scope.defaultEffort,
      context_window: loadContextWindow() || scope.contextWindow,
    });
  }

  /** Show a stored model in the lists and, when that captain is open, in the composer. */
  function showModel(id: string, choice: CaptainModelChoice) {
    const patch = rowModel(choice);
    setAllProjectGroups((prev) => renameConversationInGroups(prev, id, patch).groups);
    const row = conversationsRef.current.find((item) => item.id === id);
    if (row) {
      conversationsRef.current = conversationsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item));
      setConversations((rows) => rows.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    }
    if (activeIdRef.current === id) {
      scope.showChatSettings({ ...patch, permission: row?.permission || scope.permission }, id);
    }
  }

  /**
   * Captains made before models were remembered get one now, and a model fixed in
   * older settings moves onto the conversation so the composer shows it.
   */
  async function settleCaptainModels() {
    shareStartingModel();
    if (!scope.models.length) return;
    // An early, partial model list must not settle captains on the wrong one.
    const wanted = loadCaptainDefaultModel() || loadModel();
    if (wanted && !scope.models.some((row) => row.id === wanted)) return;
    for (const captain of captainOverview().captains) {
      const { id, home } = captain;
      if (settled.has(id) || !isCaptainProject(home) || captain.busy) continue;
      const row = scope.rowForOpenedChat(id, home);
      if (!row) continue;
      settled.add(id);
      const fixed = captain.settings.model.trim();
      if (!fixed && captainModelOf(captain, row.model)) continue;
      try {
        const choice = fixed ? captainModelChoice(fixed, scope.models, row) : await startingModel(home);
        if (!choice) continue;
        const now = await setCaptainModel(id, home, choice, !fixed);
        if (now.model && now.model !== row.model) showModel(id, now);
      } catch {
        // The next launch tries again.
      }
    }
  }

  /** Follow a model chosen on a phone, so the next message from here keeps it. */
  function followCaptainModel(change: CaptainModelChoice & { id: string; home: string }) {
    const { id, home } = change;
    const choice = { model: change.model, effort: change.effort || "", context_window: change.context_window || null };
    if (!id || !choice.model) return;
    const row = scope.rowForOpenedChat(id, home) ?? groupOf(home)?.conversations.find((item) => item.id === id);
    if (row && row.model === choice.model && (row.effort || "") === choice.effort && (row.context_window || null) === choice.context_window) return;
    showModel(id, choice);
  }

  /** Servers send no event, so a changed model in the poll is read back. */
  function followRemoteModels() {
    for (const id of movedRemoteModels(polled, captainOverview().captains)) {
      const captain = captainRecord(id);
      if (!captain?.last_model) continue;
      const row = scope.rowForOpenedChat(id, captain.home) ?? groupOf(captain.home)?.conversations.find((item) => item.id === id);
      if (!row) continue;
      if (row.model === captain.last_model && (!captain.last_effort || row.effort === captain.last_effort)) continue;
      // `ifMissing` only reads the stored choice.
      void setCaptainModel(id, captain.home, { model: captain.last_model, effort: "", context_window: null }, true)
        .then((now) => followCaptainModel({ ...now, effort: now.effort || captain.last_effort || "", id, home: captain.home }))
        .catch(() => undefined);
    }
  }

  /** Follow a rename made on a phone. Color and seed come with the profile. */
  function followPhoneLooks() {
    shareStartingModel();
    for (const { id, home, name, phone } of movedLooks(looks, captainOverview().captains)) {
      const row = scope.rowForOpenedChat(id, home) ?? groupOf(home)?.conversations.find((item) => item.id === id);
      const title = name.trim();
      if (!row || !title || !phone) continue;
      looks.set(id, phone.look);
      rememberTabTitle(id, title);
      if (row.title === title) continue;
      setAllProjectGroups((prev) => renameConversationInGroups(prev, id, { title }).groups);
      if (conversationsRef.current.some((item) => item.id === id)) {
        conversationsRef.current = conversationsRef.current.map((item) => (item.id === id ? { ...item, title } : item));
        setConversations((rows) => rows.map((item) => (item.id === id ? { ...item, title } : item)));
      }
    }
  }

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
    settled.add(id);
    const choice = await startingModel(home, input.model);
    const created: ConversationSummary = {
      id,
      title,
      created_at: now,
      updated_at: now,
      kind: "captain",
      ...(choice ? rowModel(choice) : {}),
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
      // A server makes its own conversation when the profile arrives.
      if (choice) {
        await setCaptainModel(id, home, choice).catch((e) => {
          setFlash({ kind: "err", text: `The captain's model was not saved: ${captainError(e)}` });
        });
      }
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
    if (choice && activeIdRef.current === id) showModel(id, choice);
    return true;
  }

  /** Name, avatar, and project for a captain that already exists. */
  /** `base` is the look the form started from. Parts the user left alone keep what is stored now. */
  async function updateCaptain(input: CaptainProfile & CaptainSetup & { from: string; base?: Look }) {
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
    const pinned = moved && !isGlobalCaptainHome(fromHome) ? moveBlocked(captainOverview(), id) : "";
    if (pinned) {
      setFlash({ kind: "err", text: pinned });
      return false;
    }
    if (moved && (chatHasRunningTurn(runningTurns, id) || captainWorking(captainOverview(), id))) {
      setFlash({ kind: "err", text: "Wait for this captain to finish before changing its project." });
      return false;
    }
    const asked = { name: title, avatar: input.avatar, color: input.color, seed: input.seed };
    const stored = captainRecord(id);
    const only = input.base && stored && !moved ? lookPatch(input.base, asked) : undefined;
    const profile: CaptainProfile = {
      id,
      project,
      ...(only && stored
        ? { name: stored.name || title, avatar: input.avatar, color: stored.color || input.color, seed: stored.seed, ...(only as Partial<CaptainProfile>) }
        : asked),
    };
    let savedTitle = profile.name;
    let savedUpdated = "";
    let savedCreated = "";
    const before = scope.rowForOpenedChat(id, fromHome) ?? groupOf(fromHome)?.conversations.find((row) => row.id === id);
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
    } else if (!captainRecord(id)?.remote && !only) {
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
      await saveCaptain(profile, { from, settings: input.settings, only });
      if (only) savedTitle = captainRecord(id)?.name.trim() || savedTitle;
    } catch (e) {
      setFlash({ kind: "err", text: captainError(e) });
      // After a move the conversation is already elsewhere, so the lists still have to follow.
      if (!moved) return false;
    }
    let chosen: CaptainModelChoice | null = null;
    try {
      if (input.model) {
        const from = { effort: before?.effort || loadEffort() || scope.defaultEffort, context_window: before?.context_window };
        chosen = await setCaptainModel(id, nextHome, captainModelChoice(input.model, scope.models, from));
      } else if (moved && !captainModelOf(captainRecord(id), before?.model)) {
        const start = await startingModel(nextHome);
        if (start) chosen = await setCaptainModel(id, nextHome, start, true);
      }
    } catch (e) {
      setFlash({ kind: "err", text: `The captain's model was not saved: ${captainError(e)}` });
      if (!moved) return false;
    }
    const modelPatch = chosen?.model ? rowModel(chosen) : {};
    rememberTabTitle(id, savedTitle);
    const summary: ConversationSummary = {
      id,
      title: savedTitle,
      created_at: savedCreated,
      updated_at: savedUpdated,
      kind: "captain",
      ...(moved && before ? { model: before.model, effort: before.effort, context_window: before.context_window, permission: before.permission } : {}),
      ...modelPatch,
    };
    setAllProjectGroups((prev) => {
      let groups = prev;
      if (!isGlobalCaptainHome(fromHome)) {
        const group = groups.find((row) => isSameProject(row.path, fromHome));
        if (group) {
          const kept = group.conversations
            .map((row) => (row.id === id ? { ...row, ...modelPatch, title: savedTitle, kind: "captain" } : row))
            .filter((row) => !moved || row.id !== id);
          groups = patchProjectConversations(groups, fromHome, kept);
        }
      }
      if (!moved) return renameConversationInGroups(groups, id, { ...modelPatch, title: savedTitle, kind: "captain" }).groups;
      return prependChatInGroups(groups, nextHome, summary);
    });
    setConversations((rows) => {
      const inFrom = isSameProject(fromHome, workspaceRef.current);
      const inNext = isSameProject(nextHome, workspaceRef.current);
      let next = rows;
      if (inFrom && moved) next = next.filter((row) => row.id !== id);
      else if (rows.some((row) => row.id === id)) {
        next = next.map((row) => (row.id === id ? { ...row, ...modelPatch, title: savedTitle, kind: "captain" } : row));
      }
      if (inNext && moved) next = prependProjectChat(next, summary);
      if (next === rows) return rows;
      conversationsRef.current = next;
      return next;
    });
    if (!moved) {
      if (chosen?.model) showModel(id, chosen);
      return true;
    }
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
    if (chosen?.model) showModel(id, chosen);
    return true;
  }

  return {
    createCaptain,
    updateCaptain,
    settleCaptainModels,
    followCaptainModel,
    followRemoteModels,
    followPhoneLooks,
  };
}
