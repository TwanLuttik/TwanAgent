// Captain settings held in memory while the app runs. Changes show at once and
// go to the host one at a time per captain; a refused one drops away.
import { applyPatch, isEmptyPatch, mergePatch, routineOffset, settingsPatch } from "../lib/settings.ts";
import { readTrigger, writeTrigger } from "../lib/triggers.ts";
import { b64 } from "../protocol/bytes.ts";
import { RpcError } from "../protocol/connection.ts";
import * as norm from "../protocol/normalize.ts";
import * as read from "../protocol/settings.ts";
import type { Captain, CaptainConfig, CaptainSetup, CaptainTools, CreatedCaptain, Memory, Method, Methods, ModelChange, ModelGroup, ModelSettings, NewCaptain, Routine, RoutineSave, SettingsPatch } from "../protocol/types.ts";
import { utcOffset } from "./usage.ts";

/** Whether a host serves settings. A relayed host stays `unknown` until asked. */
export type SettingsSupport = "unknown" | "supported" | "unsupported";

export const TOO_OLD = "Update TwanAgent on this host to manage captains from your phone.";

export type ConfigView = {
  /** What the host confirmed, with changes under way on top. */
  config: CaptainConfig | null;
  loading: boolean;
  error: string;
  /** The host is too old for this. */
  old: boolean;
  saving: boolean;
  tools: CaptainTools | null;
  toolsError: string;
  /** The captain's own model, read without opening its chat. */
  model: ModelSettings | null;
  groups: ModelGroup[] | undefined;
  /** Why the model couldn't be read. */
  modelError: string;
  /** The host doesn't let phones change models. */
  noModel: boolean;
};

type Call = <M extends Method>(hostId: string, method: M, params: Methods[M][0]) => Promise<unknown>;
export type SettingsHost = {
  call: Call;
  /** The host a captain lives on now. */
  hostOf: (captainId: string, fallback: string) => string;
  support: (hostId: string) => SettingsSupport;
  learn: (hostId: string, s: SettingsSupport) => void;
  /** Shows a captain's new name or look everywhere. */
  adopt: (hostId: string, c: Captain, created: boolean) => void;
  /** Models last listed by a host. */
  catalog?: (hostId: string) => ModelGroup[] | undefined;
  /** Shares what was learned about models with the rest of the client. */
  modeled?: (hostId: string, id: string, now: ModelSettings | null, groups?: ModelGroup[]) => void;
  random: (n: number) => Uint8Array;
  offset?: () => number;
};

type Op = {
  show?: (c: CaptainConfig) => CaptainConfig;
  send: (hostId: string, op: Op) => Promise<(c: CaptainConfig) => CaptainConfig>;
  /** Set on changes that may join a later one while waiting. */
  patch?: SettingsPatch;
  done: Promise<void>;
};

type Entry = {
  id: string;
  hostId: string;
  base: CaptainConfig | null;
  ops: Op[];
  tail: Promise<void>;
  /** Bumped by every write, so an older read can't undo it. */
  turn: number;
  flight: Promise<void> | null;
  toolsFlight: Promise<void> | null;
  modelFlight: Promise<void> | null;
  modelAt: number;
  /** Bumped by every model change, so an older read can't undo it. */
  modelTurn: number;
  /** Additions whose outcome is unknown. */
  doubts: { memory?: Doubt<string>; routine?: Doubt<RoutineSave> };
  view: ConfigView;
};

type Doubt<T> = { before: Set<string>; sent: T };
type ListMethod = "captain.memory_save" | "captain.memory_delete" | "captain.routine_save" | "captain.routine_delete" | "captain.routine_run";

const KEPT = 8;
const MODEL_FRESH = 30000;
export const BLANK_CONFIG: ConfigView = { config: null, loading: false, error: "", old: false, saving: false, tools: null, toolsError: "", model: null, groups: undefined, modelError: "", noModel: false };
const BLANK = BLANK_CONFIG;
const unreadable = () => new RpcError("internal", "The host sent settings this app can't read.");
const refused = (e: unknown) => e instanceof RpcError && !e.transport && e.code === "forbidden";

/** A failure that may have reached the host anyway. */
export const unsure = (e: unknown) => !(e instanceof RpcError) || e.transport || e.code === "internal" || e.code === "unavailable";

const sameText = (a = "", b = "") => a.trim().toLowerCase() === b.trim().toLowerCase();
const canonical = (t = "") => {
  const f = readTrigger(t);
  return f ? writeTrigger(f) : t.trim();
};
const derived = (prompt = "") => [...(prompt.trim().split("\n")[0] ?? "")].slice(0, 48).join("").trim();

/** The entry an unanswered addition left behind, if it landed. */
function landed<T extends { id: string }>(list: T[], before: Set<string>, same: (x: T) => boolean, hidden: (x: T) => boolean): T | undefined {
  const fresh = list.filter((x) => !before.has(x.id));
  // The host may have scrubbed what it stored.
  return fresh.find(same) ?? (fresh.length === 1 && hidden(fresh[0]) ? fresh[0] : undefined);
}
// Hosts keep one copy of the same memory.
const landedMemory = (list: Memory[], d: Doubt<string>) => list.find((m) => sameText(m.text, d.sent)) ?? landed(list, d.before, () => false, (m) => !!m.locked);
const landedRoutine = (list: Routine[], d: Doubt<RoutineSave>) =>
  landed(list, d.before, (r) => canonical(r.trigger) === canonical(d.sent.trigger) && (sameText(r.prompt, d.sent.prompt) || (!!d.sent.title?.trim() && sameText(r.title, d.sent.title))), (r) => !!r.locked?.length);

/** What turns the routine an earlier attempt made into the one asked for now. */
function amend(r: Routine, was: RoutineSave, want: RoutineSave): RoutineSave | null {
  const out: RoutineSave = { routine_id: r.id };
  const title = (want.title ?? "").trim();
  const prompt = (want.prompt ?? "").trim();
  if (title !== (was.title ?? "").trim() && !r.locked?.includes("title")) out.title = title || derived(prompt);
  if (prompt !== (was.prompt ?? "").trim() && !r.locked?.includes("prompt")) out.prompt = prompt;
  if (want.trigger && canonical(want.trigger) !== canonical(was.trigger)) out.trigger = want.trigger;
  if (want.quiet !== undefined && want.quiet !== (was.quiet ?? false)) out.quiet = want.quiet;
  if (want.enabled !== undefined && want.enabled !== (was.enabled ?? true)) out.enabled = want.enabled;
  return Object.keys(out).length > 1 ? out : null;
}

export function settingsError(e: unknown): string {
  if (e instanceof RpcError) {
    if (e.code === "rate_limited") return "Too many changes at once. Try again in a moment.";
    if (e.transport) return "Couldn't reach the host. Check the connection and try again.";
    if (e.code === "forbidden") return e.message || "Edit this on the desktop.";
  }
  return e instanceof Error && e.message ? e.message : "Something went wrong.";
}

export class SettingsStore {
  private h: SettingsHost;
  private entries = new Map<string, Entry>();
  private setups = new Map<string, CaptainSetup>();
  private setupFlights = new Map<string, Promise<CaptainSetup>>();
  private listeners = new Set<() => void>();
  private epoch = 0;

  constructor(h: SettingsHost) {
    this.h = h;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  view(id: string): ConfigView {
    return this.entries.get(id)?.view ?? BLANK;
  }

  private zone = () => (this.h.offset ? this.h.offset() : utcOffset());

  private entry(hostId: string, id: string): Entry {
    let e = this.entries.get(id);
    if (e) this.entries.delete(id);
    else e = { id, hostId, base: null, ops: [], tail: Promise.resolve(), turn: 0, flight: null, toolsFlight: null, modelFlight: null, modelAt: 0, modelTurn: 0, doubts: {}, view: { ...BLANK, groups: this.catalog(hostId) } };
    e.hostId = hostId;
    this.entries.set(id, e);
    for (const [k, old] of this.entries) {
      if (this.entries.size <= KEPT) break;
      if (old !== e && !old.ops.length && !old.flight && !old.modelFlight && !old.doubts.memory && !old.doubts.routine) this.entries.delete(k);
    }
    return e;
  }

  private set(e: Entry, patch: Partial<ConfigView> = {}) {
    if (this.entries.get(e.id) !== e) return;
    let config = e.base;
    if (config) for (const op of e.ops) if (op.show) config = op.show(config);
    e.view = { ...e.view, ...patch, config, saving: e.ops.length > 0 };
    for (const fn of this.listeners) fn();
  }

  private host(e: Entry) {
    return this.h.hostOf(e.id, e.hostId);
  }

  /** A read. `forbidden` here means the host predates settings. */
  private async ask<M extends "captain.setup" | "captain.settings" | "captain.tools">(hostId: string, method: M, params: Methods[M][0]) {
    if (this.h.support(hostId) === "unsupported") throw new RpcError("forbidden", TOO_OLD);
    try {
      const r = await this.h.call(hostId, method, params);
      this.h.learn(hostId, "supported");
      return r;
    } catch (e) {
      if (!refused(e)) throw e;
      this.h.learn(hostId, "unsupported");
      throw new RpcError("forbidden", TOO_OLD);
    }
  }

  // ---------- creating ----------

  heldSetup(hostId: string) {
    return this.setups.get(hostId);
  }

  setup(hostId: string): Promise<CaptainSetup> {
    const held = this.setupFlights.get(hostId);
    if (held) return held;
    const epoch = this.epoch;
    const p = this.ask(hostId, "captain.setup", {})
      .then((raw) => {
        const s = read.captainSetup(raw);
        if (epoch === this.epoch) this.setups.set(hostId, s);
        return s;
      })
      .finally(() => {
        if (this.setupFlights.get(hostId) === p) this.setupFlights.delete(hostId);
      });
    this.setupFlights.set(hostId, p);
    return p;
  }

  newId() {
    return b64(this.h.random(16));
  }

  async create(hostId: string, c: NewCaptain): Promise<CreatedCaptain> {
    const out = read.createdCaptain(await this.h.call(hostId, "captain.create", { ...c, utc_offset_minutes: this.zone() }));
    if (!out) throw new RpcError("internal", "The host didn't say which captain it made. Check the list.");
    this.h.adopt(hostId, out.captain, true);
    return out;
  }

  // ---------- reading ----------

  /** Fetches a captain's settings. Never rejects; failures land in the view. */
  load(hostId: string, id: string): Promise<void> {
    const e = this.entry(hostId, id);
    if (e.flight) return e.flight;
    const turn = e.turn;
    const waited = e.ops.length > 0;
    this.set(e, { loading: true, error: "" });
    e.flight = (async () => {
      try {
        await (waited ? e.tail : null);
        const at = waited ? e.turn : turn;
        const raw = await this.ask(this.host(e), "captain.settings", { captain_id: id });
        const c = read.captainConfig(raw, id);
        if (!c) throw unreadable();
        if (at === e.turn || !e.base) e.base = c;
        e.flight = null;
        if (e.base === c) this.h.adopt(this.host(e), c.captain, false);
        this.set(e, { loading: false, error: "", old: false });
      } catch (err) {
        e.flight = null;
        const old = refused(err);
        if (old || (err instanceof RpcError && !err.transport && err.code === "not_found")) e.base = null;
        this.set(e, { loading: false, error: settingsError(err), old });
      }
    })();
    return e.flight;
  }

  loadTools(hostId: string, id: string): Promise<void> {
    const e = this.entry(hostId, id);
    if (e.toolsFlight) return e.toolsFlight;
    if (e.view.toolsError) this.set(e, { toolsError: "" });
    e.toolsFlight = (async () => {
      try {
        await null;
        const tools = read.captainTools(await this.ask(this.host(e), "captain.tools", { captain_id: id }));
        e.toolsFlight = null;
        this.set(e, { tools, toolsError: "" });
      } catch (err) {
        e.toolsFlight = null;
        this.set(e, { toolsError: settingsError(err) });
      }
    })();
    return e.toolsFlight;
  }

  /** A rename or recolor made elsewhere. */
  follow(c: Captain) {
    const e = this.entries.get(c.id);
    const was = e?.base?.captain;
    if (!e?.base || !was || (was.name === c.name && was.color === c.color && was.color_id === c.color_id && was.seed === c.seed && was.project === c.project)) return;
    e.base = { ...e.base, captain: { ...was, name: c.name, color: c.color, color_id: c.color_id, seed: c.seed, project: c.project } };
    this.set(e);
  }

  /** Reads again from inside a queued write. Rejects when that fails. */
  private async reread(e: Entry): Promise<CaptainConfig> {
    const c = read.captainConfig(await this.ask(this.host(e), "captain.settings", { captain_id: e.id }), e.id);
    if (!c) throw unreadable();
    e.base = c;
    e.turn++;
    this.set(e, { error: "", old: false });
    return c;
  }

  // ---------- model ----------

  private catalog(hostId: string) {
    return this.h.catalog?.(hostId) ?? this.setups.get(hostId)?.groups;
  }

  /**
   * The captain's model and the ones it can switch to. Needs no open chat.
   * Never rejects; `force` skips a recent answer.
   */
  loadModel(hostId: string, id: string, force = false): Promise<void> {
    const e = this.entry(hostId, id);
    if (e.modelFlight) return e.modelFlight;
    if (!force && e.modelAt && Date.now() - e.modelAt < MODEL_FRESH) return Promise.resolve();
    const turn = e.modelTurn;
    if (e.view.modelError) this.set(e, { modelError: "" });
    e.modelFlight = (async () => {
      try {
        await null;
        const host = this.host(e);
        const raw = await this.h.call(host, "captain.models", { captain_id: id });
        const { groups, current } = norm.modelList(raw);
        if (!norm.modelSettings(norm.obj(raw).current)) throw new RpcError("internal", "The host didn't say which model this captain uses.");
        e.modelFlight = null;
        e.modelAt = Date.now();
        const model = turn === e.modelTurn || !e.view.model ? current : e.view.model;
        this.h.modeled?.(host, id, model, groups);
        this.set(e, { model, groups, modelError: "", noModel: false });
      } catch (err) {
        e.modelFlight = null;
        // Unlike settings, a refusal here only means models aren't offered.
        if (refused(err)) {
          e.modelAt = Date.now();
          this.set(e, { model: null, groups: e.view.groups ?? [], modelError: "", noModel: true });
        } else this.set(e, { modelError: settingsError(err) });
      }
    })();
    return e.modelFlight;
  }

  async setModel(hostId: string, id: string, change: ModelChange): Promise<ModelSettings> {
    const e = this.entry(hostId, id);
    const host = this.host(e);
    const params: Methods["captain.set_model"][0] = { captain_id: id, model: change.model };
    if (change.effort) params.effort = change.effort;
    if (change.context_window) params.context_window = change.context_window;
    e.modelTurn++;
    let now: ModelSettings | null;
    try {
      now = norm.modelSettings(await this.h.call(host, "captain.set_model", params));
      if (!now?.model) throw new RpcError("internal", "The captain's model was not saved.");
    } catch (err) {
      e.modelAt = 0;
      throw err;
    }
    e.modelTurn++;
    this.h.modeled?.(host, id, now);
    this.set(e, { model: now, modelError: "", noModel: false });
    return now;
  }

  /** A model change seen through the chat. */
  followModel(id: string, model: ModelSettings) {
    const e = this.entries.get(id);
    if (!e) return;
    e.modelTurn++;
    this.set(e, { model, noModel: false });
  }

  // ---------- writing ----------

  private queue(hostId: string, id: string, op: Omit<Op, "done">): Promise<void> {
    const e = this.entry(hostId, id);
    if (!e.base) return Promise.reject(new RpcError("unavailable", "These settings aren't loaded yet."));
    const mine: Op = { ...op, done: Promise.resolve() };
    e.ops.push(mine);
    e.turn++;
    mine.done = e.tail.then(async () => {
      try {
        const apply = await mine.send(this.host(e), mine);
        if (e.base) e.base = apply(e.base);
      } catch (err) {
        e.ops = e.ops.filter((o) => o !== mine);
        e.turn++;
        this.set(e);
        // Something changed on the host, or the write may have landed.
        const code = err instanceof RpcError ? err.code : "";
        if (unsure(err) || code === "forbidden" || code === "not_found" || code === "conflict") setTimeout(() => void (this.entries.get(id) === e && this.load(e.hostId, id)), 0);
        throw err;
      }
      e.ops = e.ops.filter((o) => o !== mine);
      e.turn++;
      this.set(e);
    });
    e.tail = mine.done.catch(() => {});
    this.set(e);
    return mine.done;
  }

  private sendPatch(id: string, patch: () => SettingsPatch): Op["send"] {
    return async (hostId) => {
      const c = read.captainConfig(await this.h.call(hostId, "captain.update_settings", { captain_id: id, patch: patch(), utc_offset_minutes: this.zone() }), id);
      if (!c) throw unreadable();
      this.h.adopt(hostId, c.captain, false);
      return () => c;
    };
  }

  /**
   * Saves what differs. With `now` the change shows before the host answers
   * and joins any other such change still waiting its turn.
   */
  update(hostId: string, id: string, want: SettingsPatch, now = true): Promise<void> {
    const e = this.entries.get(id);
    const shown = e?.view.config;
    if (!e || !shown) return Promise.reject(new RpcError("unavailable", "These settings aren't loaded yet."));
    const patch = settingsPatch(shown, want);
    if (isEmptyPatch(patch)) return Promise.resolve();
    if (!now) return this.queue(hostId, id, { send: this.sendPatch(id, () => patch) });
    const last = e.ops.length > 1 ? e.ops[e.ops.length - 1] : undefined;
    if (last?.patch) {
      const joined = (last.patch = mergePatch(last.patch, patch));
      last.show = (c) => applyPatch(c, joined);
      this.set(e);
      return last.done;
    }
    return this.queue(hostId, id, { patch, show: (c) => applyPatch(c, patch), send: (host, op) => this.sendPatch(id, () => op.patch!)(host, op) });
  }

  private async write<M extends ListMethod>(host: string, method: M, params: Methods[M][0]): Promise<(c: CaptainConfig) => CaptainConfig> {
    const raw = await this.h.call(host, method, params);
    if (method.startsWith("captain.memory")) {
      const memories = read.listIn(raw, "memories", read.memories);
      if (!memories) throw unreadable();
      return (c) => ({ ...c, memories });
    }
    const routines = read.listIn(raw, "routines", read.routines);
    if (!routines) throw unreadable();
    return (c) => ({ ...c, routines });
  }

  private list<M extends ListMethod>(hostId: string, id: string, method: M, params: Methods[M][0], show?: Op["show"]) {
    return this.queue(hostId, id, { show, send: (host) => this.write(host, method, params) });
  }

  /**
   * Adds an entry the host can't tell from a repeat. Nothing is sent again by
   * itself: after an unclear failure the list is read first, and an entry that
   * landed after all is kept or amended instead of added twice.
   */
  private add<K extends "memory" | "routine", T, X extends { id: string }>(hostId: string, id: string, kind: K, want: T, how: {
    of: (c: CaptainConfig) => X[];
    find: (list: X[], d: Doubt<T>) => X | undefined;
    send: (host: string) => Promise<(c: CaptainConfig) => CaptainConfig>;
    amend: (host: string, found: X, d: Doubt<T>) => Promise<(c: CaptainConfig) => CaptainConfig> | null;
  }) {
    return this.queue(hostId, id, {
      send: async (host) => {
        const e = this.entry(hostId, id);
        const doubts = e.doubts as { [k in K]?: Doubt<T> };
        const kept = (c: CaptainConfig) => c;
        const doubt = doubts[kind];
        if (doubt) {
          const found = how.find(how.of(await this.reread(e)), doubt);
          if (found) {
            const apply = (await how.amend(host, found, doubt)) ?? kept;
            delete doubts[kind];
            return apply;
          }
          delete doubts[kind];
        }
        const mine: Doubt<T> = { before: new Set(e.base ? how.of(e.base).map((x) => x.id) : []), sent: want };
        try {
          return await how.send(host);
        } catch (err) {
          if (!unsure(err)) throw err;
          doubts[kind] = mine;
          const now = await this.reread(e).catch(() => null);
          if (now && how.find(how.of(now), mine)) {
            delete doubts[kind];
            return kept;
          }
          throw err;
        }
      },
    });
  }

  saveMemory(hostId: string, id: string, text: string, memoryId?: string) {
    const body = text.trim();
    if (memoryId) return this.list(hostId, id, "captain.memory_save", { captain_id: id, memory_id: memoryId, text: body });
    return this.add(hostId, id, "memory", body, {
      of: (c) => c.memories,
      find: landedMemory,
      send: (host) => this.write(host, "captain.memory_save", { captain_id: id, text: body }),
      // An older memory with the same text isn't this attempt's to rewrite.
      amend: (host, found, d) => (body === d.sent || found.locked || d.before.has(found.id) ? null : this.write(host, "captain.memory_save", { captain_id: id, memory_id: found.id, text: body })),
    });
  }

  forget(hostId: string, id: string, memoryId: string) {
    return this.list(hostId, id, "captain.memory_delete", { captain_id: id, memory_id: memoryId }, (c) => ({ ...c, memories: c.memories.filter((m) => m.id !== memoryId) }));
  }

  /** A draft was given up, so the next addition is a new one. */
  dropDoubt(id: string, kind: "memory" | "routine") {
    const e = this.entries.get(id);
    if (e) delete e.doubts[kind];
  }

  saveRoutine(hostId: string, id: string, save: RoutineSave) {
    const params = (s: RoutineSave) => ({ captain_id: id, ...s, utc_offset_minutes: this.h.offset ? this.h.offset() : routineOffset(s) });
    if (save.routine_id) return this.list(hostId, id, "captain.routine_save", params(save));
    return this.add(hostId, id, "routine", save, {
      of: (c) => c.routines,
      find: landedRoutine,
      send: (host) => this.write(host, "captain.routine_save", params(save)),
      amend: (host, found, d) => {
        const fix = amend(found, d.sent, save);
        return fix && this.write(host, "captain.routine_save", params(fix));
      },
    });
  }

  toggleRoutine(hostId: string, id: string, routineId: string, enabled: boolean) {
    return this.list(hostId, id, "captain.routine_save", { captain_id: id, routine_id: routineId, enabled, utc_offset_minutes: this.zone() }, (c) => ({ ...c, routines: c.routines.map((r) => (r.id === routineId ? { ...r, enabled } : r)) }));
  }

  deleteRoutine(hostId: string, id: string, routineId: string) {
    return this.list(hostId, id, "captain.routine_delete", { captain_id: id, routine_id: routineId }, (c) => ({ ...c, routines: c.routines.filter((r) => r.id !== routineId) }));
  }

  runRoutine(hostId: string, id: string, routineId: string) {
    return this.list(hostId, id, "captain.routine_run", { captain_id: id, routine_id: routineId });
  }

  clear() {
    this.epoch++;
    this.entries.clear();
    this.setups.clear();
    this.setupFlights.clear();
    for (const fn of this.listeners) fn();
  }
}
