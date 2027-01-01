import {
  EMPTY_MACROS,
  isLive,
  newerRun,
  readBoard,
  sameProject,
  withRun,
  type Macro,
  type MacroBoard,
  type MacroProposal,
  type MacroReply,
  type MacroRun,
  type MacroVars,
} from "./captain-macros.ts";
import { loadCaptainDefaultModel } from "./captain-model.ts";
import { shareRows } from "./captain-share.ts";
import { captainError, captainRecord, onCaptainTouched, onMacroStamp, refreshCaptains } from "./captain-store.ts";
import { loadModel } from "./prefs.ts";
import { projectKey } from "./project-rows.ts";
import { captainControl, onMacrosChanged, openFolder } from "./tauri";

/** One captain's project, or every project here plus the given server projects. */
export type MacroScope = { captain: string; home: string } | { servers: readonly string[] };

type Source = { home: string; id: string; remote: boolean };

type Entry = {
  sources: Source[];
  board: MacroBoard;
  /** The last answer of each source, kept while a server is unreachable. */
  replies: Map<string, MacroReply>;
  users: number;
  reading: Promise<void> | null;
  again: boolean;
  /** Live updates that arrived during a read. */
  during: Map<string, MacroRun>;
  soon?: ReturnType<typeof setTimeout>;
  poll?: ReturnType<typeof setTimeout>;
};

const REMOTE_POLL_MS = 2000;
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let listening = false;

const byId = (row: { id: string }) => row.id;

export function scopeKey(scope: MacroScope | null): string {
  if (!scope) return "";
  if ("servers" in scope) return `all|${[...new Set(scope.servers.map(projectKey))].sort().join("|")}`;
  return scope.captain && scope.home ? `one|${scope.captain}|${projectKey(scope.home)}` : "";
}

function sourcesOf(scope: MacroScope): Source[] {
  if ("servers" in scope) {
    const seen = new Set<string>();
    const servers = scope.servers.filter((home) => !seen.has(projectKey(home)) && seen.add(projectKey(home)));
    return [{ home: "", id: "", remote: false }, ...servers.map((home) => ({ home, id: "", remote: true }))];
  }
  return [{ home: scope.home, id: scope.captain, remote: Boolean(captainRecord(scope.captain)?.remote) }];
}

function publish(entry: Entry, next: MacroBoard): void {
  const prev = entry.board;
  const board: MacroBoard = {
    ...next,
    macros: shareRows(prev.macros, next.macros, byId),
    proposals: shareRows(prev.proposals, next.proposals, byId),
    runs: shareRows(prev.runs, next.runs, byId),
  };
  if (board.loaded === prev.loaded && board.error === prev.error && board.macros === prev.macros && board.proposals === prev.proposals && board.runs === prev.runs) return;
  entry.board = board;
  for (const listener of listeners) listener();
}

function read(entry: Entry): Promise<void> {
  if (entry.reading) {
    entry.again = true;
    return entry.reading;
  }
  clearTimeout(entry.poll);
  entry.reading = (async () => {
    do {
      entry.again = false;
      entry.during.clear();
      const errors: string[] = [];
      await Promise.all(
        entry.sources.map(async (source) => {
          try {
            entry.replies.set(source.home, await captainControl<MacroReply>(source.home, { op: "macro_list", id: source.id }));
            // A slow server shouldn't hold up the rest.
            if (!entry.board.loaded && entry.sources.length > 1) publish(entry, readBoard([...entry.replies.values()]));
          } catch (e) {
            const text = captainError(e);
            // An older server simply has no macros to list.
            if (entry.sources.length > 1 && source.remote && text.includes("Update the server")) return;
            errors.push(text);
          }
        }),
      );
      const next = readBoard([...entry.replies.values()], [...new Set(errors)].join(" "));
      const held = new Map(entry.board.runs.map((run) => [run.id, run]));
      next.runs = next.runs.map((run) => newerRun(held.get(run.id), run));
      for (const run of entry.during.values()) next.runs = withRun(next.runs, run);
      publish(entry, next);
    } while (entry.again);
  })().finally(() => {
    entry.reading = null;
    schedule(entry);
  });
  return entry.reading;
}

/** Servers have no event channel, so a live run there is polled. */
function schedule(entry: Entry): void {
  clearTimeout(entry.poll);
  if (!entry.users) return;
  const remote = entry.sources.filter((s) => s.remote || (s.id && captainRecord(s.id)?.remote));
  if (!remote.length) return;
  const live = entry.board.runs.some((run) => isLive(run) && remote.some((s) => sameProject(s.home, run.project)));
  if (live) entry.poll = setTimeout(() => void read(entry), REMOTE_POLL_MS);
}

function refreshSoon(entry: Entry, ms = 150): void {
  if (!entry.users) return;
  clearTimeout(entry.soon);
  entry.soon = setTimeout(() => void read(entry), ms);
}

function covers(entry: Entry, run: MacroRun): boolean {
  return entry.sources.some((s) => (s.id ? run.captain_id === s.id || sameProject(s.home, run.project) : s.remote ? sameProject(s.home, run.project) : true));
}

function land(run: MacroRun): void {
  for (const entry of entries.values()) {
    if (!entry.board.loaded || !covers(entry, run)) continue;
    if (entry.reading) entry.during.set(run.id, run);
    publish(entry, { ...entry.board, runs: withRun(entry.board.runs, run) });
    schedule(entry);
  }
}

function listen(): void {
  if (listening) return;
  listening = true;
  const all = () => entries.forEach((entry) => refreshSoon(entry));
  onMacrosChanged<MacroRun>((event) => (event.run ? land(event.run) : all())).catch(() => undefined);
  onMacroStamp(all);
  onCaptainTouched((id) => {
    if (!captainRecord(id)?.remote) return;
    for (const entry of entries.values()) if (entry.sources.some((s) => s.id === id || s.remote)) refreshSoon(entry, 300);
  });
}

export function subscribeMacros(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function macroBoard(key: string): MacroBoard {
  return entries.get(key)?.board ?? EMPTY_MACROS;
}

/** Keep a scope loaded while someone looks at it. */
export function watchMacros(scope: MacroScope): () => void {
  const key = scopeKey(scope);
  if (!key) return () => undefined;
  listen();
  let entry = entries.get(key);
  if (!entry) {
    entry = { sources: sourcesOf(scope), board: EMPTY_MACROS, replies: new Map(), users: 0, reading: null, again: false, during: new Map() };
    entries.set(key, entry);
  }
  const held = entry;
  held.users++;
  if (held.users === 1) void read(held);
  return () => {
    held.users--;
    if (held.users) return;
    clearTimeout(held.soon);
    clearTimeout(held.poll);
  };
}

export function refreshMacros(key: string): void {
  const entry = entries.get(key);
  if (entry) refreshSoon(entry, 50);
}

// ---------- Actions ----------

/** Where an action goes. `captain` ties a run to that captain's chat. */
export type MacroAt = { project: string; captain?: string };

async function act<T = { ok: boolean }>(at: MacroAt, request: Record<string, unknown> & { op: string }): Promise<T> {
  try {
    return await captainControl<T>(at.project, { ...request, id: at.captain ?? "" });
  } finally {
    await Promise.all([...entries.values()].filter((entry) => entry.users).map(read));
  }
}

function isServer(project: string): boolean {
  for (const entry of entries.values()) if (entry.sources.some((s) => s.remote && sameProject(s.home, project))) return true;
  return false;
}

/** For AI steps when no captain supplies a model. A server picks its own. */
function fallbackModel(project: string): string {
  if (isServer(project)) return "";
  try {
    return loadCaptainDefaultModel() || loadModel();
  } catch {
    return "";
  }
}

async function started(project: string, request: Record<string, unknown> & { op: string }, captain: string): Promise<MacroRun> {
  const go = () => act<{ run: MacroRun }>({ project, captain }, { ...request, model: fallbackModel(project) });
  const { run } = await go().catch(async (e) => {
    // A saved project that lost its grant gets it back, as opening it would.
    if (!captainError(e).includes("missing or not open") || isServer(project)) throw e;
    await openFolder(project).catch(() => {
      throw e;
    });
    return go();
  });
  for (const entry of entries.values()) {
    if (entry.board.loaded && covers(entry, run) && !entry.board.runs.some((row) => row.id === run.id)) {
      publish(entry, { ...entry.board, runs: withRun(entry.board.runs, run) });
      schedule(entry);
    }
  }
  return run;
}

export const saveMacro = async (macro: Macro, captain = "") => (await act<{ macro: Macro }>({ project: macro.project, captain }, { op: "macro_save", macro })).macro;
export const deleteMacro = async (macro: Macro) => void (await act({ project: macro.project }, { op: "macro_delete", macro_id: macro.id }));
export const acceptMacro = async (row: MacroProposal, edited?: Macro) =>
  (await act<{ macro: Macro }>({ project: row.draft.project }, { op: "macro_accept", proposal_id: row.id, ...(edited ? { macro: edited } : {}) })).macro;
export const dismissMacro = async (row: MacroProposal) => void (await act({ project: row.draft.project }, { op: "macro_dismiss", proposal_id: row.id }));
export const runMacro = (macro: Macro, params: MacroVars, captain = "") =>
  started(macro.project, { op: "macro_run", macro_id: macro.id, params }, captain);
export const stopMacro = async (run: MacroRun) => void (await act({ project: run.project }, { op: "macro_stop", run_id: run.id }));
export const retryMacro = (run: MacroRun) =>
  started(run.project, { op: "macro_retry", run_id: run.id }, run.captain_id);
export async function handMacroToBuilder(run: MacroRun, captain: string): Promise<string> {
  const reply = await act<{ member_id: string }>({ project: run.project, captain }, { op: "macro_builder", run_id: run.id });
  void refreshCaptains();
  return reply.member_id;
}
