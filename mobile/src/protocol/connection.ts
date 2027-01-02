// One authenticated, encrypted WebSocket session with a host.
import { label } from "./approval.ts";
import { b64, equal, fromUtf8, unb64, utf8 } from "./bytes.ts";
import { agree, Channel, derive, devHs, ephemeralPublic, hostHs, joinCode, joinCommit, openGrant, openHostCert, pairProof, peekHostCert, publicKey, sign, transcript, verify, VERSION, type Random } from "./crypto.ts";
import * as norm from "./normalize.ts";
import type { DeviceGrant, Host, HostCert, HostKind, Method, Methods, Push, Signed } from "./types.ts";

/** The subset of WebSocket this client uses. Browser, React Native, Node, and `ws` all fit. */
export type SocketLike = {
  binaryType: string;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((e: any) => void) | null;
  onmessage: ((e: { data: any }) => void) | null;
  onclose: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
};
export type SocketFactory = (url: string) => SocketLike;

export const defaultSocket: SocketFactory = (url) => new (globalThis as any).WebSocket(url);

export class RpcError extends Error {
  code: string;
  /** Raised locally because the connection failed, not by the host. */
  transport: boolean;
  constructor(code: string, message: string, transport = false) {
    super(message);
    this.code = code;
    this.transport = transport;
  }
}

export type ConnectFailure = "unreachable" | "timeout" | "untrusted" | "wrong_host" | "protocol" | "denied" | "cancelled";

export class ConnectError extends Error {
  kind: ConnectFailure;
  /** Denial code from the host. */
  code: string;
  /** True only for a denial received inside the encrypted channel. */
  authenticated: boolean;
  /** The first encrypted frame had gone out, so a pairing secret may be spent. */
  spent = false;
  constructor(kind: ConnectFailure, message: string, code = "", authenticated = false) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.authenticated = authenticated;
  }
}

export type Auth =
  | { mode: "auth"; grant: Signed; hostId: string; hostKey: string; hostKind: HostKind }
  | { mode: "pair"; secret: string; name: string; platform: string }
  | { mode: "join"; name: string; platform: string; onCode: (ask: JoinAsk) => void; onApproved?: () => void };

/** What the user compares when pairing by address. Nothing here is trusted until they confirm. */
export type JoinAsk = {
  /** Six digits. */
  code: string;
  identity: string;
  identityName: string;
  hostName: string;
  expiresAt: number;
  /** The user saw the same code on both screens. */
  confirm(): void;
};

/** Lets several attempts race, and lets the caller give up. */
export type DialGate = {
  /** Called once the host proved itself. False abandons this attempt before anything is sent. */
  claim?(): boolean;
  /** Receives a function that abandons the attempt. */
  bind?(abort: () => void): void;
};

export type ConnectOptions = {
  url: string;
  /** Ignored when joining by address. */
  identity: string;
  gate?: DialGate;
  deviceSeed: Uint8Array;
  auth: Auth;
  random: Random;
  socket?: SocketFactory;
  /** Time allowed to open the socket and receive the challenge. */
  timeoutMs?: number;
  /** Time allowed for `ready` after the first encrypted frame. */
  readyTimeoutMs?: number;
};

/** What the connection manager needs from a session. The demo backend implements it too. */
export interface Session {
  readonly host: Host;
  readonly hosts: Host[];
  readonly features: string[];
  readonly grant: Signed;
  readonly device: DeviceGrant;
  readonly url: string;
  readonly closed: boolean;
  call<M extends Method>(method: M, params: Methods[M][0], host?: string, timeoutMs?: number): Promise<Methods[M][1]>;
  onEvent(fn: (push: Push) => void): void;
  onClose(fn: () => void): void;
  close(): void;
  /** When the last frame arrived. */
  readonly heard?: number;
  /** When the oldest unanswered request went out, or 0. */
  readonly waiting?: number;
}

function toBytes(data: any): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// React Native wants a plain ArrayBuffer of exactly the frame's size.
const toWire = (b: Uint8Array) => {
  const out = new Uint8Array(b.length);
  out.set(b);
  return out.buffer as ArrayBuffer;
};

type Pending = { at: number; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

class Connection implements Session {
  host!: Host;
  hosts: Host[] = [];
  features: string[] = [];
  grant!: Signed;
  device!: DeviceGrant;
  url: string;
  closed = false;
  heard = Date.now();
  private socket: SocketLike;
  private up!: Channel;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private eventFn: ((p: Push) => void) | null = null;
  private early: Push[] = [];
  private closeFns: (() => void)[] = [];

  constructor(socket: SocketLike, url: string) {
    this.socket = socket;
    this.url = url;
  }

  get waiting() {
    return this.pending.values().next().value?.at ?? 0;
  }

  setChannel(up: Channel) {
    this.up = up;
  }

  send(value: unknown) {
    this.socket.send(toWire(this.up.seal(utf8(JSON.stringify(value)))));
  }

  call<M extends Method>(method: M, params: Methods[M][0], host?: string, timeoutMs = 30000): Promise<Methods[M][1]> {
    if (this.closed) return Promise.reject(new RpcError("unavailable", "Not connected."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError("unavailable", "The host took too long to answer.", true));
      }, timeoutMs);
      this.pending.set(id, { at: Date.now(), resolve, reject, timer });
      try {
        this.send(host ? { id, method, params, host } : { id, method, params });
      } catch {
        this.close();
      }
    });
  }

  receive(frame: Record<string, unknown>) {
    this.heard = Date.now();
    if (typeof frame.id === "number") {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      clearTimeout(p.timer);
      if (frame.error) {
        const e = norm.obj(frame.error);
        p.reject(new RpcError(norm.str(e.code) || "internal", norm.str(e.message) || "Something went wrong."));
      } else p.resolve(frame.result ?? {});
    } else if (typeof frame.event === "string") {
      const push: Push = { event: frame.event, data: frame.data, host: norm.str(frame.host) || undefined };
      if (this.eventFn) this.eventFn(push);
      else if (this.early.length < 200) this.early.push(push);
    }
  }

  onEvent(fn: (p: Push) => void) {
    this.eventFn = fn;
    const early = this.early;
    this.early = [];
    for (const p of early) fn(p);
  }

  onClose(fn: () => void) {
    if (this.closed) fn();
    else this.closeFns.push(fn);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket.onmessage = this.socket.onclose = this.socket.onopen = null;
    this.socket.onerror = () => {};
    try {
      this.socket.close();
    } catch {}
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcError("unavailable", "Connection lost.", true));
    }
    this.pending.clear();
    for (const fn of this.closeFns.splice(0)) fn();
  }
}

function denial(frame: Record<string, unknown>, authenticated: boolean) {
  return new ConnectError("denied", norm.str(frame.message) || "The host refused this device.", norm.str(frame.code) || "invalid", authenticated);
}

const shownName = (v: unknown) => label(norm.str(v)).trim().slice(0, 60);
/** The host gives up after two minutes. */
const JOIN_WAIT = 120000;

/** Runs the handshake and resolves once the host says `ready`. */
export function connect(opts: ConnectOptions): Promise<Session> {
  return new Promise((resolve, reject) => {
    const auth = opts.auth;
    let owner = auth.mode === "join" ? new Uint8Array(32) : unb64(opts.identity, 32);
    const devicePub = publicKey(opts.deviceSeed);
    const ephSecret = opts.random(32);
    const cEph = ephemeralPublic(ephSecret);
    const cNonce = opts.random(32);

    let socket: SocketLike;
    try {
      socket = (opts.socket ?? defaultSocket)(opts.url);
    } catch {
      return reject(new ConnectError("unreachable", "Couldn't open a connection."));
    }
    socket.binaryType = "arraybuffer";
    const conn = new Connection(socket, opts.url);
    let phase: "challenge" | "nonce" | "compare" | "ready" | "open" | "failed" = "challenge";
    let down: Channel;
    let cert: HostCert;
    let envelope: unknown;
    let t: Uint8Array;
    let secret: Uint8Array;
    let approved = false;

    let timer = setTimeout(() => fail(new ConnectError("timeout", "The host didn't answer in time.")), opts.timeoutMs ?? 6000);
    const within = (ms: number, e: () => ConnectError) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(e()), ms);
    };
    const awaitReady = () => within(opts.readyTimeoutMs ?? 12000, () => new ConnectError("timeout", "The host didn't finish connecting."));
    const fail = (e: ConnectError) => {
      if (phase === "open") return conn.close();
      if (phase === "failed") return;
      if (phase !== "challenge") e.spent = true;
      phase = "failed";
      clearTimeout(timer);
      conn.close();
      reject(e);
    };
    const protocol = (m: string) => new ConnectError("protocol", m);

    const onChallenge = (data: unknown) => {
      if (typeof data !== "string") throw protocol("Unexpected binary frame.");
      const f = norm.obj(JSON.parse(data));
      if (f.t === "denied") throw denial(f, false);
      if (f.t !== "challenge") throw protocol("Unexpected handshake frame.");
      if (f.v !== VERSION) throw new ConnectError("denied", "This host speaks another protocol version.", "unsupported");
      const opened = auth.mode === "join" ? peekHostCert(f.cert) : openHostCert(f.cert, owner);
      if (!opened) throw new ConnectError("untrusted", auth.mode === "join" ? "This host sent an invalid certificate." : "This host isn't signed by your identity.");
      cert = opened.cert;
      envelope = f.cert;
      const sEph = unb64(f.eph, 32);
      t = transcript(cEph, cNonce, sEph, unb64(f.nonce, 32), opened.raw);
      if (!verify(unb64(cert.key, 32), hostHs(t), f.sig)) throw new ConnectError("untrusted", "The host couldn't prove its identity.");
      if (auth.mode === "auth") {
        if (cert.host_id !== auth.hostId || cert.kind !== auth.hostKind) throw new ConnectError("wrong_host", "A different host answered at this address.");
        // A valid signature isn't enough: a released host's old certificate stays signed.
        if (!auth.hostKey || cert.key !== auth.hostKey) throw new ConnectError("untrusted", "This host's key doesn't match the one your desktop listed.");
      } else if (cert.kind !== "desktop") throw new ConnectError("wrong_host", "Pairing only works with TwanAgent on your computer.");
      const keys = derive(agree(ephSecret, sEph), t);
      ephSecret.fill(0);
      if (opts.gate?.claim && !opts.gate.claim()) return fail(new ConnectError("cancelled", "Another address answered first."));
      conn.setChannel(new Channel(keys.c2s));
      down = new Channel(keys.s2c);
      const sig = sign(opts.deviceSeed, devHs(t));
      phase = "ready";
      awaitReady();
      if (auth.mode === "auth") conn.send({ t: "auth", grant: auth.grant, sig });
      else if (auth.mode === "join") {
        secret = opts.random(32);
        phase = "nonce";
        conn.send({ t: "join", key: b64(devicePub), name: auth.name, platform: auth.platform, commit: b64(joinCommit(t, devicePub, secret)), sig });
      } else {
        const proof = b64(pairProof(unb64(auth.secret), t, devicePub));
        conn.send({ t: "pair", key: b64(devicePub), name: auth.name, platform: auth.platform, proof, sig });
      }
    };

    const onNonce = (f: Record<string, unknown>) => {
      if (auth.mode !== "join") throw protocol("Unexpected frame.");
      if (f.t === "denied") throw denial(f, true);
      if (f.t !== "join_nonce") throw protocol("Expected a pairing nonce.");
      owner = unb64(f.identity, 32);
      if (!openHostCert(envelope, owner)) throw new ConnectError("untrusted", "This host's certificate doesn't match its identity.");
      const code = joinCode(t, owner, unb64(cert.key, 32), devicePub, secret, unb64(f.nonce, 32));
      conn.send({ t: "join_reveal", nonce: b64(secret) });
      secret.fill(0);
      phase = "compare";
      // Clocks may differ, so the host's deadline only shortens a sensible wait.
      const said = norm.num(f.expires_at) - Date.now();
      const wait = said > 5000 && said < JOIN_WAIT ? said : JOIN_WAIT;
      within(wait + 5000, () => new ConnectError("denied", "Pairing took too long. Try again.", "expired", true));
      auth.onCode({
        code,
        identity: b64(owner),
        identityName: shownName(f.identity_name),
        hostName: shownName(cert.name),
        expiresAt: Date.now() + wait,
        confirm: () => {
          if (phase !== "compare") return;
          phase = "ready";
          if (approved) awaitReady();
          try {
            conn.send({ t: "join_confirm" });
          } catch {
            fail(new ConnectError("unreachable", "The host closed the connection."));
          }
        },
      });
    };

    const onReady = (f: Record<string, unknown>) => {
      if (f.t === "denied") {
        const e = denial(f, true);
        // Only the desktop can end this pairing.
        if (e.code === "revoked" && cert.kind !== "desktop") throw new ConnectError("denied", "This server refused this device. Open TwanAgent on your desktop.", "unknown", true);
        throw e;
      }
      if (auth.mode === "join" && f.t === "join_approved") {
        approved = true;
        if (phase === "ready") awaitReady();
        return auth.onApproved?.();
      }
      // A host can't skip the user's confirmation.
      if (phase === "compare") throw new ConnectError("untrusted", "The host tried to pair before you confirmed.");
      if (f.t !== "ready") throw protocol("Expected ready.");
      const grant = (auth.mode === "auth" ? auth.grant : f.grant) as Signed;
      const device = openGrant(grant, owner);
      if (!device || !equal(unb64(device.key, 32), devicePub)) throw new ConnectError("untrusted", "The host returned an invalid grant.");
      const host = norm.host(f.host);
      if (host.id !== cert.host_id) throw new ConnectError("wrong_host", "The host reported a different id.");
      conn.host = { ...host, kind: cert.kind, key: cert.key, relay: false, name: host.name || cert.name };
      conn.hosts = norm.hosts(f.hosts);
      conn.features = norm.strings(f.features);
      conn.grant = { payload: grant.payload, sig: grant.sig };
      conn.device = device;
      phase = "open";
      clearTimeout(timer);
      resolve(conn);
    };

    socket.onopen = () => socket.send(JSON.stringify({ t: "hello", v: VERSION, eph: b64(cEph), nonce: b64(cNonce) }));
    socket.onmessage = (e) => {
      try {
        if (phase === "challenge") return onChallenge(e.data);
        const bytes = toBytes(e.data);
        if (!bytes) throw protocol("Unexpected text frame.");
        const f = norm.obj(JSON.parse(fromUtf8(down.open(bytes))));
        if (phase === "nonce") onNonce(f);
        else if (phase === "ready" || phase === "compare") onReady(f);
        else if (phase === "open") {
          try {
            conn.receive(f);
          } catch (err) {
            console.warn("event handler failed", err);
          }
        }
      } catch (err) {
        if (err instanceof ConnectError) return fail(err);
        const e = protocol("The connection broke the protocol.");
        (e as any).cause = err;
        fail(e);
      }
    };
    socket.onerror = () => fail(new ConnectError("unreachable", "Couldn't reach the host."));
    socket.onclose = () => fail(new ConnectError("unreachable", "The host closed the connection."));
    opts.gate?.bind?.(() => {
      if (phase === "open" || phase === "failed") return;
      if (auth.mode === "join" && (phase === "compare" || phase === "ready")) {
        try {
          conn.send({ t: "join_cancel" });
        } catch {}
      }
      fail(new ConnectError("cancelled", "Cancelled."));
    });
  });
}
