// A small in-process gateway speaking protocol v1 over a real WebSocket.
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import * as p from "../src/client/index.ts";

export const random = (n: number) => new Uint8Array(randomBytes(n));
export const ownerSeed = random(32);
export const identity = p.b64(p.publicKey(ownerSeed));

export type Call = { method: string; params: any; host?: string; conn?: number };

export class FakeGateway {
  host: p.Host;
  seed = random(32);
  owner = ownerSeed;
  secret = random(32);
  calls: Call[] = [];
  others: p.Host[] = [];
  deny: { code: string; plain?: boolean } | null = null;
  tamper = false;
  /** First encrypted frames received. */
  firsts: string[] = [];
  /** Drop every frame, like a dead network. */
  mute = false;
  features = ["captains"];
  /** The pairing by address under way. */
  join: { code: string; approve(): void; decline(): void; confirmed: boolean; cancelled: boolean } | null = null;
  /** Misbehave while pairing by address. */
  rogue: "early" | "identity" | null = null;
  /** A returned promise delays the reply. */
  handler: (c: Call) => unknown = () => ({});
  /** Like a slow link: frames leave one at a time, each taking this long. */
  lag: ((v: any) => number) | null = null;
  private accepted = 0;
  /** Per connection: what it subscribed to, as `list:<host>` and `open:<host>`. */
  follows = new Map<number, { on: Set<string>; send: (v: unknown) => void }>();
  private server!: WebSocketServer;
  private conns = new Set<(v: unknown) => void>();
  private sockets = new Set<WebSocket>();
  port = 0;

  constructor(id: string, kind: p.HostKind = "desktop") {
    this.host = { id, name: id, kind, endpoints: [], relay: false, key: p.b64(p.publicKey(this.seed)) };
  }

  async listen() {
    this.server = new WebSocketServer({ host: "127.0.0.1", port: this.port });
    await new Promise((r) => this.server.once("listening", r));
    this.port = (this.server.address() as AddressInfo).port;
    this.host.endpoints = [`ws://127.0.0.1:${this.port}/mobile/v1`];
    this.server.on("connection", (ws) => this.serve(ws));
    return this;
  }

  async stop() {
    for (const s of this.sockets) s.terminate();
    await new Promise((r) => this.server.close(r));
  }

  link(): p.PairingLink {
    return { v: 1, identity, identity_name: "Owner", endpoints: this.host.endpoints, secret: p.b64(this.secret), expires_at: Date.now() + 60000 };
  }

  push(event: string, data: unknown, host?: string) {
    for (const send of this.conns) send(host ? { event, data, host } : { event, data });
  }

  /** Push only to connections that subscribed, as the real gateway does. */
  pushFollowed(on: string, event: string, data: unknown, host?: string) {
    for (const f of this.follows.values()) if (f.on.has(on)) f.send(host ? { event, data, host } : { event, data });
  }

  private serve(ws: WebSocket) {
    const conn = ++this.accepted;
    const on = new Set<string>();
    let line: Promise<void> | null = null;
    this.sockets.add(ws);
    let up: p.Channel, down: p.Channel, t: Uint8Array;
    let authed = false;
    let joining: ((f: any) => void) | null = null;
    const send = (v: unknown) => {
      if (this.mute) return;
      const f = down.seal(p.utf8(JSON.stringify(v)));
      if (this.tamper) f[0] ^= 1;
      if (!this.lag) return ws.send(f);
      const ms = this.lag(v);
      line = (line ?? Promise.resolve()).then(async () => {
        if (ms) await new Promise((r) => setTimeout(r, ms));
        if (ws.readyState === ws.OPEN) ws.send(f);
      });
    };
    ws.on("close", () => {
      this.sockets.delete(ws);
      this.conns.delete(send);
      this.follows.delete(conn);
    });
    ws.on("message", (raw: Buffer, binary: boolean) => {
      if (!binary) {
        if (this.deny?.plain) return ws.send(JSON.stringify({ t: "denied", code: this.deny.code, message: "no" }), () => ws.close());
        const hello = JSON.parse(raw.toString());
        const cert = p.seal("host", { v: 1, host_id: this.host.id, name: this.host.name, kind: this.host.kind, key: p.b64(p.publicKey(this.seed)), issued_at: 1 }, this.owner);
        const eph = random(32);
        const nonce = random(32);
        t = p.transcript(p.unb64(hello.eph), p.unb64(hello.nonce), p.ephemeralPublic(eph), nonce, p.unb64(cert.payload));
        const keys = p.derive(p.agree(eph, p.unb64(hello.eph)), t);
        up = new p.Channel(keys.c2s);
        down = new p.Channel(keys.s2c);
        ws.send(JSON.stringify({ t: "challenge", v: 1, eph: p.b64(p.ephemeralPublic(eph)), nonce: p.b64(nonce), cert, sig: p.sign(this.seed, p.hostHs(t)) }));
        return;
      }
      if (this.mute) return;
      const f = JSON.parse(p.fromUtf8(up.open(new Uint8Array(raw))));
      const deny = (code: string) => {
        send({ t: "denied", code, message: code });
        ws.close();
      };
      const ready = (grant: p.Signed) => {
        authed = true;
        this.conns.add(send);
        this.follows.set(conn, { on, send });
        send({ t: "ready", grant, host: this.host, hosts: [this.host, ...this.others], features: this.features });
      };
      if (!authed && joining) return joining(f);
      if (!authed) {
        this.firsts.push(f.t);
        if (this.deny) return deny(this.deny.code);
        if (f.t === "join") {
          const key = p.unb64(f.key, 32);
          if (!p.verify(key, p.devHs(t), f.sig)) return deny("invalid");
          const mine = random(32);
          const owner = p.publicKey(this.owner);
          const grant = p.seal("device", { v: 1, device_id: "dev2", name: f.name, key: f.key, scope: "captains", issued_at: 1 }, this.owner);
          let approved = false;
          const j = {
            code: "",
            confirmed: false,
            cancelled: false,
            approve: () => {
              approved = true;
              send({ t: "join_approved" });
              if (j.confirmed) ready(grant);
            },
            decline: () => deny("declined"),
          };
          joining = (g) => {
            if (g.t === "join_cancel") {
              j.cancelled = true;
              return ws.close();
            }
            if (g.t === "join_reveal") {
              const theirs = p.unb64(g.nonce, 32);
              if (!p.equal(p.joinCommit(t, key, theirs), p.unb64(f.commit))) return deny("invalid");
              j.code = p.joinCode(t, owner, p.publicKey(this.seed), key, theirs, mine);
              this.join = j;
              if (this.rogue === "early") send({ t: "ready", grant, host: this.host, hosts: [this.host], features: [] });
            } else if (g.t === "join_confirm") {
              j.confirmed = true;
              if (approved) ready(grant);
            }
          };
          return send({ t: "join_nonce", nonce: p.b64(mine), identity: p.b64(this.rogue === "identity" ? p.publicKey(random(32)) : owner), identity_name: "Owner", expires_at: Date.now() + 60000 });
        }
        let grant = f.grant;
        let key: Uint8Array;
        if (f.t === "pair") {
          key = p.unb64(f.key, 32);
          if (!p.equal(p.pairProof(this.secret, t, key), p.unb64(f.proof))) return deny("invalid");
          grant = p.seal("device", { v: 1, device_id: "dev1", name: f.name, key: f.key, scope: "captains", issued_at: 1 }, this.owner);
        } else {
          const g = p.openGrant(grant, p.publicKey(this.owner));
          if (!g) return deny("invalid");
          key = p.unb64(g.key);
        }
        if (!p.verify(key, p.devHs(t), f.sig)) return deny("invalid");
        return ready(grant);
      }
      const call = { method: f.method, params: f.params, host: f.host, conn };
      this.calls.push(call);
      if (f.method === "captains.list") on.add(`list:${f.host ?? ""}`);
      if (f.method === "captain.open") on.add(`open:${f.host ?? ""}`);
      const refuse = (e: any) => send({ id: f.id, error: { code: e.code ?? "internal", message: e.message } });
      try {
        const result = f.method === "ping" ? { at: 1 } : (this.handler(call) ?? {});
        if (result instanceof Promise) result.then((r) => send({ id: f.id, result: r ?? {} }), refuse);
        else send({ id: f.id, result });
      } catch (e: any) {
        refuse(e);
      }
    });
  }
}

export function memoryStore(): p.CredentialStore & { value: p.Credentials | null } {
  return {
    value: null,
    async load() {
      return this.value;
    },
    async save(c) {
      this.value = c;
    },
    async clear() {
      this.value = null;
    },
  };
}

export async function until(check: () => unknown, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${check}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
