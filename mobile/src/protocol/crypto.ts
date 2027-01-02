// Primitives of mobile protocol v1. Pure JS; randomness is injected.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { b64, concat, fromUtf8, hex, unb64, utf8 } from "./bytes.ts";
import type { DeviceGrant, HostCert, Signed } from "./types.ts";

export const VERSION = 1;
export const SCOPE = "captains";
const PREFIX = "twanagent-mobile-v1:";

export type Random = (length: number) => Uint8Array;

export const tagged = (tag: string, ...rest: Uint8Array[]) => concat(utf8(`${PREFIX}${tag}:`), ...rest);

export const sha = (bytes: Uint8Array): Uint8Array => sha256(bytes);

/** Short, human-comparable form of a public key: `1a2b-3c4d-5e6f-7a8b`. */
export function fingerprint(key: Uint8Array): string {
  return hex(sha256(key).subarray(0, 8)).match(/.{4}/g)!.join("-");
}

export const publicKey = (seed: Uint8Array): Uint8Array => ed25519.getPublicKey(seed);
export const sign = (seed: Uint8Array, message: Uint8Array): string => b64(ed25519.sign(message, seed));

export function verify(key: Uint8Array, message: Uint8Array, sig: unknown): boolean {
  try {
    if (key.length !== 32) return false;
    return ed25519.verify(unb64(sig, 64), message, key, { zip215: false });
  } catch {
    return false;
  }
}

export type EnvelopeKind = "host" | "device";

export function seal(kind: EnvelopeKind, body: unknown, ownerSeed: Uint8Array): Signed {
  const raw = utf8(JSON.stringify(body));
  return { payload: b64(raw), sig: sign(ownerSeed, tagged(kind, raw)) };
}

/** The payload bytes, only when `owner` signed them as `kind`. Nothing is parsed here. */
export function openSigned(envelope: unknown, kind: EnvelopeKind, owner: Uint8Array): Uint8Array | null {
  const e = envelope as Partial<Signed> | null;
  if (!e || typeof e !== "object" || typeof e.payload !== "string" || e.payload.length > 4096) return null;
  let raw: Uint8Array;
  try {
    raw = unb64(e.payload);
  } catch {
    return null;
  }
  return verify(owner, tagged(kind, raw), e.sig) ? raw : null;
}

function parse(raw: Uint8Array): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fromUtf8(raw));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const isKey = (v: unknown) => {
  try {
    unb64(v, 32);
    return true;
  } catch {
    return false;
  }
};
const filled = (v: unknown) => typeof v === "string" && v.length > 0;

function hostCert(raw: Uint8Array | null): { cert: HostCert; raw: Uint8Array } | null {
  const c = raw && parse(raw);
  if (!raw || !c || c.v !== VERSION || !filled(c.host_id) || (c.kind !== "desktop" && c.kind !== "server") || !isKey(c.key)) return null;
  return { cert: c as unknown as HostCert, raw };
}

export function openHostCert(envelope: unknown, owner: Uint8Array): { cert: HostCert; raw: Uint8Array } | null {
  return hostCert(openSigned(envelope, "host", owner));
}

/**
 * Reads a certificate without checking who signed it. Only for pairing by address,
 * where the owner key arrives later and the user compares a code.
 */
export function peekHostCert(envelope: unknown): { cert: HostCert; raw: Uint8Array } | null {
  const e = envelope as Partial<Signed> | null;
  if (!e || typeof e !== "object" || typeof e.payload !== "string" || e.payload.length > 4096) return null;
  try {
    return hostCert(unb64(e.payload));
  } catch {
    return null;
  }
}

export function openGrant(envelope: unknown, owner: Uint8Array): DeviceGrant | null {
  const raw = openSigned(envelope, "device", owner);
  const g = raw && parse(raw);
  if (!g || g.v !== VERSION || !filled(g.device_id) || g.scope !== SCOPE || !isKey(g.key)) return null;
  return g as unknown as DeviceGrant;
}

export function transcript(cEph: Uint8Array, cNonce: Uint8Array, sEph: Uint8Array, sNonce: Uint8Array, cert: Uint8Array): Uint8Array {
  return sha256(concat(utf8(`${PREFIX}hs`), cEph, cNonce, sEph, sNonce, sha256(cert)));
}

export const hostHs = (t: Uint8Array) => tagged("host-hs", t);
export const devHs = (t: Uint8Array) => tagged("dev-hs", t);
export const pairProof = (secret: Uint8Array, t: Uint8Array, device: Uint8Array): Uint8Array => hmac(sha256, secret, tagged("pair", t, device));

export const joinCommit = (t: Uint8Array, device: Uint8Array, secret: Uint8Array): Uint8Array => sha256(tagged("join-commit", t, device, secret));

/** Six digits both screens show when pairing by address. */
export function joinCode(t: Uint8Array, owner: Uint8Array, host: Uint8Array, device: Uint8Array, client: Uint8Array, server: Uint8Array): string {
  const d = sha256(tagged("join-code", t, owner, host, device, client, server));
  // Modulo of a u64 without BigInt: 2^32 mod 1e6 = 967296.
  const v = new DataView(d.buffer, d.byteOffset, 8);
  const n = ((v.getUint32(0) % 1_000_000) * 967296 + v.getUint32(4)) % 1_000_000;
  return String(n).padStart(6, "0");
}

export const ephemeralPublic = (secret: Uint8Array): Uint8Array => x25519.getPublicKey(secret);

const allZero = (b: Uint8Array) => b.every((x) => x === 0);

export function agree(secret: Uint8Array, peer: Uint8Array): Uint8Array {
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(secret, peer);
  } catch {
    throw new Error("invalid key exchange");
  }
  if (allZero(shared)) throw new Error("invalid key exchange");
  return shared;
}

export function derive(shared: Uint8Array, t: Uint8Array): { c2s: Uint8Array; s2c: Uint8Array } {
  if (allZero(shared)) throw new Error("invalid key exchange");
  return {
    c2s: hkdf(sha256, shared, t, utf8(`${PREFIX}c2s`), 32),
    s2c: hkdf(sha256, shared, t, utf8(`${PREFIX}s2c`), 32),
  };
}

/** 4 zero bytes, then the counter as a big-endian u64. */
export function frameNonce(counter: number): Uint8Array {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(4, Math.floor(counter / 2 ** 32));
  view.setUint32(8, counter >>> 0);
  return nonce;
}

/** One direction of the encrypted channel. */
export class Channel {
  private key: Uint8Array;
  private counter: number;
  constructor(key: Uint8Array, counter = 0) {
    this.key = key;
    this.counter = counter;
  }
  private next() {
    if (this.counter >= Number.MAX_SAFE_INTEGER) throw new Error("frame counter exhausted");
    return chacha20poly1305(this.key, frameNonce(this.counter++), new Uint8Array(0));
  }
  seal(plain: Uint8Array): Uint8Array {
    return this.next().encrypt(plain);
  }
  /** Throws when the frame doesn't authenticate. */
  open(frame: Uint8Array): Uint8Array {
    return this.next().decrypt(frame);
  }
}
