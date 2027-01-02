// An in-memory backend behind the same Session interface as a real host.
import { IDLE } from "../client/chat-state.ts";
import { Manager, type AddressPairing } from "../client/manager.ts";
import { parseAddress } from "../protocol/address.ts";
import type { CaptainClient, Credentials } from "../client/types.ts";
import { REVIEW_ON_DESKTOP } from "../protocol/approval.ts";
import { b64 } from "../protocol/bytes.ts";
import { ConnectError, RpcError, type JoinAsk, type Session } from "../protocol/connection.ts";
import type { Random } from "../protocol/crypto.ts";
import type { CaptainUpdate, Host, Live, Message, Method, Methods, Push } from "../protocol/types.ts";
import type { FeedItem, ModelSettings } from "../protocol/types.ts";
import { DEMO_MODEL, DEMO_MODELS, demoChange } from "./models.ts";
import { DEMO_HOSTS, demoId, fixtures, plainFeed, type DemoCaptain } from "./fixtures.ts";
import { DEMO_PICTURE } from "./picture.ts";
import { demoDoc, demoDocHangs, withDemoDocs, type DemoDocs } from "./docs.ts";
import { DemoConfig, isSettingsMethod, type DemoSettings } from "./settings.ts";
import { demoAccounts, demoHistory, type DemoUsage } from "./usage.ts";

// Plans travel flat on the wire.
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v, (k, x) => (k === "feed" && x?.kind === "plan" ? { kind: "plan", ...x.plan, current: x.current, moving: x.moving } : x)));

class World {
  all = fixtures();
  sessions = new Set<DemoSession>();
  timers = new Set<ReturnType<typeof setTimeout>>();
  sent = new Map<string, { queued: boolean }>();
  runs = new Map<string, number>();
  models = new Map<string, ModelSettings>();
  usage: DemoUsage = "normal";
  config = new DemoConfig({
    add: (c) => void this.all.push(c),
    get: (id) => this.get(id),
    changed: (c) => {
      this.emit(c, "captain.update", { captain_id: c.captain.id, captain: c.captain });
      this.emit(c, "captains.changed", { captains: this.list(c.host) });
    },
    model: (id) => this.models.get(id) ?? DEMO_MODEL,
    setModel: (id, model) => void this.models.set(id, demoChange(DEMO_MODEL, { model })),
    work: (c, reply, done) => {
      if (c.script || c.live.running) return this.later(2500, done);
      c.captain.status_text = "Working on it";
      this.stream(c, "Thinking", reply, [{ name: "read_file", label: "Reading the project", status: "running" }], false, done);
      this.update(c, {});
    },
  });

  later(ms: number, fn: () => void) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  get(id: string) {
    const c = this.all.find((x) => x.captain.id === id);
    if (!c) throw new RpcError("not_found", "No such captain.");
    return c;
  }

  list(host: string) {
    return clone(this.all.filter((c) => c.host === host).map((c) => c.captain));
  }

  emit(c: DemoCaptain, event: string, data: unknown) {
    for (const s of this.sessions) s.deliver(c, event, clone(data));
  }

  cursor = (c: DemoCaptain) => `${c.base}:${c.messages.length}`;

  update(c: DemoCaptain, u: Omit<CaptainUpdate, "captain_id">) {
    if (u.members) c.captain.members_active = c.members.filter((m) => m.status === "working").length;
    if (u.approvals) c.captain.approvals = c.approvals.length;
    c.captain.status = c.approvals.length || c.choice ? "needs_you" : c.live.running || c.captain.members_active ? "working" : "idle";
    this.emit(c, "captain.update", { captain_id: c.captain.id, ...u, captain: c.captain });
    this.emit(c, "captains.changed", { captains: this.list(c.host) });
  }

  say(c: DemoCaptain, role: Message["role"], text: string, extra: Partial<Message> = {}) {
    const m: Message = { id: demoId(), role, author: role === "user" ? "You" : c.captain.name, text, at: Date.now(), feed: plainFeed(role), ...extra };
    const from = c.messages.length - c.base;
    c.messages.push(m);
    c.captain.updated_at = m.at;
    if (role === "captain") c.captain.preview = text;
    this.update(c, { messages: [m], from, reset: false, cursor: this.cursor(c) });
  }

  /** Rewrites earlier items in place, as a host does when their state changes. */
  patch(c: DemoCaptain, fn: (f: FeedItem) => FeedItem | void) {
    let first = -1;
    c.messages = c.messages.map((m, i) => {
      const f = i >= c.base && m.feed ? fn(m.feed) : undefined;
      if (!f) return m;
      if (first < 0) first = i;
      return { ...m, feed: f };
    });
    if (first >= 0) this.update(c, { messages: c.messages.slice(first), from: first - c.base, reset: false, cursor: this.cursor(c) });
  }

  live(c: DemoCaptain, live: Live) {
    c.live = live;
    this.emit(c, "captain.live", { captain_id: c.captain.id, live });
  }

  /** Streams text. Scripted work loops so the demo always looks busy. */
  stream(c: DemoCaptain, status: string, text: string, tools: Live["tools"], loop: boolean, done?: () => void) {
    const run = (this.runs.get(c.captain.id) ?? 0) + 1;
    this.runs.set(c.captain.id, run);
    const words = text.split(" ");
    let i = loop ? Math.floor(words.length * 0.6) : 0;
    const tick = () => {
      if (this.runs.get(c.captain.id) !== run) return;
      i++;
      if (!loop) this.live(c, { running: true, status, activity: `${c.captain.name} is reading the project`, text: words.slice(0, i).join(" "), tools });
      if (i < words.length) return this.later(loop ? 450 : 120, tick);
      if (loop) {
        i = Math.floor(words.length * 0.4);
        return this.later(6000, tick);
      }
      this.later(700, () => {
        if (this.runs.get(c.captain.id) !== run) return;
        this.live(c, IDLE);
        c.captain.status_text = "";
        this.say(c, "captain", "Looked at 1 file", { tools: tools.map((t) => ({ ...t, status: "done" })), feed: { kind: "steps", count: tools.length, notes: [], trailing: false } });
        this.say(c, "captain", text, { suggestions: ["Looks good", "Tell me more"] });
        done?.();
      });
    };
    this.live(c, { running: true, status, activity: loop ? status : `${c.captain.name} is thinking`, text: words.slice(0, i).join(" "), tools });
    if (!loop) this.later(300, tick);
  }

  work(c: DemoCaptain, reply: string) {
    c.captain.status_text = "Working on it";
    this.stream(c, "Thinking", reply, [{ name: "read_file", label: "Reading the project", status: "running" }], false);
    this.update(c, {});
  }

  halt(c: DemoCaptain) {
    this.runs.set(c.captain.id, (this.runs.get(c.captain.id) ?? 0) + 1);
    this.live(c, IDLE);
  }

  handle(host: string, method: Method, p: any, s: DemoSession): unknown {
    if (method === "ping") return { at: Date.now() };
    if (method === "hosts.list") return { hosts: DEMO_HOSTS };
    if (method === "device.leave") return {};
    if (method === "captains.list") return { captains: this.list(host) };
    if (method === "usage.accounts" || method === "usage.history") {
      if (!s.features.includes("usage") || host !== s.host.id) throw new RpcError("forbidden", "Unknown method.");
      return method === "usage.accounts" ? demoAccounts(Date.now(), this.usage === "empty") : demoHistory(Date.now(), this.usage === "empty");
    }
    if (isSettingsMethod(method)) return this.config.handle(host, method, p);
    const c = this.get(p.captain_id);
    switch (method) {
      case "captain.open": {
        s.open = c.captain.id;
        const [base, len] = String(p.cursor ?? "").split(":").map(Number);
        const delta = p.cursor && base === c.base && len <= c.messages.length;
        if (!delta) c.base = Math.max(0, c.messages.length - (c.window ?? p.limit ?? 40));
        const start = delta ? len : c.base;
        return { captain: c.captain, messages: c.messages.slice(start), from: start - c.base, reset: !delta, has_more: c.base > 0, cursor: this.cursor(c), live: c.live, members: c.members, plan: c.plan, approvals: c.approvals, choice: c.choice, model: this.models.get(c.captain.id) ?? DEMO_MODEL };
      }
      case "captain.models":
        return { groups: DEMO_MODELS, current: this.models.get(c.captain.id) ?? DEMO_MODEL };
      case "captain.set_model": {
        const model = demoChange(this.models.get(c.captain.id) ?? DEMO_MODEL, p);
        this.models.set(c.captain.id, model);
        this.emit(c, "captain.update", { captain_id: c.captain.id, model });
        return model;
      }
      case "captain.history": {
        const end = c.messages.findIndex((m) => m.id === p.before);
        const start = Math.max(0, end - (p.limit ?? 40));
        return { messages: c.messages.slice(start, Math.max(0, end)), has_more: start > 0 };
      }
      case "captain.close":
        s.open = "";
        return {};
      case "captain.seen":
        if (c.captain.unread) {
          c.captain.unread = false;
          this.emit(c, "captains.changed", { captains: this.list(c.host) });
        }
        return {};
      case "captain.send": {
        const held = this.sent.get(p.client_id);
        if (held) return held;
        this.sent.set(p.client_id, { queued: false });
        this.later(150, () => {
          this.say(c, "user", p.text);
          this.work(c, "Got it. I checked the current state and made the change. Everything still passes, and the diff is ready for you to look at.");
        });
        return { queued: false };
      }
      case "captain.stop": {
        const now = Date.now();
        c.members = c.members.map((m) => ((!p.member_id || m.id === p.member_id) && (m.status === "working" || m.status === "queued") ? { ...m, status: "stopped", activity: "Stopped", ended_at: now } : m));
        c.approvals = p.member_id ? c.approvals.filter((a) => a.member_id !== p.member_id) : [];
        if (!p.member_id) {
          this.halt(c);
          c.choice = null;
          c.captain.status_text = "";
        }
        this.update(c, { members: c.members, approvals: c.approvals, choice: c.choice });
        this.patch(c, (f) => {
          if (f.kind === "team" && f.runs.some((r) => !r.outcome && (!p.member_id || r.id === p.member_id)))
            return { ...f, runs: f.runs.map((r) => (!r.outcome && (!p.member_id || r.id === p.member_id) ? { ...r, outcome: "stopped" as const, ended_at: now, report: "Stopped." } : r)) };
          if (f.kind === "plan") return { ...f, moving: c.captain.members_active > 0, plan: { ...f.plan, steps: f.plan.steps.map((st) => (c.members.some((m) => m.id === st.member_id && m.status === "stopped") ? { ...st, state: "stopped" as const } : st)) } };
          if (f.kind === "captain" && f.ask?.open && !c.choice) return { ...f, ask: { ...f.ask, open: false } };
        });
        return {};
      }
      case "captain.approve": {
        const a = c.approvals.find((x) => x.id === p.approval_id);
        if (!a) throw new RpcError("conflict", "Already settled.");
        if (p.allow && a.desktop_only) throw new RpcError("forbidden", REVIEW_ON_DESKTOP);
        c.approvals = c.approvals.filter((x) => x !== a);
        c.members = c.members.map((m) => (m.id === a.member_id ? { ...m, activity: p.allow ? "Running the migration" : "Skipped the migration" } : m));
        c.captain.status_text = c.live.status;
        this.update(c, { approvals: c.approvals, members: c.members });
        this.patch(c, (f) => (f.kind === "plan" ? { ...f, plan: { ...f.plan, steps: f.plan.steps.map((st) => (st.member_id && st.member_id === a.member_id ? { ...st, state: "working" as const } : st)) } } : undefined));
        return {};
      }
      case "captain.choose":
        if (c.choice?.id !== p.choice_id) throw new RpcError("conflict", "Already answered.");
        c.choice = null;
        this.update(c, { choice: null });
        this.patch(c, (f) => (f.kind === "captain" && f.ask?.id === p.choice_id ? { ...f, ask: { id: p.choice_id, open: false, answered: true, picked: p.answers } } : undefined));
        this.work(c, `Backfilling ${p.answers.join(" and ").toLowerCase()} now. I'll report back when the tax lines are restored.`);
        return {};
      case "captain.image":
        if (p.image_id !== "shot") throw new RpcError("not_found", "No such image.");
        return DEMO_PICTURE;
      case "captain.doc":
        return demoDoc(p.doc_id, p.member_id);
      case "member.open": {
        const member = c.members.find((m) => m.id === p.member_id);
        if (!member) throw new RpcError("not_found", "No such member.");
        const messages = c.logs[member.id] ?? [{ id: `${member.id}-1`, role: "member", author: member.name, text: member.status === "working" ? "Started on this." : `${member.activity}.`, at: member.ended_at ?? member.started_at }];
        const running = member.status === "working";
        return { member, messages, live: running ? { running, status: member.activity, text: "", tools: [{ name: "edit_file", label: "Updated checkout/cart.ts", status: "done" }, { name: "run_command", label: "Running checkout tests", status: "running" }] } : IDLE };
      }
    }
    throw new RpcError("forbidden", "Unknown method.");
  }
}

class DemoSession implements Session {
  host: Host;
  hosts: Host[];
  features = ["captains"];
  grant = { payload: "", sig: "" };
  device = { v: 1 as const, device_id: "demo", name: "This iPhone", key: "", scope: "captains" as const, issued_at: 0 };
  url: string;
  closed = false;
  open = "";
  private world: World;
  private fn: (p: Push) => void = () => {};
  private closers: (() => void)[] = [];

  constructor(world: World, host: Host, url: string) {
    this.world = world;
    this.host = host;
    this.url = url;
    this.hosts = host.kind === "desktop" ? DEMO_HOSTS : DEMO_HOSTS.map((h) => ({ ...h, relay: false }));
    if (host.kind === "desktop" && world.usage !== "old") this.features.push("usage");
    if (world.config.mode !== "old") this.features.push("settings");
    world.sessions.add(this);
  }

  deliver(c: DemoCaptain, event: string, data: unknown) {
    const relayed = c.host !== this.host.id;
    if (relayed && !(this.host.kind === "desktop" && c.host === "edge")) return;
    if (event !== "captains.changed" && this.open !== c.captain.id) return;
    this.fn({ event, data, host: relayed ? c.host : undefined });
  }

  async call<M extends Method>(method: M, params: Methods[M][0], host?: string): Promise<Methods[M][1]> {
    const usage = method.startsWith("usage.");
    if (usage && this.world.usage === "loading") return new Promise<never>(() => {});
    if (method === "captain.doc" && demoDocHangs((params as Methods["captain.doc"][0]).doc_id)) return new Promise<never>(() => {});
    const config = isSettingsMethod(method);
    if (config && this.world.config.mode === "loading") return new Promise<never>(() => {});
    await new Promise((r) => setTimeout(r, method === "captain.create" ? 600 : config ? 200 : method === "captain.history" || usage ? 500 : method === "captain.doc" ? 250 : 60));
    return clone(this.world.handle(host ?? this.host.id, method, params, this)) as Methods[M][1];
  }
  onEvent(fn: (p: Push) => void) {
    this.fn = fn;
  }
  onClose(fn: () => void) {
    this.closers.push(fn);
  }
  close() {
    this.closed = true;
    this.world.sessions.delete(this);
    for (const fn of this.closers.splice(0)) fn();
  }
}

/** A scripted pairing by address, for previewing that flow. `done` never yields real credentials. */
export function demoPairing(input: string, o: { onCode: (ask: Omit<JoinAsk, "confirm">) => void; onApproved?: () => void; onDone: () => void }): AddressPairing {
  const address = parseAddress(input);
  let end: (e: Error) => void = () => {};
  let confirmed = false;
  let approved = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const stop = (e: Error) => {
    timers.forEach(clearTimeout);
    end(e);
  };
  const finish = () => {
    if (!confirmed || !approved) return;
    timers.forEach(clearTimeout);
    o.onDone();
  };
  const done = new Promise<never>((_, reject) => (end = reject));
  timers.push(
    setTimeout(() => o.onCode({ code: "482913", identity: b64(new Uint8Array(32).fill(7)), identityName: "Demo workspace", hostName: DEMO_HOSTS[0].name, expiresAt: Date.now() + 120000 }), 500),
    setTimeout(() => {
      approved = true;
      o.onApproved?.();
      finish();
    }, 4000),
  );
  return {
    address,
    done,
    confirm: () => {
      confirmed = true;
      finish();
    },
    cancel: () => stop(new ConnectError("cancelled", "Cancelled.")),
  };
}

export function demoClient(random: Random, usage: DemoUsage = "normal", docs: DemoDocs = "normal", settings: DemoSettings = "normal"): CaptainClient {
  const world = new World();
  world.usage = usage;
  world.config.mode = settings;
  world.all = settings === "empty" ? [] : withDemoDocs(world.all, docs);
  for (const c of world.all) if (c.script) world.stream(c, c.script.status, c.script.text, c.script.tools, true);
  const creds: Credentials = { identity: b64(new Uint8Array(32).fill(7)), identity_name: "Demo workspace", seed: "", grant: { payload: "", sig: "" }, device_id: "demo", device_name: "This iPhone", hosts: DEMO_HOSTS };
  const m = new Manager({
    creds,
    random,
    store: { load: async () => null, save: async () => {}, clear: async () => {} },
    timing: { backoffMin: 20000, backoffMax: 60000 },
    dial: async (host, url) => {
      if (host.id === "lab" || ((usage === "offline" || settings === "offline") && host.kind === "desktop")) throw new ConnectError("unreachable", "Couldn't reach the host.");
      return new DemoSession(world, host, url);
    },
  });
  if (usage === "offline") {
    const then = Date.now() - 3 * 3600000;
    m.usage.learn("supported");
    m.usage.put("accounts", demoAccounts(then), then);
    m.usage.put("history", demoHistory(then), then);
  }
  const stop = m.stop.bind(m);
  m.stop = () => {
    stop();
    for (const t of world.timers) clearTimeout(t);
    world.timers.clear();
  };
  return m;
}
