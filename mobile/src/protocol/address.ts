// Addresses the user types in. Only private networks are accepted.
import { DEFAULT_PORT, endpointHost, endpointKind, endpointUrl, isTailscale, WS_PATH, type EndpointKind } from "./link.ts";

export class AddressError extends Error {
  code: "invalid" | "public";
  constructor(code: AddressError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export type Address = { url: string; host: string; port: number; kind: EndpointKind };

const invalid = (m = "Enter an address like 100.101.102.103 or my-computer.example.ts.net.") => new AddressError("invalid", m);
const outside = () => new AddressError("public", "That looks like a public internet address. Use your computer's Tailscale address or one on your local network.");

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A single DNS label, which MagicDNS resolves inside the tailnet. */
const shortName = (h: string) => LABEL.test(h) && /[a-z]/.test(h) && !/^0x[0-9a-f]*$/.test(h) && h !== "localhost";

function ipv4(h: string): boolean {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(h);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

/** Canonical text of an IPv6 address, or null. */
function ipv6(h: string): string | null {
  if (!/^[0-9a-f:]+$/.test(h) || h.includes(":::")) return null;
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":") : []);
  const [a, b] = [part(halves[0]), part(halves[1] ?? "")];
  if (![...a, ...b].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const n = a.length + b.length;
  if (halves.length === 1 ? n !== 8 : n > 7) return null;
  const g = [...a, ...Array<string>(8 - n).fill("0"), ...b].map((x) => parseInt(x, 16));
  let best = -1;
  let len = 1;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > len) [best, len] = [i, j - i];
  }
  const text = (xs: number[]) => xs.map((x) => x.toString(16)).join(":");
  return best < 0 ? text(g) : `${text(g.slice(0, best))}::${text(g.slice(best + len))}`;
}

/** Tailscale by address or name. The gateway itself only lists IPs, so a short name was typed by the user. */
export const overTailscale = (endpoint: string) => isTailscale(endpoint) || shortName(endpointHost(endpoint));

export const networkOf = (endpoint: string): EndpointKind => (overTailscale(endpoint) ? "Tailscale" : endpointKind(endpoint));

/** Reads `host`, `host:port`, a bare or bracketed IPv6 address, or a `ws://` URL. Throws AddressError. */
export function parseAddress(input: string): Address {
  let s = input.trim().toLowerCase();
  if (!s) throw invalid("Enter your computer's Tailscale address.");
  if (s.length > 300 || /\s/.test(s)) throw invalid();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(s);
  if (scheme) {
    if (scheme[1] === "twanagent") throw invalid("That's a pairing link. Go back and use Paste link instead.");
    if (scheme[1] !== "ws" && scheme[1] !== "http") throw invalid("Enter just the address, without a scheme like https://.");
    s = s.slice(scheme[0].length);
  }
  const slash = s.indexOf("/");
  if (slash >= 0) {
    const path = s.slice(slash);
    if (path !== "/" && path !== WS_PATH) throw invalid("Enter just the address, without a path.");
    s = s.slice(0, slash);
  }

  let host: string;
  let portText: string | undefined;
  let six = false;
  const bracket = /^\[([^\]]+)\](?::(\d*))?$/.exec(s);
  if (bracket || (s.match(/:/g)?.length ?? 0) > 1) {
    const ip = ipv6(bracket ? bracket[1] : s);
    if (!ip) throw invalid("That isn't a valid IPv6 address.");
    [host, portText, six] = [ip, bracket?.[2], true];
  } else {
    const m = /^([^:]+)(?::(\d*))?$/.exec(s);
    if (!m) throw invalid();
    host = m[1].replace(/\.$/, "");
    portText = m[2];
    if (/^[\d.]+$/.test(host)) {
      if (!ipv4(host)) throw invalid("That isn't a valid IP address.");
    } else if (host.length > 253 || !host.split(".").every((l) => LABEL.test(l))) throw invalid();
  }
  const port = portText === undefined ? DEFAULT_PORT : Number(portText);
  if (!portText && portText !== undefined) throw invalid("Add a port number after the colon, or leave the colon out.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid("The port must be between 1 and 65535.");

  const url = `ws://${six ? `[${host}]` : host}:${port}${WS_PATH}`;
  const kind = networkOf(url);
  if (kind === "Internet") {
    if (host.includes(".") && !ipv4(host)) throw new AddressError("public", "That name isn't on a private network. Use the full MagicDNS name ending in .ts.net, or the Tailscale IP address.");
    throw outside();
  }
  return { url, host, port, kind };
}

/** The address as a person would type it: no default port. */
export function shortAddress(endpoint: string): string {
  const url = endpointUrl(endpoint) ?? endpoint;
  const m = /^ws:\/\/([^/]+?)(?::(\d+))?(\/.*)$/.exec(url);
  if (!m || m[3] !== WS_PATH) return url;
  if (m[2] && Number(m[2]) !== DEFAULT_PORT) return `${m[1]}:${m[2]}`;
  return m[1].replace(/^\[|\]$/g, "");
}

/** `123 456` */
export const spacedCode = (code: string) => code.replace(/^(\d{3})(\d{3})$/, "$1 $2");
