// Keeps one session per host, falls back to relaying through a desktop,
// and keeps the open captain in sync across reconnects.
import { AddressError, networkOf, overTailscale, parseAddress, shortAddress, type Address } from "../protocol/address.ts";
import { REVIEW_ON_DESKTOP } from "../protocol/approval.ts";
import { b64, unb64 } from "../protocol/bytes.ts";
import { connect, ConnectError, RpcError, type DialGate, type JoinAsk, type Session, type SocketFactory } from "../protocol/connection.ts";
import { fingerprint, type Random } from "../protocol/crypto.ts";
import { endpointUrl, MAX_LINK_ENDPOINTS } from "../protocol/link.ts";
import * as norm from "../protocol/normalize.ts";
import type { Captain, DocData, Host, ImageRef, Method, Methods, ModelChange, ModelGroup, ModelSettings, PairingLink, Push } from "../protocol/types.ts";
import { dedupeCaptains } from "./captains.ts";
import { applySnapshot, applyUpdate, prependHistory, upsertMember, type ChatState } from "./chat-state.ts";
import { dialAny, dialOrder, onPort, unreachableText, withAltPort, type NetworkKind } from "./dial.ts";
import { UsageCache, utcOffset, type UsageDisk, type UsageSupport } from "./usage.ts";
import type { UsageAccounts, UsageHistory } from "../protocol/types.ts";
import { usageAccounts, usageHistory } from "../protocol/usage.ts";
import { Pictures, type Picture } from "./images.ts";
import { Docs, type DocRef } from "./docs.ts";
import { SettingsStore, type SettingsSupport } from "./settings.ts";
import type { CaptainClient, ChatView, ClientAction, ClientFeed, ClientState, Credentials, CredentialStore, HostAddress, HostPhase, MemberView, PendingSend } from "./types.ts";

export type Dialer = (host: Host, url: string, creds: Credentials, gate?: DialGate) => Promise<Session>;

/** The pinned identity a reconnect must find. */
export const authFor = (host: Host, creds: Credentials) => ({ mode: "auth" as const, grant: creds.grant, hostId: host.id, hostKey: host.key ?? "", hostKind: host.kind });

export type ManagerOptions = {
  creds: Credentials;
  store: CredentialStore;
  random: Random;
  socket?: SocketFactory;
  dial?: Dialer;
  /** The session left over from pairing. */
  initial?: Session;
  onRevoked?: (message: string) => void;
  /** Where usage is kept between launches. Memory only when left out. */
  usageDisk?: UsageDisk;
  /** Another port to try the pinned desktop on. For dev builds. */
  altPort?: number;
  timing?: Partial<typeof TIMING>;
};

const TIMING = {
  backoffMin: 1000,
  backoffMax: 15000,
  relayRetry: 60000,
  /** Silence before a liveness ping. */
  ping: 8000,
  pingTimeout: 5000,
  /** How often connections are looked over. */
  watch: 2000,
  /** A request unanswered this long prompts a liveness ping. */
  stall: 3000,
  /** Longest silence allowed while a large reply may be on its way. */
  transfer: 30000,
  stagger: 300,
  headStart: 1500,
  memberPoll: 3000,
  /** How long a relayed host that refused settings counts as too old. */
  settingsRetry: 300000,
  /** Reconnects and pings stretch by this much in the background. */
  awayFactor: 4,
  awayMax: 120000,
};
const MAX_MANUAL = 4;
const PAGE = 40;
/** Calls whose reply can run to megabytes. A socket shows nothing of a frame until all of it arrived. */
const BULKY = new Set<Method>(["captain.open", "captain.history", "member.open", "captain.image", "captain.doc", "usage.history", "captain.settings", "captain.update_settings"]);
/** The desktop waits up to 8 seconds for providers, and may total months of usage. */
const USAGE_WAIT = 60000;

export function backoff(attempt: number, min = TIMING.backoffMin, max = TIMING.backoffMax, jitter = Math.random()) {
  const base = Math.min(max, min * 2 ** attempt);
  return Math.round(base * (0.75 + jitter * 0.5));
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

type JoinOptions = { random: Random; name: string; platform: string; socket?: SocketFactory };
export type Paired = { creds: Credentials; session: Session };

function paired(session: Session, seed: Uint8Array, identity: string, identity_name: string, extra: string[]): Paired {
  const self = withEndpoint(session.host, session.url, extra);
  const hosts = [self, ...servers(session.hosts, self.id)];
  return {
    session,
    creds: { identity, identity_name, seed: b64(seed), grant: session.grant, device_id: session.device.device_id, device_name: session.device.name, hosts },
  };
}

export async function pair(link: PairingLink, o: JoinOptions): Promise<Paired> {
  const seed = o.random(32);
  const endpoints = link.endpoints.slice(0, MAX_LINK_ENDPOINTS);
  const session = await dialAny(
    endpoints,
    (url, gate) => connect({ url, gate, identity: link.identity, deviceSeed: seed, random: o.random, socket: o.socket, auth: { mode: "pair", secret: link.secret, name: o.name.slice(0, 60), platform: o.platform } }),
    { once: true },
  );
  return paired(session, seed, link.identity, link.identity_name, endpoints);
}

export type AddressPairing = {
  address: Address;
  /** Resolves once both sides agreed. Rejects with a ConnectError, kind `cancelled` after `cancel`. */
  done: Promise<Paired>;
  confirm(): void;
  cancel(): void;
};

/**
 * Pairs with a desktop by address alone. `onCode` shows the code to compare;
 * call `confirm` when the user says it matches. Throws AddressError for a bad address.
 */
export function pairByAddress(input: string, o: JoinOptions & { onCode: (ask: Omit<JoinAsk, "confirm">) => void; onApproved?: () => void; timeoutMs?: number }): AddressPairing {
  const address = parseAddress(input);
  const seed = o.random(32);
  let ask: JoinAsk | null = null;
  let abort = () => {};
  const done = connect({
    url: address.url,
    identity: "",
    deviceSeed: seed,
    random: o.random,
    socket: o.socket,
    timeoutMs: o.timeoutMs ?? 8000,
    gate: { bind: (fn) => (abort = fn) },
    auth: {
      mode: "join",
      name: o.name.slice(0, 60),
      platform: o.platform,
      onApproved: o.onApproved,
      onCode: (a) => {
        ask = a;
        const { confirm: _, ...shown } = a;
        o.onCode(shown);
      },
    },
  }).then((session) => {
    const out = paired(session, seed, ask!.identity, ask!.identityName, []);
    // A name the desktop doesn't list itself is kept as the user's own address.
    if (!session.host.endpoints.some((e) => endpointUrl(e) === address.url)) out.creds.manual = { [session.host.id]: { key: session.host.key ?? "", endpoints: [address.url] } };
    return out;
  });
  return { address, done, confirm: () => ask?.confirm(), cancel: () => abort() };
}

/** The servers in a desktop's directory. The paired desktop is the only desktop. */
function servers(hosts: Host[], self: string): Host[] {
  const seen = new Set([self]);
  return hosts.filter((h) => h.kind === "server" && !!h.key && !seen.has(h.id) && !!seen.add(h.id));
}

/** Current endpoints first, then remembered ones, Tailscale ahead of old LAN addresses. */
function withEndpoint(host: Host, url: string, extra: string[] = []): Host {
  const seen = new Set<string>();
  const old = [...extra.filter(overTailscale), ...extra.filter((e) => !overTailscale(e))];
  const endpoints = [...host.endpoints.slice(0, 15), url, ...old].filter((e) => {
    const u = endpointUrl(e);
    if (!u || seen.has(u)) return false;
    seen.add(u);
    return true;
  });
  return { ...host, endpoints: endpoints.slice(0, 16) };
}

const describe = (url: string, manual: boolean): HostAddress => ({ url, address: shortAddress(url), network: networkOf(url), manual });

/** Stored manual addresses, rechecked. */
function manualOf(creds: Credentials, host: Host): string[] {
  const held = creds.manual?.[host.id];
  if (!held || !host.key || held.key !== host.key) return [];
  const out: string[] = [];
  for (const e of norm.strings(held.endpoints)) {
    try {
      out.push(parseAddress(e).url);
    } catch {}
  }
  return [...new Set(out)].slice(0, MAX_MANUAL);
}

type Link = {
  host: Host;
  session: Session | null;
  /** Desktop this host is relayed through. */
  via: string | null;
  /** That desktop's session the subscriptions for this host live on. */
  through: Session | null;
  dialing: boolean;
  failed: boolean;
  error: string;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  lastUrl: string;
  manual: string[];
  abort: (() => void) | null;
  /** Dial again as soon as the current attempt fails. */
  again: boolean;
  probing: Session | null;
  /** Ends the wait for a slow transfer. */
  holding: (() => void) | null;
  /** Looking for a better route while connected. */
  moving: (() => void) | null;
  moveAt: number;
  captains: Captain[];
  /** The session this host's latest list came over. */
  listed: Session | null;
  /** Host ids this desktop offered to relay. */
  offers: Set<string>;
  settings: SettingsSupport;
  /** When a relayed host refused settings. */
  refusedAt?: number;
};

type Route = { session: Session; relay?: string };

export class Manager implements CaptainClient {
  private o: ManagerOptions;
  private t: typeof TIMING;
  private creds: Credentials;
  private links = new Map<string, Link>();
  private listeners = new Set<() => void>();
  private state: ClientState;
  private running = false;
  private loaded = false;
  private cache = new Map<string, ChatState>();
  private chat: ChatView | null = null;
  private member: MemberView | null = null;
  private route: Route | null = null;
  private sync = 0;
  private buffered: Push[] | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private memberTimer: ReturnType<typeof setTimeout> | null = null;
  private seenTimer: ReturnType<typeof setTimeout> | null = null;
  private outbox = new Map<string, PendingSend[]>();
  private pictures = new Pictures();
  private docs = new Docs();
  private network: NetworkKind = "other";
  private watched = 0;
  private followUp: ReturnType<typeof setTimeout> | null = null;
  /** Unanswered bulky calls per session, with when each went out. */
  private bulk = new Map<Session, { at: number }[]>();
  readonly usage: UsageCache;
  readonly settings: SettingsStore;
  readonly feed: ClientFeed;
  private listFns = new Set<Parameters<ClientFeed["onList"]>[0]>();
  private actFns = new Set<Parameters<ClientFeed["onAction"]>[0]>();
  private away = false;

  constructor(o: ManagerOptions) {
    this.o = o;
    this.t = { ...TIMING, ...o.timing };
    this.creds = o.creds;
    // Stored servers without a pinned key are left out until the desktop lists them.
    const desk = o.creds.hosts.find((h) => h.kind === "desktop");
    if (desk) for (const h of [desk, ...servers(o.creds.hosts, desk.id)]) this.addLink(h);
    this.usage = new UsageCache({
      identity: o.creds.identity,
      deviceId: o.creds.device_id,
      disk: o.usageDisk,
      fetch: { accounts: (refresh) => this.usageAccounts(refresh), history: (refresh, offset) => this.usageHistory(refresh, offset) },
      reachable: () => this.usage.support === "supported" && !!this.desktop(),
    });
    this.settings = new SettingsStore({
      call: async (hostId, method, params) => {
        const r = await this.call(hostId, method, params);
        if (method === "captain.routine_run") this.acted({ kind: "routine", hostId, captainId: (params as Methods["captain.routine_run"][0]).captain_id });
        return r;
      },
      hostOf: (id, fallback) => this.state.captains.find((r) => r.captain.id === id)?.hostId ?? fallback,
      support: (hostId) => this.links.get(hostId)?.settings ?? "unknown",
      learn: (hostId, s) => {
        const l = this.links.get(hostId);
        if (!l || l.settings === s) return;
        l.settings = s;
        l.refusedAt = s === "unsupported" ? Date.now() : undefined;
        this.emit();
      },
      adopt: (hostId, c, created) => this.adopt(hostId, c, created),
      catalog: (hostId) => this.catalogs.get(hostId),
      modeled: (hostId, id, now, groups) => {
        if (groups) this.catalogs.set(hostId, groups);
        if (now) this.remodel(hostId, id, now);
      },
      random: o.random,
    });
    this.feed = {
      onList: (fn) => {
        this.listFns.add(fn);
        for (const l of this.links.values()) if (l.listed && l.listed === this.routeTo(l)?.session) fn({ hostId: l.host.id, captains: l.captains, fresh: true });
        return () => void this.listFns.delete(fn);
      },
      onAction: (fn) => {
        this.actFns.add(fn);
        return () => void this.actFns.delete(fn);
      },
      setBackground: (on) => this.setAway(on),
      sync: (ms) => this.syncAll(ms),
      suspend: () => this.suspend(),
    };
    this.state = this.build();
  }

  // ---------- outside the UI ----------

  private acted(a: ClientAction) {
    for (const fn of this.actFns) {
      try {
        fn(a);
      } catch {}
    }
  }

  private listed(l: Link, captains: Captain[]) {
    const s = this.routeTo(l)?.session ?? null;
    const fresh = l.listed !== s;
    l.listed = s;
    l.captains = captains;
    this.followLooks(l.captains);
    this.loaded = true;
    this.emit();
    for (const fn of this.listFns) {
      try {
        fn({ hostId: l.host.id, captains, fresh });
      } catch {}
    }
  }

  private setAway(on: boolean) {
    if (this.away === on) return;
    this.away = on;
    if (on) {
      if (this.seenTimer) clearTimeout(this.seenTimer);
      if (this.memberTimer) clearTimeout(this.memberTimer);
      this.seenTimer = this.memberTimer = null;
    } else if (this.running) {
      for (const l of this.links.values()) if (!l.session && !l.dialing && !l.timer && l.failed && this.order(l).urls.length) this.redial(l);
    }
    if (!on && this.running && this.chat) {
      if (this.chat.phase === "live") this.markSeen(0);
      if (this.member) this.scheduleMember(0);
    }
  }

  private suspend() {
    if (!this.running) return;
    this.stop();
    this.markStale();
    for (const l of this.links.values()) {
      l.failed = false;
      l.error = "";
      l.attempt = 0;
      l.listed = null;
      l.offers.clear();
    }
    this.emit();
  }

  private async syncAll(limitMs: number): Promise<boolean> {
    const until = Date.now() + limitMs;
    const answered = new Set<string>();
    const off = this.feed.onList((l) => void answered.add(l.hostId));
    answered.clear();
    if (!this.running) this.start();
    else {
      this.watched = Date.now();
      for (const l of this.links.values()) {
        if (l.session) this.probe(l, true, true);
        else if (!l.via) this.redial(l);
      }
    }
    const settled = (l: Link) => {
      if (answered.has(l.host.id)) return true;
      if (this.routeTo(l) || l.dialing) return false;
      if (!l.failed) return false;
      // A server may still be reached through a desktop that is on its way.
      return l.host.kind === "desktop" || ![...this.links.values()].some((g) => g.host.kind === "desktop" && (g.dialing || (!g.session && !g.failed)));
    };
    await new Promise<void>((resolve) => {
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        unsubscribe();
        resolve();
      };
      const check = () => {
        if (!this.running || Date.now() >= until || [...this.links.values()].every(settled)) end();
      };
      const poll = setInterval(check, 200);
      const unsubscribe = this.subscribe(() => void Promise.resolve().then(check));
    });
    off();
    return answered.size > 0;
  }

  private retryIn(attempt: number) {
    return this.away ? backoff(attempt, this.t.backoffMin * this.t.awayFactor, this.t.awayMax) : backoff(attempt, this.t.backoffMin, this.t.backoffMax);
  }

  // ---------- store ----------

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  private phase(l: Link): HostPhase {
    if (l.session) return "online";
    if (l.via) return "relayed";
    return l.failed ? "offline" : "connecting";
  }

  private build(): ClientState {
    const links = [...this.links.values()].sort((a, b) => Number(b.host.kind === "desktop") - Number(a.host.kind === "desktop"));
    return {
      identity: { name: this.creds.identity_name, fingerprint: fingerprint(unb64(this.creds.identity)), device: this.creds.device_name },
      hosts: links.map((l) => ({
        host: l.host,
        phase: this.phase(l),
        via: l.via ? this.links.get(l.via)?.host.name : undefined,
        error: l.error || undefined,
        route: l.session ? describe(l.session.url, l.manual.includes(l.session.url)) : undefined,
        addresses: dialOrder(l.host.endpoints, l.manual, "", false).urls.map((u) => describe(u, l.manual.includes(u))),
        settings: l.settings,
      })),
      preferTailscale: !!this.creds.prefer_tailscale,
      captains: dedupeCaptains(links.map((l) => ({ host: l.host, phase: this.phase(l), captains: l.captains }))),
      loaded: this.loaded,
      chat: this.chat,
      member: this.member,
      usageSupport: this.usage.support,
    };
  }

  private emit() {
    this.state = this.build();
    for (const fn of this.listeners) fn();
  }

  private persist() {
    const links = [...this.links.values()];
    const manual: NonNullable<Credentials["manual"]> = {};
    for (const l of links) if (l.manual.length) manual[l.host.id] = { key: l.host.key ?? "", endpoints: l.manual };
    const { manual: _, ...rest } = this.creds;
    this.creds = { ...rest, hosts: links.map((l) => l.host), ...(Object.keys(manual).length ? { manual } : {}) };
    if (this.running) this.o.store.save(this.creds).catch(() => {});
  }

  // ---------- lifecycle ----------

  start() {
    if (this.running) return;
    this.running = true;
    const initial = this.o.initial;
    this.o.initial = undefined;
    if (initial && !initial.closed) {
      const l = this.links.get(initial.host.id) ?? this.addLink(initial.host);
      this.attach(l, initial);
    }
    for (const l of this.links.values()) if (!l.session) void this.dial(l);
    this.watched = Date.now();
    this.pinger = setInterval(() => this.watch(), Math.min(this.t.watch, this.t.ping));
    this.emit();
  }

  stop() {
    this.running = false;
    if (this.pinger) clearInterval(this.pinger);
    if (this.followUp) clearTimeout(this.followUp);
    if (this.memberTimer) clearTimeout(this.memberTimer);
    if (this.seenTimer) clearTimeout(this.seenTimer);
    this.route = null;
    this.sync++;
    for (const l of this.links.values()) {
      if (l.timer) clearTimeout(l.timer);
      l.timer = null;
      this.halt(l);
      const s = l.session;
      l.session = null;
      l.via = l.through = null;
      s?.close();
    }
  }

  resume() {
    if (!this.running) return;
    this.watched = Date.now();
    this.reconsider();
    for (const l of this.links.values()) {
      if (l.session) {
        this.probe(l, true, true);
        this.upgrade(l);
      } else this.redial(l);
    }
  }

  networkChanged(kind: NetworkKind = "other") {
    this.network = kind;
    if (!this.running) return;
    const sweep = () => {
      for (const l of this.links.values()) {
        if (l.session) {
          this.probe(l, true, false);
          this.upgrade(l);
        } else {
          // An attempt begun on the old network is unlikely to land.
          l.lastUrl = "";
          if (l.dialing) l.abort?.();
          this.redial(l);
        }
      }
    };
    sweep();
    // Routes, Tailscale's especially, settle a moment after the change is reported.
    if (this.followUp) clearTimeout(this.followUp);
    this.followUp = setTimeout(() => {
      this.followUp = null;
      if (this.running) sweep();
    }, this.t.backoffMin * 3);
  }

  async refresh() {
    const jobs: Promise<unknown>[] = [];
    this.reconsider();
    for (const l of this.links.values()) {
      if (l.session) this.probe(l, true, false);
      if (this.routeTo(l)) jobs.push(this.loadCaptains(l));
      else if (!l.dialing) {
        l.attempt = 0;
        jobs.push(this.dial(l));
      }
    }
    await Promise.allSettled(jobs);
  }

  // ---------- addresses ----------

  async addAddress(hostId: string, input: string): Promise<HostAddress> {
    const l = this.links.get(hostId);
    if (!l) throw new RpcError("not_found", "This host was removed.");
    const { url } = parseAddress(input);
    if (l.manual.includes(url) || l.host.endpoints.some((e) => endpointUrl(e) === url)) throw new AddressError("invalid", "This address is already listed.");
    if (l.manual.length >= MAX_MANUAL) throw new AddressError("invalid", `Remove an address first. A host can have ${MAX_MANUAL} of your own.`);
    l.manual = [url, ...l.manual];
    this.persist();
    if (l.session) {
      l.moving?.();
      l.moving = null;
      this.move(l, [url]);
    } else this.redial(l);
    this.emit();
    return describe(url, true);
  }

  removeAddress(hostId: string, url: string) {
    const l = this.links.get(hostId);
    if (!l || !l.manual.includes(url)) return;
    l.manual = l.manual.filter((u) => u !== url);
    if (l.host.kind === "desktop") l.host = { ...l.host, endpoints: l.host.endpoints.filter((e) => endpointUrl(e) !== url) };
    if (l.lastUrl === url) l.lastUrl = "";
    l.moving?.();
    this.persist();
    if (l.session?.url === url) l.session.close();
    else if (l.dialing) {
      l.abort?.();
      this.redial(l);
    }
    this.emit();
  }

  setPreferTailscale(on: boolean) {
    if (!!this.creds.prefer_tailscale === on) return;
    this.creds = { ...this.creds, prefer_tailscale: on };
    this.persist();
    for (const l of this.links.values()) {
      if (on) this.upgrade(l);
      else l.moving?.();
    }
    this.emit();
  }

  // ---------- liveness ----------

  private watch() {
    const now = Date.now();
    const gap = now - this.watched;
    this.watched = now;
    // Timers stood still: the app was suspended.
    if (gap > Math.max(this.t.watch * 5, 15000)) return this.resume();
    this.reconsider(now - this.t.settingsRetry);
    for (const l of this.links.values()) {
      const s = l.session;
      if (!s) continue;
      if (s.heard !== undefined) {
        const quick = s.features.includes("liveness");
        const stalled = quick && !!s.waiting && now - Math.max(s.waiting, s.heard) >= this.t.stall;
        const quiet = (quick ? this.t.ping : this.t.ping * 3) * (this.away ? this.t.awayFactor : 1);
        if (stalled || now - s.heard >= quiet) this.probe(l, false, false);
      }
      if (now >= l.moveAt && !this.away) this.upgrade(l);
    }
  }

  private probe(l: Link, urgent: boolean, resync: boolean) {
    const s = l.session;
    if (!s || ((l.probing === s || l.holding) && !urgent)) return;
    l.holding?.();
    l.probing = s;
    const asked = Date.now();
    const quick = s.features.includes("liveness");
    // Older hosts queue requests, so a busy one gets more slack.
    const limit = quick ? (urgent ? this.t.pingTimeout * 0.6 : this.t.pingTimeout) : urgent ? this.t.pingTimeout : this.t.pingTimeout * 4;
    const probed = () => {
      if (l.probing === s) l.probing = null;
    };
    s.call("ping", {}, undefined, limit).then(
      () => {
        probed();
        if (resync && l.session === s) this.catchUp(l);
      },
      (e) => {
        probed();
        if (e instanceof RpcError && e.code !== "unavailable") return;
        // Anything that arrived meanwhile proves the socket works.
        if (s.heard !== undefined && s.heard > asked) return;
        if (l.session === s && this.transferring(s)) return this.outwait(l, s, asked, resync);
        s.close();
      },
    );
  }

  private catchUp(l: Link) {
    for (const other of this.links.values()) {
      if (other === l || other.via === l.host.id) {
        void this.loadCaptains(other).catch(() => {});
        if (this.chat?.hostId === other.host.id) void this.syncChat();
      }
    }
  }

  /** Whether silence on this session may be one large frame still arriving. */
  private transferring(s: Session) {
    const first = this.bulk.get(s)?.[0];
    return !!first && s.heard !== undefined && Date.now() - Math.max(s.heard, first.at) < this.t.transfer;
  }

  /**
   * A ping went unanswered behind a possibly large reply. A second connection
   * tells a slow transfer from a dead path: if the same address still answers,
   * wait for the frame; if only another does, move there; if none does, give up.
   */
  private outwait(l: Link, s: Session, asked: number, resync: boolean) {
    if (l.holding) return;
    let over = false;
    let patient = false;
    let abort = () => {};
    const began = Date.now();
    const end = () => {
      over = true;
      clearInterval(timer);
      abort();
      if (l.holding === end) l.holding = null;
    };
    /** True once there is nothing left to wait for. */
    const settled = () => {
      if (over) return true;
      if (l.session !== s || !this.running) end();
      else if ((s.heard ?? 0) > asked) {
        end();
        if (resync) this.catchUp(l);
      } else if (patient ? !this.transferring(s) : Date.now() - began >= this.t.pingTimeout * 1.5) {
        end();
        s.close();
      }
      return over;
    };
    const timer = setInterval(settled, Math.min(this.t.watch, 500));
    l.holding = end;
    const urls = [s.url, ...this.order(l).urls.filter((u) => u !== s.url)];
    // The current address shares its path with the transfer, so it gets a longer lead.
    this.race(l, urls, (fn) => (abort = fn), 1, this.t.headStart * 2).then(
      (side) => {
        abort = () => {};
        if (settled()) return side.close();
        if (side.url === s.url) {
          side.close();
          patient = true;
          return void settled();
        }
        end();
        l.moving?.();
        l.moving = null;
        this.swap(l, s, side);
      },
      () => {
        abort = () => {};
        if (settled()) return;
        end();
        s.close();
      },
    );
  }

  // ---------- connections ----------

  private addLink(host: Host): Link {
    const l: Link = { host, session: null, via: null, through: null, dialing: false, failed: false, error: "", attempt: 0, timer: null, lastUrl: "", captains: [], listed: null, settings: "unknown", offers: new Set(), manual: manualOf(this.creds, host), abort: null, again: false, probing: null, holding: null, moving: null, moveAt: 0 };
    this.links.set(host.id, l);
    return l;
  }

  private race(l: Link, urls: string[], bind: (abort: () => void) => void, head = 0, headStart = this.t.headStart) {
    const creds = this.creds;
    const host = l.host;
    const dial: Dialer = this.o.dial ?? ((h, url, c, gate) => connect({ url, gate, identity: c.identity, deviceSeed: unb64(c.seed), random: this.o.random, socket: this.o.socket, auth: authFor(h, c) }));
    return dialAny(urls, (url, gate) => dial(host, url, creds, gate), { bind, head, stagger: this.t.stagger, headStart });
  }

  private order(l: Link) {
    const order = dialOrder(l.host.endpoints, l.manual, l.lastUrl, !!this.creds.prefer_tailscale);
    return this.o.altPort && l.host.kind === "desktop" ? withAltPort(order, this.o.altPort) : order;
  }

  private halt(l: Link) {
    l.again = false;
    l.abort?.();
    l.moving?.();
    l.holding?.();
  }

  /** Dial now, or right after the attempt under way. */
  private redial(l: Link) {
    l.attempt = 0;
    if (l.dialing) l.again = true;
    else void this.dial(l);
  }

  /** With Tailscale preferred, look for a way off the local network. */
  private upgrade(l: Link) {
    l.moveAt = Date.now() + this.t.relayRetry;
    if (!this.creds.prefer_tailscale || !l.session || overTailscale(l.session.url)) return;
    const { urls, head } = this.order(l);
    if (head) this.move(l, urls.slice(0, head));
  }

  /** Connect over one of `urls` before letting go of the current session. */
  private move(l: Link, urls: string[]) {
    const old = l.session;
    if (!this.running || !old || l.moving || urls.includes(old.url)) return;
    let mine: (() => void) | null = null;
    const over = () => {
      const current = l.moving === mine;
      if (current) l.moving = null;
      return current;
    };
    this.race(l, urls, (abort) => (l.moving = mine = abort)).then(
      (s) => {
        if (!over() || !this.running || this.links.get(l.host.id) !== l || l.session !== old) return s.close();
        this.swap(l, old, s);
      },
      () => void over(),
    );
  }

  /** Subscriptions stay behind on the old session. `attach` renews them, relayed ones included. */
  private swap(l: Link, old: Session, s: Session) {
    l.holding?.();
    if (this.chat?.hostId === l.host.id || (this.chat && this.links.get(this.chat.hostId)?.via === l.host.id)) this.markStale();
    this.attach(l, s);
    old.close();
  }

  private async dial(l: Link) {
    if (!this.running || l.dialing || l.session) return;
    if (l.timer) clearTimeout(l.timer);
    l.timer = null;
    l.dialing = true;
    l.again = false;
    const { urls, head } = this.order(l);
    try {
      const s = await this.race(l, urls, (abort) => (l.abort = abort), head);
      l.dialing = false;
      l.abort = null;
      if (!this.running || this.links.get(l.host.id) !== l) return s.close();
      this.attach(l, s);
    } catch (err) {
      l.dialing = false;
      l.abort = null;
      if (!this.running || this.links.get(l.host.id) !== l) return;
      if (l.host.kind === "desktop" && err instanceof ConnectError && err.kind === "denied" && err.authenticated && err.code === "revoked") {
        this.stop();
        this.docs.clear();
        this.settings.clear();
        this.usage.wipe();
        await this.o.store.clear().catch(() => {});
        this.o.onRevoked?.(err.message);
        return;
      }
      if (l.again) return void this.dial(l);
      l.failed = true;
      l.error = unreachableText(err, urls, this.network);
      this.reroute(l);
      const wait = l.via ? Math.max(this.t.relayRetry, this.retryIn(l.attempt)) : this.retryIn(l.attempt);
      l.attempt++;
      // In the background a relayed host isn't worth more direct attempts.
      if (urls.length && !(this.away && l.via)) l.timer = setTimeout(() => void this.dial(l), wait);
      this.emit();
    }
  }

  private attach(l: Link, s: Session) {
    const before = l.session ? null : this.routeTo(l);
    l.moveAt = Date.now() + this.t.relayRetry;
    if (before && this.chat?.hostId === l.host.id) before.session.call("captain.close", { captain_id: this.chat.captainId }, before.relay).catch(() => {});
    l.session = s;
    l.via = l.through = null;
    l.failed = false;
    l.error = "";
    l.attempt = 0;
    l.lastUrl = s.url;
    l.settings = s.features.includes("settings") ? "supported" : "unsupported";
    if (l.host.kind === "desktop") {
      l.host = this.remember(l, s.host, s.url);
      this.creds = { ...this.creds, device_name: s.device.name || this.creds.device_name };
      this.usage.learn(s.features.includes("usage") ? "supported" : "unsupported");
      this.usage.reconnected();
    }
    s.onClose(() => this.detach(l, s));
    this.learn(l, s.hosts);
    s.onEvent((p) => this.onPush(l, p));
    this.persist();
    void this.loadCaptains(l).catch(() => {});
    if (this.chat?.hostId === l.host.id) void this.syncChat();
    this.emit();
  }

  private detach(l: Link, s: Session) {
    if (l.session !== s) return;
    l.session = null;
    l.failed = true;
    l.error = "Connection lost.";
    l.offers.clear();
    l.moving?.();
    l.holding?.();
    if (!this.running) return;
    this.reroute(l);
    for (const other of this.links.values()) {
      if (other.via !== l.host.id) continue;
      this.reroute(other);
      // Direct retries rest while a host is relayed in the background.
      if (!other.via && !other.timer && !other.dialing && this.order(other).urls.length) other.timer = setTimeout(() => void this.dial(other), this.retryIn(other.attempt));
    }
    // The first retry comes quickly; later ones back off.
    const wait = this.retryIn(l.attempt++);
    l.timer = setTimeout(() => void this.dial(l), l.attempt === 1 ? wait / 4 : wait);
    this.emit();
  }

  private drop(l: Link) {
    if (l.timer) clearTimeout(l.timer);
    l.timer = null;
    this.halt(l);
    this.links.delete(l.host.id);
    const s = l.session;
    l.session = null;
    l.via = l.through = null;
    s?.close();
    if (this.chat?.hostId === l.host.id) {
      this.closeMember();
      this.markStale();
      this.setChat({ phase: "error", error: "This host was removed from your desktop." });
    }
  }

  /** Only the desktop's directory counts. Whatever it leaves out is dropped. */
  /** The desktop's addresses, keeping ones it listed before. The user's own stay separate. */
  private remember(l: Link, now: Host, url: string): Host {
    const alt = this.o.altPort;
    const mine = alt ? [...l.manual, ...l.manual.map((u) => onPort(u, alt))] : l.manual;
    const own = (e: string) => !mine.includes(endpointUrl(e) ?? "");
    const listed = now.endpoints.filter(own);
    return withEndpoint({ ...now, endpoints: listed, kind: "desktop", key: l.host.key }, own(url) ? url : "", l.host.endpoints.filter(own));
  }

  private learn(from: Link, hosts: Host[]) {
    if (from.host.kind !== "desktop") return;
    // The desktop's own entry gains its Tailscale address when that comes up later.
    const self = hosts.find((h) => h.id === from.host.id && h.kind === "desktop" && h.key === from.host.key);
    if (self && from.session) {
      const before = from.host.endpoints.join(" ");
      from.host = this.remember(from, { ...from.host, endpoints: self.endpoints }, from.session.url);
      if (from.host.endpoints.join(" ") !== before) this.upgrade(from);
    }
    const listed = servers(hosts, from.host.id);
    from.offers = new Set(listed.filter((h) => h.relay).map((h) => h.id));
    const byId = new Map(listed.map((h) => [h.id, h]));
    for (const [id, l] of [...this.links]) if (l !== from && byId.get(id)?.key !== l.host.key) this.drop(l);
    for (const h of listed) {
      const known = this.links.get(h.id);
      if (!known) {
        void this.dial(this.addLink(h));
        continue;
      }
      const moved = h.endpoints.join(" ") !== known.host.endpoints.join(" ");
      known.host = h;
      if (moved) {
        known.lastUrl = "";
        if (known.session) this.upgrade(known);
        else this.redial(known);
      }
    }
    for (const l of this.links.values()) if (!l.session && l.failed) this.reroute(l);
    this.persist();
  }

  private reroute(l: Link) {
    if (l.session) return;
    let via: string | null = null;
    let through: Session | null = null;
    if (l.host.kind === "server") {
      for (const g of this.links.values()) {
        if (g.session && g.host.kind === "desktop" && g.offers.has(l.host.id)) {
          via = g.host.id;
          through = g.session;
          if (via === l.via) break;
        }
      }
    }
    // The same desktop over a new session follows nothing yet.
    const changed = via !== l.via || through !== l.through;
    l.via = via;
    l.through = through;
    // A relay says nothing about the server's version. An old desktop can't pass these on, though.
    if (changed && through) l.settings = !through.features.includes("settings") ? "unsupported" : l.settings === "unsupported" ? "unknown" : l.settings;
    if (changed && via) void this.loadCaptains(l).catch(() => {});
    // Direct retries rest while relayed in the background.
    if (this.chat?.hostId === l.host.id && (changed || !via)) {
      if (via) void this.syncChat();
      else this.markStale();
    }
  }

  private routeTo(l: Link | undefined): Route | null {
    if (!l) return null;
    if (l.session) return { session: l.session };
    const g = l.via ? this.links.get(l.via) : undefined;
    return g?.session ? { session: g.session, relay: l.host.id } : null;
  }

  private call<M extends Method>(hostId: string, method: M, params: Methods[M][0], timeoutMs?: number): Promise<Methods[M][1]> {
    const r = this.routeTo(this.links.get(hostId));
    if (!r) return Promise.reject(new RpcError("unavailable", "Not connected. Try again in a moment.", true));
    return this.ask(r, method, params, timeoutMs);
  }

  private ask<M extends Method>(r: Route, method: M, params: Methods[M][0], timeoutMs?: number): Promise<Methods[M][1]> {
    const s = r.session;
    if (!BULKY.has(method)) return s.call(method, params, r.relay, timeoutMs);
    const mine = { at: Date.now() };
    this.bulk.set(s, [...(this.bulk.get(s) ?? []), mine]);
    // Outlasts the liveness check, which decides whether to give up.
    const limit = Math.max(timeoutMs ?? 30000, this.t.transfer + this.t.pingTimeout * 2);
    return s.call(method, params, r.relay, limit).finally(() => {
      const rest = (this.bulk.get(s) ?? []).filter((b) => b !== mine);
      if (rest.length) this.bulk.set(s, rest);
      else this.bulk.delete(s);
    });
  }

  private async loadCaptains(l: Link) {
    const r = await this.call(l.host.id, "captains.list", {});
    this.listed(l, norm.captains(norm.obj(r).captains));
  }

  private onPush(from: Link, p: Push) {
    let l = from;
    if (p.host && p.host !== from.host.id) {
      const target = this.links.get(p.host);
      if (!target || target.via !== from.host.id) return;
      l = target;
    }
    const d = norm.obj(p.data);
    if (p.event === "captains.changed") {
      return this.listed(l, norm.captains(d.captains));
    }
    if (p.event === "hosts.changed") {
      if (l === from && Array.isArray(d.hosts)) this.learn(l, norm.hosts(d.hosts));
      return this.emit();
    }
    if (!this.chat || this.chat.hostId !== l.host.id || d.captain_id !== this.chat.captainId) return;
    if (this.buffered) return void this.buffered.push(p);
    this.applyPush(p);
    this.emit();
  }

  // ---------- chat ----------

  private setChat(patch: Partial<ChatView>) {
    if (!this.chat) return;
    this.chat = { ...this.chat, ...patch };
    if (this.chat.chat) {
      this.cache.delete(this.chat.captainId);
      this.cache.set(this.chat.captainId, this.chat.chat);
      if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
    }
    this.outbox.set(this.chat.captainId, this.chat.pending);
  }

  private markStale() {
    this.sync++;
    this.route = null;
    this.buffered = null;
    if (this.chat) this.setChat({ phase: this.chat.chat ? "stale" : "loading", paging: false });
  }

  open(hostId: string, captainId: string) {
    if (this.chat?.captainId === captainId && this.chat.hostId === hostId) return;
    this.close();
    const cached = this.cache.get(captainId) ?? null;
    this.chat = { hostId, captainId, chat: cached, phase: cached ? "stale" : "loading", error: "", paging: false, pending: this.outbox.get(captainId) ?? [] };
    void this.syncChat();
    this.emit();
  }

  close() {
    if (!this.chat) return;
    this.closeMember();
    if (this.seenTimer) clearTimeout(this.seenTimer);
    if (this.route) this.route.session.call("captain.close", { captain_id: this.chat.captainId }, this.route.relay).catch(() => {});
    this.sync++;
    this.route = null;
    this.buffered = null;
    this.chat = null;
    this.emit();
  }

  private async syncChat(fresh = false) {
    if (!this.chat) return;
    const { hostId, captainId } = this.chat;
    const r = this.routeTo(this.links.get(hostId));
    if (!r) return this.markStale();
    const n = ++this.sync;
    this.route = r;
    this.buffered = [];
    const prev = fresh ? null : this.chat.chat;
    const params: Methods["captain.open"][0] = { captain_id: captainId, limit: PAGE };
    if (prev && prev.cursor !== "") params.cursor = prev.cursor;
    try {
      const snap = norm.snapshot(await this.ask(r, "captain.open", params));
      if (n !== this.sync || !this.chat) return;
      const next = applySnapshot(params.cursor !== undefined ? prev : null, snap);
      if (!next) return void this.syncChat(true);
      this.setChat({ chat: next, phase: "live", error: "", paging: false, pending: settle(this.chat.pending, prev, next) });
      const buffered = this.buffered ?? [];
      this.buffered = null;
      for (const p of buffered) this.applyPush(p);
      this.markSeen(0);
      if (this.member) void this.loadMember();
      // Sends cut off by a dropped connection go again under the same client_id.
      for (const p of this.chat?.pending ?? []) if (p.state === "failed" && p.error === OFFLINE) void this.retrySend(p.client_id);
    } catch (e) {
      if (n !== this.sync) return;
      this.buffered = null;
      const code = e instanceof RpcError ? e.code : "internal";
      if (code === "invalid" && params.cursor !== undefined) return void this.syncChat(true);
      this.setChat({ phase: this.chat?.chat ? "stale" : "error", error: message(e) });
      if (code === "unavailable" || code === "rate_limited" || code === "internal") {
        setTimeout(() => {
          if (n === this.sync && this.running) void this.syncChat();
        }, 3000);
      }
    }
    this.emit();
  }

  private applyPush(p: Push) {
    const prev = this.chat?.chat;
    if (!prev || !this.chat || this.buffered) return;
    const d = norm.obj(p.data);
    if (p.event === "captain.live") {
      this.setChat({ chat: { ...prev, live: norm.live(d.live) } });
    } else if (p.event === "captain.update") {
      const u = norm.update(d);
      const next = applyUpdate(prev, u);
      if (!next) return void this.syncChat(true);
      this.setChat({ chat: next, pending: u.messages ? settle(this.chat.pending, prev, next) : this.chat.pending });
      if (u.reset && u.messages && u.has_more === undefined) void this.syncChat(true);
      if (u.captain) this.settings.follow(u.captain);
      if (u.model) this.settings.followModel(this.chat.captainId, u.model);
      if (u.messages?.length) this.markSeen(800);
    } else if (p.event === "member.update") {
      const m = norm.member(d.member);
      if (!m.id) return;
      this.setChat({ chat: { ...prev, members: upsertMember(prev.members, m) } });
      if (this.member?.memberId === m.id) {
        if (this.member.detail) this.member = { ...this.member, detail: { ...this.member.detail, member: m } };
        this.scheduleMember(400);
      }
    }
  }

  private markSeen(delay: number) {
    if (this.seenTimer) clearTimeout(this.seenTimer);
    const c = this.chat;
    if (!c || this.away) return;
    this.seenTimer = setTimeout(() => {
      this.seenTimer = null;
      if (this.chat?.captainId === c.captainId) this.call(c.hostId, "captain.seen", { captain_id: c.captainId }).catch(() => {});
    }, delay);
  }

  async loadOlder() {
    const c = this.chat;
    if (!c?.chat || c.paging || !c.chat.hasMore || !c.chat.messages.length) return;
    const before = c.chat.messages[0].id;
    this.setChat({ paging: true });
    this.emit();
    try {
      const r = norm.obj(await this.call(c.hostId, "captain.history", { captain_id: c.captainId, before, limit: PAGE }));
      const now = this.chat;
      if (now?.captainId !== c.captainId || !now.chat) return;
      if (now.chat.messages[0]?.id === before) this.setChat({ chat: prependHistory(now.chat, norm.messages(r.messages), r.has_more === true), paging: false });
      else this.setChat({ paging: false });
    } catch (e) {
      if (this.chat?.captainId === c.captainId) {
        this.setChat({ paging: false });
        if (e instanceof RpcError && e.code === "not_found") void this.syncChat(true);
      }
    }
    this.emit();
  }

  private patchSend(captainId: string, id: string, patch: Partial<PendingSend> | null) {
    const list = this.outbox.get(captainId) ?? [];
    const next = patch ? list.map((p) => (p.client_id === id ? { ...p, ...patch } : p)) : list.filter((p) => p.client_id !== id);
    this.outbox.set(captainId, next);
    if (this.chat?.captainId === captainId) {
      this.setChat({ pending: next });
      this.emit();
    }
  }

  async send(text: string) {
    const body = text.trim().slice(0, 20000);
    if (!this.chat || !body) return;
    const p: PendingSend = { client_id: b64(this.o.random(16)), text: body, at: Date.now(), state: "sending" };
    this.setChat({ pending: [...this.chat.pending, p] });
    this.emit();
    await this.deliver(this.chat.hostId, this.chat.captainId, p);
  }

  async retrySend(id: string) {
    const c = this.chat;
    const p = c?.pending.find((x) => x.client_id === id);
    if (!c || !p || p.state !== "failed") return;
    if (p.error === DROPPED) {
      // The host remembers the old client_id as already accepted.
      this.patchSend(c.captainId, id, null);
      return this.send(p.text);
    }
    this.patchSend(c.captainId, id, { state: "sending", error: undefined });
    await this.deliver(c.hostId, c.captainId, p);
  }

  dropSend(id: string) {
    if (this.chat) this.patchSend(this.chat.captainId, id, null);
  }

  private async deliver(hostId: string, captainId: string, p: PendingSend) {
    try {
      const r = norm.obj(await this.call(hostId, "captain.send", { captain_id: captainId, text: p.text, client_id: p.client_id }));
      this.patchSend(captainId, p.client_id, { state: r.queued === true ? "queued" : "sent" });
      this.acted({ kind: "send", hostId, captainId, text: p.text });
      // If the host rewrote the text, don't leave a ghost behind.
      if (r.queued !== true) {
        const t = setTimeout(() => this.patchSend(captainId, p.client_id, null), 4000);
        (t as any).unref?.();
      }
    } catch (e) {
      // A host that answered and refused won't take it later by itself, so show why.
      const relayed = !!this.routeTo(this.links.get(hostId))?.relay;
      const offline = e instanceof RpcError && e.code === "unavailable" && (e.transport || relayed);
      this.patchSend(captainId, p.client_id, { state: "failed", error: offline ? OFFLINE : message(e) });
      // A timeout on a live connection: check the socket, and resend once it's known good.
      if (e instanceof RpcError && e.transport && this.routeTo(this.links.get(hostId))) for (const l of this.links.values()) this.probe(l, true, true);
    }
  }

  private async act<M extends Method>(method: M, params: Omit<Methods[M][0], "captain_id">) {
    const c = this.chat;
    if (!c) throw new RpcError("unavailable", "No captain is open.");
    try {
      await this.call(c.hostId, method, { captain_id: c.captainId, ...params } as Methods[M][0]);
    } catch (e) {
      // Already settled elsewhere: treat as done and catch up.
      if (!(e instanceof RpcError && e.code === "conflict")) throw e;
      if (this.chat?.captainId === c.captainId) void this.syncChat();
    }
  }

  async stopWork(memberId?: string) {
    const captainId = this.chat?.captainId;
    const hostId = this.chat?.hostId ?? "";
    const queued = this.chat?.pending.filter((p) => p.state === "queued") ?? [];
    // Before the call: the list may change ahead of its reply.
    if (!memberId && captainId) this.acted({ kind: "stop", hostId, captainId });
    await this.act("captain.stop", memberId ? { member_id: memberId } : {});
    if (memberId && this.member?.memberId === memberId) this.scheduleMember(200);
    // Stopping the captain drops what was queued on the host. Keep it here to resend or discard.
    if (!memberId && captainId) for (const p of queued) this.patchSend(captainId, p.client_id, { state: "failed", error: DROPPED });
  }

  async approve(id: string, allow: boolean) {
    const captainId = this.chat?.captainId;
    const hostId = this.chat?.hostId ?? "";
    if (allow && this.chat?.chat?.approvals.find((a) => a.id === id)?.desktop_only) throw new RpcError("forbidden", REVIEW_ON_DESKTOP);
    try {
      await this.act("captain.approve", { approval_id: id, allow });
    } catch (e) {
      // The host may now consider it desktop-only. Fetch that.
      if (e instanceof RpcError && e.code === "forbidden" && this.chat?.captainId === captainId) void this.syncChat();
      throw e;
    }
    if (captainId) this.acted({ kind: "approve", hostId, captainId });
    const chat = this.chat?.chat;
    if (chat && this.chat?.captainId === captainId) {
      this.setChat({ chat: { ...chat, approvals: chat.approvals.filter((a) => a.id !== id) } });
      this.emit();
    }
  }

  async choose(id: string, answers: string[]) {
    const c = this.chat;
    await this.act("captain.choose", { choice_id: id, answers });
    if (c) this.acted({ kind: "answer", hostId: c.hostId, captainId: c.captainId, text: answers.join("\n") });
    const chat = this.chat?.chat;
    if (chat?.choice?.id === id) {
      this.setChat({ chat: { ...chat, choice: null } });
      this.emit();
    }
  }

  // ---------- settings ----------

  /**
   * Gives relayed hosts taken for too old another chance. Servers get updated,
   * and a host that can't be relayed for a moment refuses the same way.
   */
  private reconsider(before = Infinity) {
    let any = false;
    for (const l of this.links.values()) {
      if (l.session || l.settings !== "unsupported" || !l.through?.features.includes("settings")) continue;
      if ((l.refusedAt ?? 0) > before) continue;
      l.settings = "unknown";
      l.refusedAt = undefined;
      any = true;
    }
    if (any) this.emit();
  }

  private followLooks(list: Captain[]) {
    for (const c of list) {
      this.settings.follow(c);
      this.relook(c);
    }
  }

  /** Carries a new name or look into the open and cached chats. */
  private relook(c: Captain) {
    const held = this.chat?.captainId === c.id ? this.chat.chat : this.cache.get(c.id);
    if (!held || sameLook(held.captain, c)) return;
    const next = { ...held, captain: withLook(held.captain, c) };
    if (this.chat?.captainId === c.id) this.setChat({ chat: next });
    else this.cache.set(c.id, next);
  }

  /** Applies what a settings call answered, ahead of the host's own push. */
  private adopt(hostId: string, c: Captain, created: boolean) {
    const l = this.links.get(hostId);
    if (!l) return;
    const held = l.captains.find((x) => x.id === c.id);
    if (!held) {
      if (!created) return;
      l.captains = [...l.captains, c];
      this.loaded = true;
      return this.emit();
    }
    if (sameLook(held, c)) return;
    l.captains = l.captains.map((x) => (x === held ? withLook(x, c) : x));
    this.relook(c);
    this.emit();
  }

  // ---------- model ----------

  private catalogs = new Map<string, ModelGroup[]>();

  heldModels() {
    return this.chat ? this.catalogs.get(this.chat.hostId) : undefined;
  }

  async models(): Promise<ModelGroup[]> {
    const c = this.chat;
    if (!c) throw new RpcError("unavailable", "No captain is open.");
    try {
      const { groups } = norm.modelList(await this.call(c.hostId, "captain.models", { captain_id: c.captainId }, 30000));
      this.catalogs.set(c.hostId, groups);
      return groups;
    } catch (e) {
      // A host that refuses the method doesn't offer this.
      if (e instanceof RpcError && e.code === "forbidden" && this.chat?.captainId === c.captainId && this.chat.chat?.model) {
        const { model: _, ...rest } = this.chat.chat;
        this.setChat({ chat: rest });
        this.emit();
      }
      throw e;
    }
  }

  async setModel(change: ModelChange): Promise<ModelSettings> {
    const c = this.chat;
    if (!c) throw new RpcError("unavailable", "No captain is open.");
    const params: Methods["captain.set_model"][0] = { captain_id: c.captainId, model: change.model };
    if (change.effort) params.effort = change.effort;
    if (change.context_window) params.context_window = change.context_window;
    const now = norm.modelSettings(await this.call(c.hostId, "captain.set_model", params));
    if (!now?.model) throw new RpcError("internal", "The captain's model was not saved.");
    this.settings.followModel(c.captainId, now);
    this.remodel(c.hostId, c.captainId, now);
    return now;
  }

  private remodel(hostId: string, id: string, now: ModelSettings) {
    const same = (m?: ModelSettings) => m?.model === now.model && m.effort === now.effort && m.context_window === now.context_window && m.provider === now.provider;
    if (this.chat?.captainId === id) {
      if (this.chat.hostId !== hostId || !this.chat.chat || same(this.chat.chat.model)) return;
      this.setChat({ chat: { ...this.chat.chat, model: now } });
      this.emit();
    } else {
      const held = this.cache.get(id);
      if (held?.model && !same(held.model)) this.cache.set(id, { ...held, model: now });
    }
  }

  // ---------- images ----------

  private imageKey(ref: ImageRef, full: boolean) {
    return JSON.stringify([this.chat?.hostId, this.chat?.captainId, ref.member_id ?? "", ref.id, full]);
  }

  heldImage(ref: ImageRef, full = false) {
    return this.chat ? this.pictures.peek(this.imageKey(ref, full)) : undefined;
  }

  async image(ref: ImageRef, full = false): Promise<Picture> {
    const c = this.chat;
    if (!c) throw new RpcError("unavailable", "No captain is open.");
    const params: Methods["captain.image"][0] = { captain_id: c.captainId, image_id: ref.id };
    if (ref.member_id) params.member_id = ref.member_id;
    if (full) params.size = "full";
    return this.pictures.get(this.imageKey(ref, full), async () => {
      const d = norm.imageData(await this.call(c.hostId, "captain.image", params, 30000));
      if (!d) throw new RpcError("internal", "This image can't be shown.");
      return d;
    });
  }

  // ---------- documents ----------

  private docKey(ref: DocRef) {
    return JSON.stringify([this.chat?.hostId, this.chat?.captainId, ref.member_id ?? "", ref.id]);
  }

  heldDoc(ref: DocRef) {
    return this.chat ? this.docs.peek(this.docKey(ref)) : undefined;
  }

  async doc(ref: DocRef): Promise<DocData> {
    const c = this.chat;
    if (!c) throw new RpcError("unavailable", "No captain is open.", true);
    const params: Methods["captain.doc"][0] = { captain_id: c.captainId, doc_id: ref.id };
    if (ref.member_id) params.member_id = ref.member_id;
    return this.docs.get(this.docKey(ref), async () => {
      const d = norm.docData(await this.call(c.hostId, "captain.doc", params, 30000), ref.id);
      if (!d) throw new RpcError("internal", "This file can't be shown.");
      return d;
    });
  }

  // ---------- usage ----------

  /** Only the paired desktop itself serves usage, never through a relay. */
  private desktop(): Session | null {
    for (const l of this.links.values()) if (l.host.kind === "desktop") return l.session;
    return null;
  }

  private async askUsage<M extends "usage.accounts" | "usage.history", T>(method: M, params: Methods[M][0], read: (v: unknown) => T | null): Promise<T> {
    const s = this.desktop();
    if (!s) throw new RpcError("unavailable", "Not connected. Try again in a moment.", true);
    const old = () => new RpcError("forbidden", "Update TwanAgent on your computer to see usage.");
    if (!s.features.includes("usage")) throw old();
    let raw: unknown;
    try {
      raw = await this.ask({ session: s }, method, params, USAGE_WAIT);
    } catch (e) {
      if (!(e instanceof RpcError) || e.code !== "forbidden") throw e;
      const was: UsageSupport = this.usage.support;
      if (this.desktop() === s && was !== "unsupported") {
        this.usage.learn("unsupported");
        this.emit();
      }
      throw old();
    }
    const out = read(raw);
    if (!out) throw new RpcError("internal", "Your computer sent usage this app can't read.");
    return out;
  }

  usageAccounts(refresh = false): Promise<UsageAccounts> {
    return this.askUsage("usage.accounts", refresh ? { refresh: true } : {}, usageAccounts);
  }

  usageHistory(refresh = false, offset = utcOffset()): Promise<UsageHistory> {
    return this.askUsage("usage.history", { ...(refresh ? { refresh: true } : {}), utc_offset_minutes: offset }, usageHistory);
  }

  // ---------- member ----------

  openMember(memberId: string) {
    this.closeMember();
    this.member = { memberId, detail: null, error: "" };
    this.emit();
    void this.loadMember();
  }

  closeMember() {
    if (this.memberTimer) clearTimeout(this.memberTimer);
    this.memberTimer = null;
    if (this.member) {
      this.member = null;
      this.emit();
    }
  }

  private scheduleMember(ms: number) {
    if (this.memberTimer) clearTimeout(this.memberTimer);
    if (this.away) return;
    this.memberTimer = setTimeout(() => void this.loadMember(), ms);
  }

  /** The protocol has no live stream per member, so an open, active member is polled. */
  private async loadMember() {
    const c = this.chat;
    const id = this.member?.memberId;
    if (!c || !id) return;
    try {
      const detail = norm.memberDetail(await this.call(c.hostId, "member.open", { captain_id: c.captainId, member_id: id }));
      if (this.member?.memberId !== id || this.chat?.captainId !== c.captainId) return;
      this.member = { memberId: id, detail, error: "" };
      if (detail.live.running || detail.member.status === "working" || detail.member.status === "queued") this.scheduleMember(this.t.memberPoll);
    } catch (e) {
      if (this.member?.memberId !== id) return;
      this.member = { ...this.member, error: message(e) };
      if (this.member.detail && this.route) this.scheduleMember(this.t.memberPoll * 2);
    }
    this.emit();
  }

  async leave(): Promise<boolean> {
    const links = [...this.links.values()].filter((l) => l.session).sort((a, b) => Number(b.host.kind === "desktop") - Number(a.host.kind === "desktop"));
    let told = false;
    for (const l of links) {
      try {
        await l.session!.call("device.leave", {}, undefined, 5000);
        told = true;
        break;
      } catch {}
    }
    this.stop();
    this.pictures.clear();
    this.docs.clear();
    this.settings.clear();
    this.usage.wipe();
    await this.o.store.clear();
    return told;
  }
}

const sameLook = (a: Captain, b: Captain) => a.name === b.name && a.color === b.color && a.color_id === b.color_id && a.seed === b.seed;
const withLook = (a: Captain, b: Captain): Captain => ({ ...a, name: b.name, color: b.color, color_id: b.color_id, seed: b.seed });

export const OFFLINE = "Waiting for connection";
export const DROPPED = "Not sent: the captain was stopped";

/**
 * Drops local echoes once the host shows them. The host joins queued messages
 * with blank lines into one, and may rewrite parts of the text.
 */
export function settle(pending: PendingSend[], prev: ChatState | null, next: ChatState): PendingSend[] {
  if (!pending.length) return pending;
  const old = new Set(prev?.messages.map((m) => m.id));
  const fresh = next.messages.filter((m) => m.role === "user" && !old.has(m.id)).map((m) => m.text.trim());
  // An answer picked from a question folds into that question's card.
  const answered = (m: (typeof next.messages)[number]) => (m.feed?.kind === "captain" && m.feed.ask?.picked.length ? m.feed.ask.picked.join("\n") : "");
  const before = new Set(prev?.messages.filter((m) => answered(m)).map((m) => m.id));
  for (const m of next.messages) if (answered(m) && !before.has(m.id)) fresh.push(answered(m));
  const done = new Set<string>();
  const waiting = (p: PendingSend) => !done.has(p.client_id) && (p.state === "queued" || p.state === "sending");
  const rest = fresh.filter((text) => {
    const same = pending.find((p) => !done.has(p.client_id) && p.text === text);
    if (same) done.add(same.client_id);
    return !same;
  });
  for (const text of rest) {
    const framed = `\n\n${text}\n\n`;
    const parts = pending.filter((p) => waiting(p) && framed.includes(`\n\n${p.text}\n\n`));
    if (parts.length) parts.forEach((p) => done.add(p.client_id));
    else {
      // Rewritten on the host. Everything queued goes out together.
      const queued = pending.filter((p) => !done.has(p.client_id) && p.state === "queued");
      const sent = pending.find((p) => !done.has(p.client_id) && p.state === "sent");
      for (const p of sent ? [sent] : queued) done.add(p.client_id);
    }
  }
  return done.size ? pending.filter((p) => !done.has(p.client_id)) : pending;
}
