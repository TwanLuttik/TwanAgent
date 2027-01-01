import { expectSidebarChat, isSameProject, prependChatInGroups, prependProjectChat, renameConversationInGroups } from "../../lib/all-projects";
import { captainRemovalIds } from "../../lib/captain";
import { childRow, childRowHeld, familyRemoval, freshChildren, holdChildRows, missingChildren, removeFamily } from "../../lib/captain-children";
import type { StoredCaptain } from "../../lib/captain-settings";
import { captainError, captainOverview, captainRecord, deleteCaptainRecord, refreshCaptainsNow, removeServerCaptain, stopCaptain } from "../../lib/captain-store";
import * as api from "../../lib/tauri";
import type { ConversationSummary } from "../../lib/tauri";
import type { LibraryScope } from "./scope";

/** Rows read this session, so a list that dropped one gets it back without another read. */
const rows = new Map<string, ConversationSummary>();
const reading = new Map<string, Promise<ConversationSummary>>();

function readRow(record: StoredCaptain): Promise<ConversationSummary> {
  const known = rows.get(record.id);
  if (known) return Promise.resolve(known);
  let run = reading.get(record.id);
  if (!run) {
    run = api
      .getConversation(record.home, record.id, 1)
      .then((full) => childRow(record, full), () => childRow(record))
      .then((row) => {
        rows.set(record.id, row);
        reading.delete(record.id);
        return row;
      });
    reading.set(record.id, run);
  }
  return run;
}

const has = (list: readonly ConversationSummary[] | undefined, id: string) => Boolean(list?.some((row) => row.id === id));

/** A child captain is created by the runtime, so its row has to be brought into the lists. */
export function bindChildCaptains(scope: LibraryScope) {
  const { allProjectGroups, conversationsRef, deletedIdsRef, setAllProjectGroups, setConversations, sidebarLoadedForRef, workspaceRef } = scope;

  const gone = (id: string) => childRowHeld(id) || deletedIdsRef.current.has(id) || !captainRecord(id);
  const groupOf = (home: string) => allProjectGroups.find((group) => isSameProject(group.path, home));
  const liveHere = (home: string) => isSameProject(home, workspaceRef.current) && isSameProject(home, sidebarLoadedForRef.current);

  function insert(home: string, row: ConversationSummary, live: boolean) {
    expectSidebarChat(row.id);
    setAllProjectGroups((prev) => prependChatInGroups(prev, home, row));
    if (!live) return;
    conversationsRef.current = prependProjectChat(conversationsRef.current, row);
    setConversations((list) => prependProjectChat(list, row));
  }

  /** Brings in every child the lists don't have yet. */
  function fillChildRows() {
    const view = captainOverview();
    if (!view.captains.some((row) => row.child)) return;
    const missing = missingChildren(view, (record) => {
      if (deletedIdsRef.current.has(record.id)) return true;
      if (liveHere(record.home)) return has(conversationsRef.current, record.id);
      // A list that hasn't loaded will bring the row itself.
      const group = groupOf(record.home);
      return !group?.conversations?.length || has(group.conversations, record.id);
    });
    for (const record of missing) {
      void readRow(record).then((row) => {
        if (!gone(record.id)) insert(record.home, row, liveHere(record.home));
      });
    }
  }

  /** Puts a child's row in place before its chat opens. Call after any workspace switch. */
  function ensureChildRow(id: string, path: string): ConversationSummary | undefined {
    const record = captainRecord(id);
    if (!record?.child || gone(id) || !isSameProject(record.home, path)) return undefined;
    const listed = conversationsRef.current.find((row) => row.id === id);
    if (listed) return listed;
    const row = groupOf(path)?.conversations.find((item) => item.id === id) ?? rows.get(id) ?? childRow(record);
    // Entering a project with no listed chats leaves the previous project's list behind.
    if (!sidebarLoadedForRef.current && !isSameProject(path, scope.workspace) && !groupOf(path)?.conversations.length) conversationsRef.current = [];
    if (!conversationsRef.current.length) {
      expectSidebarChat(row.id);
      setAllProjectGroups((prev) => prependChatInGroups(prev, path, row));
      conversationsRef.current = [row];
      setConversations([row]);
    } else insert(path, row, true);
    if (!rows.has(id)) {
      void readRow(record).then((full) => {
        if (gone(id)) return;
        setAllProjectGroups((prev) => renameConversationInGroups(prev, id, full, path).groups);
        setConversations((list) => (has(list, id) ? list.map((item) => (item.id === id ? { ...item, ...full } : item)) : list));
      });
    }
    return row;
  }

  scope.ensureChildRow = ensureChildRow;
  return { fillChildRows };
}

type RemoveOne = (id: string, path: string, team?: readonly string[], removed?: boolean) => Promise<boolean>;

/**
 * Deletes a captain together with its child captains and their teams.
 * Null when it has no children and the ordinary path applies.
 */
export async function removeCaptainFamily(scope: LibraryScope, id: string, path: string, team: readonly string[], removeOne: RemoveOne): Promise<boolean | null> {
  const record = captainRecord(id);
  if (!record || record.child) return null;
  const home = record.home || path;
  const stop = async (captain: string) => {
    await api.localTurnStop(captain).catch(() => undefined);
    if (captainRecord(captain)) await stopCaptain(captain, "", home).catch(() => undefined);
  };
  const kids = await freshChildren(id, { view: captainOverview, refresh: refreshCaptainsNow, stop: () => stop(id) });
  if (!kids.length) return null;
  const homes = new Map(kids.map((kid) => [kid.id, kid.home || home]));
  const at = (captain: string) => homes.get(captain) ?? home;
  const listed = record.remote ? [] : await api.listConversations(home).catch(() => [] as ConversationSummary[]);
  const known = [
    ...listed,
    ...scope.conversationsRef.current,
    ...scope.allProjectGroups.flatMap((group) => group.conversations ?? []),
    ...captainOverview().members.map((member) => ({ id: member.id, parent_id: member.captain_id })),
  ];
  const steps = familyRemoval(id, [...homes.keys()], (captain) => [...new Set([...captainRemovalIds(known, captain), ...(captain === id ? team : [])])]);
  const captains = new Set(steps.map((step) => step.id));
  for (const step of steps) for (const member of step.team) homes.set(member, at(step.id));
  const all = steps.flatMap((step) => [...step.team, step.id]);
  const release = holdChildRows([...captains]);
  const done = new Set<string>();
  for (const one of all) scope.deletedIdsRef.current.add(one);
  try {
    return await removeFamily(
      steps,
      {
        stop,
        removeRemote: (captain) => removeServerCaptain(captain, at(captain)),
        removeChat: async (one) => {
          const ok = await removeOne(one, at(one));
          if (ok) done.add(one);
          return ok;
        },
        forgetChat: async (one) => {
          done.add(one);
          await removeOne(one, at(one), undefined, true);
        },
        removeRecord: (captain) => deleteCaptainRecord(captain, at(captain)).catch(() => undefined),
      },
      { remote: record.remote },
    );
  } catch (error) {
    scope.setFlash({ kind: "err", text: captainError(error) });
    return false;
  } finally {
    for (const one of all) if (!done.has(one)) scope.deletedIdsRef.current.delete(one);
    for (const one of done) rows.delete(one);
    release();
  }
}
