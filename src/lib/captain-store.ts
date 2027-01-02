import {
  captainHome,
  dropLegacyCaptainProfiles as clearLegacyCaptainProfiles,
  profileFromStored as profileFromRecord,
  mirrorCaptainProfiles as setBackendCaptainProfiles,
  legacyCaptainProfiles as takeLegacyCaptainProfiles,
  type CaptainProfile,
} from "./captain-profile.ts";
import {
  EMPTY_OVERVIEW,
  movedCaptains,
  localOffset as clockOffset,
  readCaptain,
  readSettings,
  type CaptainActivity,
  type CaptainApproval,
  type CaptainDetail,
  type CaptainMemberLive,
  type CaptainOverview,
  type CaptainRecord,
  type CaptainRoutine,
  type CaptainSettingsPatch,
} from "./captain-settings.ts";
import type { CaptainModelChoice } from "./captain-model.ts";
import { reopenedPhase } from "./captain-children.ts";
import { phoneEdited, type Look, type PhoneStart } from "./captain-phone.ts";
import { shareOverview } from "./captain-share.ts";
import { captainControl, onCaptainsChanged } from "./tauri";

let overview: CaptainOverview = EMPTY_OVERVIEW;
let overviewRaw = "";
let cursors: Record<string, number> = {};
const listeners = new Set<() => void>();
const activityListeners = new Set<(rows: CaptainActivity[], before: CaptainOverview) => void>();
const touchListeners = new Set<(id: string) => void>();
const macroListeners = new Set<() => void>();
let macroStamp: string | null = null;

/** Local writes land in order, and a list read across one is thrown away. */
let writes: Promise<unknown> = Promise.resolve();
let pendingWrites = 0;
let writeEpoch = 0;
let started = false;
let imported = false;

export function captainOverview(): CaptainOverview {
  return overview;
}

export function subscribeCaptains(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function onCaptainActivity(listener: (rows: CaptainActivity[], before: CaptainOverview) => void): () => void {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

/** Fires with a captain id when something about it may have changed. */
export function onCaptainTouched(listener: (id: string) => void): () => void {
  touchListeners.add(listener);
  return () => touchListeners.delete(listener);
}

/** Fires when macros or their runs changed on this machine or a server. */
export function onMacroStamp(listener: () => void): () => void {
  macroListeners.add(listener);
  return () => macroListeners.delete(listener);
}

export function captainRecord(id: string): CaptainRecord | undefined {
  return overview.captains.find((row) => row.id === id);
}

function homeOf(id: string, fallback = ""): string {
  return captainRecord(id)?.home || fallback;
}

function call<T = { ok: boolean }>(home: string, request: Record<string, unknown> & { op: string }): Promise<T> {
  return captainControl<T>(home, request);
}

function publish(next: CaptainOverview): void {
  const raw = JSON.stringify(next);
  if (raw === overviewRaw) return;
  overviewRaw = raw;
  overview = shareOverview(overview, next);
  setBackendCaptainProfiles(next.captains.map(profileFromRecord).filter((row): row is CaptainProfile => Boolean(row)));
  for (const listener of listeners) listener();
}

function write<T>(task: () => Promise<T>): Promise<T> {
  pendingWrites++;
  writeEpoch++;
  const run = writes.then(task);
  writes = run
    .catch(() => undefined)
    .then(() => {
      pendingWrites--;
      writeEpoch++;
      void refreshCaptains();
    });
  return run;
}

let reading: Promise<void> | null = null;
let readAgain = false;

export function refreshCaptains(): Promise<void> {
  if (!started) return Promise.resolve();
  if (reading) {
    readAgain = true;
    return reading;
  }
  reading = (async () => {
    try {
      do {
        readAgain = false;
        await readOnce();
      } while (readAgain);
    } catch {
      // The next poll tries again.
    } finally {
      reading = null;
    }
  })();
  return reading;
}

/** A read that starts now and lands after any writes in flight. */
export async function refreshCaptainsNow(): Promise<void> {
  await writes;
  await refreshCaptains();
  // A write that began during that read threw it away.
  if (pendingWrites > 0) {
    await writes;
    await refreshCaptains();
  }
}

async function importLegacy(): Promise<void> {
  if (imported) return;
  const rows = takeLegacyCaptainProfiles();
  if (rows.length) {
    await call("", {
      op: "import",
      captains: rows.map((row) => ({ ...row, home: captainHome(row.project) })),
    });
  }
  clearLegacyCaptainProfiles();
  imported = true;
}

async function readOnce(): Promise<void> {
  await importLegacy();
  const epoch = writeEpoch;
  const reply = await call<{
    captains: CaptainRecord[];
    approvals: CaptainApproval[];
    members: CaptainMemberLive[];
    activity: CaptainActivity[];
    cursors: Record<string, number>;
    features?: string[];
    macros?: string;
  }>("", { op: "list", cursors });
  const before = overview;
  cursors = reply.cursors ?? cursors;
  // Remote rows have no event of their own, so compare what the last poll saw.
  if (pendingWrites === 0 && epoch === writeEpoch) {
    publish({
      loaded: true,
      captains: (reply.captains ?? []).map((row) => ({
        ...readCaptain(row),
        features: row.remote ? (row.features ?? []) : (reply.features ?? []),
      })),
      approvals: reply.approvals ?? [],
      members: reply.members ?? [],
    });
  }
  if (typeof reply.macros === "string") {
    const moved = macroStamp !== null && macroStamp !== reply.macros;
    macroStamp = reply.macros;
    if (moved) for (const listener of macroListeners) listener();
  }
  // A server has no event channel to this window.
  if (before.loaded && overview !== before) {
    const moved = new Set(movedCaptains(before, overview).filter((row) => row.remote).map((row) => row.id));
    for (const id of phoneEdited(before.captains, overview.captains)) moved.add(id);
    for (const id of moved) for (const listener of touchListeners) listener(id);
  }
  const fresh = reply.activity ?? [];
  if (before.loaded && (fresh.length || overview !== before)) {
    for (const listener of activityListeners) listener(fresh, before);
  }
}

let poll: ReturnType<typeof setTimeout> | undefined;
let nudge: ReturnType<typeof setTimeout> | undefined;

function schedule(): void {
  clearTimeout(poll);
  const working = overview.members.length > 0 || overview.captains.some((row) => row.remote && (row.busy || row.child?.phase === "active"));
  poll = setTimeout(() => void refreshCaptains().finally(schedule), working ? 4000 : 15000);
}

/** Load captains from the app database. Safe to call more than once. */
export function startCaptains(): void {
  if (started) return;
  started = true;
  void refreshCaptains().finally(schedule);
  onCaptainsChanged((id) => {
    for (const listener of touchListeners) listener(id);
    clearTimeout(nudge);
    nudge = setTimeout(() => void refreshCaptains().finally(schedule), 120);
  }).catch(() => undefined);
  window.addEventListener("focus", () => void refreshCaptains());
}

export function saveCaptain(
  profile: CaptainProfile,
  /** `only` sends just these parts of the look, so the rest stays as stored. */
  options: { from?: string; settings?: CaptainSettingsPatch; only?: Partial<Look> } = {},
): Promise<void> {
  const home = captainHome(profile.project);
  if (overview.loaded) {
    const old = captainRecord(profile.id);
    const row: CaptainRecord = {
      remote: false,
      created_at: Date.now(),
      busy: false,
      needs_you: false,
      activity: 0,
      seen: 0,
      ...old,
      id: profile.id,
      name: profile.name,
      avatar: profile.avatar,
      color: profile.color,
      seed: profile.seed,
      home,
      settings: readSettings({ ...old?.settings, ...options.settings }),
    };
    publish({
      ...overview,
      captains: old ? overview.captains.map((item) => (item.id === row.id ? row : item)) : [row, ...overview.captains],
    });
  }
  const request: Record<string, unknown> & { op: string } = {
    op: "save",
    id: profile.id,
    name: profile.name,
    avatar: profile.avatar,
    color: profile.color,
    seed: Math.trunc(profile.seed) || 0,
  };
  if (options.only) {
    for (const key of ["name", "avatar", "color", "seed"] as const) {
      if (options.only[key] === undefined) delete request[key];
    }
    request.partial = true;
  }
  if (options.from !== undefined && captainHome(options.from) !== home) request.from = captainHome(options.from);
  if (options.settings && Object.keys(options.settings).length) {
    request.settings = { ...options.settings, offset: clockOffset() };
  }
  return write(async () => {
    await importLegacy();
    await call(home, request);
  });
}

export function deleteCaptainRecord(id: string, home: string): Promise<void> {
  const at = homeOf(id, home);
  if (overview.loaded) publish({ ...overview, captains: overview.captains.filter((row) => row.id !== id) });
  return write(async () => {
    await importLegacy();
    await call(at, { op: "delete", id });
  });
}

export type CaptainMove = {
  handled: boolean;
  conversation?: { created_at?: string; updated_at?: string; title?: string };
  warning?: string;
};

/** Moves a captain to or from a server. `handled: false` leaves a move between local projects to the caller. */
export function relocateCaptain(profile: CaptainProfile, from: string): Promise<CaptainMove> {
  const home = captainHome(profile.project);
  return write(async () => {
    await importLegacy();
    const moved = await call<CaptainMove>(home, {
      op: "relocate",
      id: profile.id,
      from: captainHome(from),
      name: profile.name,
      avatar: profile.avatar,
      color: profile.color,
      seed: Math.trunc(profile.seed) || 0,
    });
    if (moved?.handled && overview.loaded) {
      publish({ ...overview, captains: overview.captains.map((row) => (row.id === profile.id ? { ...row, home } : row)) });
    }
    return moved ?? { handled: false };
  });
}

/** Deletes a server captain and its team there. False when the captain is local and the caller deletes it. */
export function removeServerCaptain(id: string, home: string): Promise<boolean> {
  const at = homeOf(id, home);
  return write(async () => {
    await importLegacy();
    const reply = await call<{ handled?: boolean }>(at, { op: "remove", id });
    if (!reply?.handled) return false;
    // The server removes its child captains with it.
    if (overview.loaded) publish({ ...overview, captains: overview.captains.filter((row) => row.id !== id && row.child?.parent_captain_id !== id) });
    return true;
  });
}

/** What the server holds for this captain, or one of its members, now. */
export async function serverCaptainTranscript<T>(id: string, home: string, memberId = ""): Promise<T[]> {
  const reply = await call<{ messages?: T[] }>(homeOf(id, home), { op: "transcript", id, ...(memberId ? { member_id: memberId } : {}) });
  return Array.isArray(reply?.messages) ? reply.messages : [];
}

/** A few numbers per run of these members, as `captain_summary.rs` sends them. */
export function loadTeamSummary(id: string, home: string, memberIds: string[]): Promise<unknown> {
  return call<unknown>(homeOf(id, home), { op: "team_summary", id, member_ids: memberIds });
}

export async function loadCaptainDetail(id: string, home: string, name = ""): Promise<CaptainDetail> {
  await writes;
  await importLegacy();
  const known = Boolean(captainRecord(id));
  const reply = await call<CaptainDetail>(homeOf(id, home), { op: "get", id, name, offset: clockOffset() });
  if (!known) void refreshCaptains();
  return {
    captain: readCaptain(reply.captain),
    memories: reply.memories ?? [],
    routines: reply.routines ?? [],
  };
}

export function captainAvailable(home: string): Promise<{ skills: string[]; connectors: string[] }> {
  return call(home, { op: "available" });
}

async function act(id: string, request: Record<string, unknown> & { op: string }, home = ""): Promise<void> {
  await writes;
  try {
    await call(homeOf(id, home), { ...request, id });
  } finally {
    for (const listener of touchListeners) listener(id);
    void refreshCaptains().finally(() => started && schedule());
  }
}

export function markCaptainSeen(id: string): void {
  const row = captainRecord(id);
  if (!row || row.activity <= row.seen) return;
  publish({
    ...overview,
    captains: overview.captains.map((item) => (item.id === id ? { ...item, seen: item.activity } : item)),
  });
  void write(() => call(row.home, { op: "seen", id })).catch(() => undefined);
}

export const saveCaptainMemory = (id: string, text: string, memoryId = "") =>
  act(id, { op: "memory_save", memory_id: memoryId, text });
export const deleteCaptainMemory = (id: string, memoryId: string) => act(id, { op: "memory_delete", memory_id: memoryId });
export const saveCaptainRoutine = (id: string, routine: Partial<CaptainRoutine>, home = "") =>
  act(id, { op: "routine_save", routine: { ...routine, offset: clockOffset() } }, home);
export const deleteCaptainRoutine = (id: string, routineId: string) =>
  act(id, { op: "routine_delete", routine_id: routineId });
export const runCaptainRoutine = (id: string, routineId: string) => act(id, { op: "routine_run", routine_id: routineId });
export const stopCaptain = (id: string, memberId = "", home = "") =>
  act(id, { op: "stop", member_id: memberId }, home);

function setChildPhase(id: string, op: "child_close" | "child_reopen", home: string): Promise<void> {
  return write(async () => {
    try {
      await call(homeOf(id, home), { op, id });
      const row = captainRecord(id);
      if (row?.child) {
        const closing = op === "child_close";
        const phase = closing ? "closed" : row.child.phase === "closed" ? reopenedPhase(row.child) : row.child.phase;
        const next: CaptainRecord = { ...row, child: { ...row.child, phase }, ...(closing ? { busy: false } : {}) };
        publish({
          ...overview,
          captains: overview.captains.map((item) => (item.id === id ? next : item)),
          members: closing ? overview.members.filter((item) => item.captain_id !== id) : overview.members,
        });
      }
    } finally {
      for (const listener of touchListeners) listener(id);
    }
  });
}

/** Stops a child captain and its team, and hides it. */
export const closeChildCaptain = (id: string, home = "") => setChildPhase(id, "child_close", home);
export const reopenChildCaptain = (id: string, home = "") => setChildPhase(id, "child_reopen", home);

/** Runs the failed automatic turn again. `prompt` is the one on screen. */
export const retryCaptain = (id: string, prompt: string, home = "") => act(id, { op: "retry", prompt }, home);

/** Sets the model on a captain's conversation. `ifMissing` keeps one it already has. */
export function setCaptainModel(id: string, home: string, choice: CaptainModelChoice, ifMissing = false): Promise<CaptainModelChoice> {
  return write(async () => {
    const reply = await call<CaptainModelChoice>(homeOf(id, home), { op: "model_set", id, ...choice, if_missing: ifMissing });
    const row = captainRecord(id);
    if (row && !ifMissing) {
      const next = { ...row, settings: { ...row.settings, model: "" }, last_model: reply.model };
      publish({ ...overview, captains: overview.captains.map((item) => (item.id === id ? next : item)) });
    }
    return { model: reply.model, effort: reply.effort ?? "", context_window: reply.context_window ?? null };
  });
}

/** Steers a working member, or continues a finished one. */
export const messageCaptainMember = (id: string, memberId: string, text: string, home = "") =>
  act(id, { op: "member_message", member_id: memberId, text }, home);

export async function answerCaptainApproval(row: CaptainApproval, allow: boolean): Promise<void> {
  publish({ ...overview, approvals: overview.approvals.filter((item) => item.id !== row.id) });
  await write(() => call(homeOf(row.captain_id), { op: "approve", id: row.captain_id, approval_id: row.id, allow }));
}

let sharedStart = "";

/** Tells the app which model a captain created on a phone should start with. */
export function shareCaptainStart(start: PhoneStart): void {
  const raw = JSON.stringify(start);
  if (!start.models.length || raw === sharedStart) return;
  sharedStart = raw;
  call("", { op: "phone_start", start }).catch(() => {
    sharedStart = "";
  });
}

export function captainError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
