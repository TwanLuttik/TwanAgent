import { unb64, fromUtf8 } from "./bytes.ts";
import { VERSION } from "./crypto.ts";
import { label } from "./approval.ts";
import { arr, obj, str, num, strings } from "./normalize.ts";
import type { PairingLink } from "./types.ts";

export const DEFAULT_PORT = 8742;
export const WS_PATH = "/mobile/v1";
/** Most addresses a pairing link may carry, so all of them fit on screen. */
export const MAX_LINK_ENDPOINTS = 6;

export class LinkError extends Error {
  code: "invalid" | "unsupported" | "expired";
  constructor(code: LinkError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const bad = () => new LinkError("invalid", "That isn't a TwanAgent pairing link. Copy the whole link from TwanAgent on your computer.");

// The dev app registers twanagent-dev so it doesn't take over the release app's links.
export const isPairingLink = (text: string) => /^twanagent(?:-dev)?:\/\/\/?pair\/?\?/i.test(text.trim());

/** Reads `twanagent://pair?d=…`. Also finds one inside surrounding text. */
export function parsePairingLink(text: string, now = Date.now()): PairingLink {
  const found = /twanagent(?:-dev)?:\/\/\/?pair\/?\?([^\s#]*)/i.exec(text.trim());
  if (!found) throw bad();
  const d = found[1].split("&").find((p) => p.startsWith("d="))?.slice(2);
  if (!d || d.length > 16384) throw bad();
  let o: Record<string, unknown>;
  try {
    o = obj(JSON.parse(fromUtf8(unb64(d))));
  } catch {
    throw bad();
  }
  if (typeof o.v === "number" && o.v !== VERSION) throw new LinkError("unsupported", "This pairing link needs a newer version of the app.");
  try {
    unb64(o.identity, 32);
    if (!unb64(o.secret).length) throw bad();
  } catch {
    throw bad();
  }
  if (arr(o.endpoints).length > MAX_LINK_ENDPOINTS) throw new LinkError("invalid", "This pairing link lists too many addresses. Make a new one in TwanAgent on your computer.");
  // Keep exactly what will be dialed, so the confirmation shows the same thing.
  const endpoints = [...new Set(strings(o.endpoints).filter((e) => e.length <= 300).map(endpointUrl).filter((e): e is string => !!e))];
  if (o.v !== VERSION || !endpoints.length) throw bad();
  const expires_at = num(o.expires_at);
  if (expires_at && expires_at <= now) throw new LinkError("expired", "This pairing link has expired. Make a new one in TwanAgent on your computer.");
  return { v: 1, identity: o.identity as string, identity_name: label(str(o.identity_name)).trim().slice(0, 60), endpoints, secret: o.secret as string, expires_at };
}

/** A full ws(s) URL. Bare hosts get the default port and path. Null when unusable. */
export function endpointUrl(endpoint: string): string | null {
  const m = /^(?:([a-z]+):\/\/)?(\[[0-9a-f:.%]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?(\/[^\s]*)?$/i.exec(endpoint.trim());
  if (!m) return null;
  const scheme = (m[1] ?? "ws").toLowerCase();
  const ws = scheme === "ws" || scheme === "http" ? "ws" : scheme === "wss" || scheme === "https" ? "wss" : null;
  if (!ws) return null;
  const port = m[3] ? `:${m[3]}` : ws === "ws" ? `:${DEFAULT_PORT}` : "";
  const path = m[4] && m[4] !== "/" ? m[4] : WS_PATH;
  return `${ws}://${m[2]}${port}${path}`;
}

export function endpointHost(endpoint: string): string {
  return /^(?:[a-z]+:\/\/)?(\[[^\]]+\]|[^:/]+)/i.exec(endpoint.trim())?.[1].replace(/^\[|\]$/g, "").toLowerCase() ?? "";
}

/** Only canonical dotted quads. Other spellings can resolve somewhere unexpected. */
function ipv4(h: string): number[] | null {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(h);
  const ip = m?.slice(1).map(Number);
  return ip && ip.every((n) => n <= 255) ? ip : null;
}

export function isTailscale(endpoint: string): boolean {
  const h = endpointHost(endpoint);
  const ip = ipv4(h);
  return h.endsWith(".ts.net") || h.startsWith("fd7a:115c:a1e0:") || (!!ip && ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127);
}

export type EndpointKind = "Tailscale" | "Local network" | "This device" | "Internet";

export function endpointKind(endpoint: string): EndpointKind {
  if (isTailscale(endpoint)) return "Tailscale";
  const h = endpointHost(endpoint);
  const ip = ipv4(h);
  if (h === "localhost" || h === "::1" || ip?.[0] === 127) return "This device";
  if (ip) {
    const [a, b] = ip;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ? "Local network" : "Internet";
  }
  if (h.includes(":")) return /^f[cd][0-9a-f]{2}:|^fe[89ab][0-9a-f]:/.test(h) ? "Local network" : "Internet";
  if (h.endsWith(".local") || /^[a-z][a-z0-9-]*$/.test(h)) return "Local network";
  return "Internet";
}

/** The whole address that will be dialed, minus the usual scheme and path. */
export function endpointAddress(endpoint: string): string {
  const url = endpointUrl(endpoint);
  const m = url && /^(wss?):\/\/([^/]+)(.*)$/.exec(url);
  if (!m) return endpoint;
  return `${m[1] === "wss" ? "wss://" : ""}${m[2]}${m[3] === WS_PATH ? "" : m[3]}`;
}
