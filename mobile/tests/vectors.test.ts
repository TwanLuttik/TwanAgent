import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import * as p from "../src/client/index.ts";

const path = new URL("../../docs/mobile-protocol-vectors.json", import.meta.url);

test("matches the shared protocol vectors", { skip: !existsSync(path) && "no vectors published" }, async () => {
  const v = JSON.parse(readFileSync(path, "utf8"));
  const h = v.handshake;
  const owner = p.unb64(v.keys.owner.public);
  for (const k of ["owner", "host", "device"]) assert.equal(p.b64(p.publicKey(p.unb64(v.keys[k].seed))), v.keys[k].public);
  for (const k of ["client_eph", "server_eph"]) assert.equal(p.b64(p.ephemeralPublic(p.unb64(v.keys[k].secret))), v.keys[k].public);
  assert.equal(p.fingerprint(owner), v.owner_fingerprint);

  for (const s of [v.host_cert, v.device_grant]) {
    const raw = p.openSigned(s.envelope, s.kind, owner)!;
    assert.equal(p.fromUtf8(raw), s.payload_json);
    assert.equal(p.b64(p.tagged(s.kind, raw)), s.signed_bytes);
    assert.equal(p.sign(p.unb64(v.keys.owner.seed), p.unb64(s.signed_bytes)), s.envelope.sig);
  }
  assert.equal(p.openSigned(v.host_cert.envelope, "device", owner), null);
  assert.ok(p.openGrant(v.device_grant.envelope, owner));
  assert.deepEqual(p.parsePairingLink(v.pairing.link, 0), JSON.parse(v.pairing.json));

  const cert = p.openHostCert(v.host_cert.envelope, owner)!.raw;
  assert.equal(p.b64(p.sha(cert)), h.cert_hash);
  const t = p.transcript(p.unb64(h.hello.eph), p.unb64(h.hello.nonce), p.unb64(h.challenge.eph), p.unb64(h.challenge.nonce), cert);
  assert.equal(p.b64(t), h.transcript);
  assert.equal(p.b64(p.hostHs(t)), h.host_sig_bytes);
  assert.ok(p.verify(p.unb64(v.keys.host.public), p.hostHs(t), h.host_sig));
  const shared = p.agree(p.unb64(v.keys.client_eph.secret), p.unb64(h.challenge.eph));
  assert.equal(p.b64(shared), h.shared);
  const keys = p.derive(shared, t);
  assert.equal(p.b64(keys.c2s), h.c2s_key);
  assert.equal(p.b64(keys.s2c), h.s2c_key);
  assert.equal(p.b64(p.devHs(t)), h.dev_sig_bytes);
  assert.equal(p.sign(p.unb64(v.keys.device.seed), p.devHs(t)), h.dev_sig);
  assert.equal(p.b64(p.pairProof(p.unb64(v.pairing.secret), t, p.unb64(v.keys.device.public))), h.pair_proof);

  const j = v.join;
  const dev = p.unb64(v.keys.device.public);
  assert.equal(p.b64(p.joinCommit(t, dev, p.unb64(j.client_secret))), j.commit);
  assert.equal(p.joinCode(t, owner, p.unb64(v.keys.host.public), dev, p.unb64(j.client_secret), p.unb64(j.server_secret)), j.code);

  for (const [name, f] of Object.entries<any>(v.frames)) {
    const key = name.startsWith("c2s") ? keys.c2s : keys.s2c;
    assert.equal(p.b64(p.frameNonce(f.counter)), f.nonce);
    assert.equal(p.b64(new p.Channel(key, f.counter).seal(p.utf8(f.plaintext))), f.frame);
    assert.equal(p.fromUtf8(new p.Channel(key, f.counter).open(p.unb64(f.frame))), f.plaintext);
  }

  // Replay the whole exchange through the real client.
  const sent: any[] = [];
  const sock: p.SocketLike = { binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null, close() {}, send: (d) => void sent.push(d) };
  const draws = [p.unb64(v.keys.client_eph.secret), p.unb64(h.hello.nonce)];
  const pending = p.connect({ url: "ws://192.0.2.10:8742/mobile/v1", identity: v.keys.owner.public, deviceSeed: p.unb64(v.keys.device.seed), random: () => draws.shift()!, socket: () => sock, auth: { mode: "auth", grant: v.device_grant.envelope, hostId: "host_example", hostKey: v.keys.host.public, hostKind: "desktop" } });
  sock.onopen!({});
  assert.deepEqual(JSON.parse(sent[0]), h.hello);
  sock.onmessage!({ data: JSON.stringify(h.challenge) });
  assert.equal(p.b64(new Uint8Array(sent[1])), v.frames.c2s.frame);
  sock.onmessage!({ data: p.unb64(v.frames.s2c.frame) });
  const session = await pending;
  assert.equal(session.hosts[0].key, v.keys.host.public);
  const ping = session.call("ping", {});
  assert.equal(p.b64(new Uint8Array(sent[2])), v.frames.c2s_next.frame);
  sock.onmessage!({ data: p.unb64(v.frames.s2c_next.frame) });
  assert.deepEqual(await ping, JSON.parse(v.frames.s2c_next.plaintext).result);
  session.close();
});
