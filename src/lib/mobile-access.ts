import { formatRelativeAge } from "./relative-time.ts";

/** Types and wording for the Mobile settings page. */

export type MobileDevice = { id: string; name: string; platform: string; paired_at: number; last_seen: number; online: boolean };

export type MobileServerState = "offline" | "unreachable" | "checking" | "owned" | "unclaimed" | "other" | "needs_update" | "released" | "leaving" | "error";

export type MobileServer = {
  id: string;
  name: string;
  state: MobileServerState;
  detail: string;
  /** Owned when last seen. */
  owned: boolean;
  /** The phone can reach it without this desktop. */
  direct: boolean;
  /** A revocation or turning access off hasn't reached it yet. */
  pending: boolean;
  /** For `leaving`: whether the release is retried in the background. */
  retrying?: boolean;
};

/** A phone asking to pair by address. */
export type MobileRequest = {
  id: string;
  name: string;
  platform: string;
  from: string;
  code: string;
  expires_at: number;
  /** `approved` waits for the phone to confirm. */
  phase: "asking" | "approved";
};

export type MobileReady = {
  ready: true;
  name: string;
  fingerprint: string;
  enabled: boolean;
  lan: boolean;
  endpoints: string[];
  gateway_error: string;
  pairing: boolean;
  /** This computer's Tailscale addresses, even while access is off. */
  tailscale?: string[];
  request?: MobileRequest | null;
  devices: MobileDevice[];
  servers: MobileServer[];
};

export type MobileStatus = MobileReady | { ready: false; error: string };

export type MobileOffer = { link: string; expires_at: number; qr_size: number; qr_path: string };

export type MobileAction =
  | { op: "status" | "refresh" | "cancel_pair" }
  | { op: "rename"; name: string }
  | { op: "enable" | "lan"; on: boolean }
  | { op: "revoke" | "release" | "claim" | "dismiss"; id: string }
  | { op: "takeover"; id: string; from: string }
  | { op: "answer_pair"; id: string; on: boolean };

/** The warning when a server couldn't be released before removal, or null for other errors. */
export function unreleasedWarning(error: unknown): string | null {
  const text = error instanceof Error ? error.message : String(error);
  // Matches UNRELEASED in src-tauri/src/owner/servers.rs.
  return text.startsWith("Mobile access is still on for") ? text : null;
}

export type Tone = "muted" | "accent" | "ok" | "err";

/** `4:05`, rounded up so `0:00` only shows once the code is dead. */
export function countdown(expiresAt: number, now: number): string {
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

export function platformLabel(platform: string): string {
  const key = platform.trim().toLowerCase();
  if (key === "ios") return "iOS";
  if (key === "ipados") return "iPadOS";
  if (key === "android") return "Android";
  return platform.trim();
}

export function deviceDetail(device: MobileDevice, now = Date.now()): string {
  const age = device.last_seen > 0 ? formatRelativeAge(new Date(device.last_seen).toISOString(), now) : "";
  const seen = device.online ? "Connected" : !age ? "Never connected" : age === "now" ? "Seen just now" : `Seen ${age} ago`;
  return [platformLabel(device.platform), seen].filter(Boolean).join(" · ");
}

/** The host and port of a gateway address. */
export function endpointLabel(endpoint: string): string {
  return endpoint.replace(/^wss?:\/\//, "").replace(/\/.*$/, "");
}

/** What to type on the phone: the host alone on the default port. */
export function typedAddress(endpoint: string): string {
  const full = endpointLabel(endpoint);
  return full.endsWith(":8742") ? full.slice(0, -5).replace(/^\[|\]$/g, "") : full;
}

export const spacedCode = (code: string) => code.replace(/^(\d{3})(\d{3})$/, "$1 $2");

/** The address to offer while pairing: Tailscale comes first in `endpoints`. */
export function pairingAddress(status: MobileReady): string {
  return status.endpoints[0] ? typedAddress(status.endpoints[0]) : "";
}

export function accessDetail(status: MobileReady, computer: string): string {
  if (!status.enabled) return "Off. Phones can't connect.";
  if (status.endpoints.length) return `Listening on ${status.endpoints.map(endpointLabel).join(", ")}`;
  if (status.gateway_error) return "Couldn't start listening.";
  return status.lan
    ? `Waiting for a network on ${computer}.`
    : `Waiting for Tailscale on ${computer}. Connect it, or allow your local network.`;
}

export function serverStatus(server: MobileServer, enabled: boolean, computer: string): { tag: string; tone: Tone; detail: string } {
  switch (server.state) {
    case "owned":
      if (server.pending) return { tag: "Owned", tone: "accent", detail: "Sending a revocation…" };
      if (server.detail) return { tag: "Owned", tone: "err", detail: server.detail };
      if (!enabled) return { tag: "Owned", tone: "ok", detail: "Mobile access is off." };
      return {
        tag: "Owned",
        tone: "ok",
        detail: server.direct ? `Reachable directly, even while ${computer} sleeps.` : `Reachable only through ${computer}.`,
      };
    case "other":
      return {
        tag: "Other owner",
        tone: "err",
        detail: `Owned by another identity${server.detail ? ` (${server.detail})` : ""}. Release it there${enabled ? ", or take it over" : ""}.`,
      };
    case "unclaimed":
      return { tag: "Not claimed", tone: "muted", detail: enabled ? "Claiming soon…" : "Will be claimed when you turn on mobile access." };
    case "leaving":
      return {
        tag: "Not released",
        tone: "err",
        detail: server.retrying
          ? `Removed, but your phones may still reach it. ${server.detail ? `${server.detail} ` : ""}Trying again to release it.`
          : "Removed, but your phones may still reach it. Add this server again to release it.",
      };
    case "needs_update":
      return { tag: "Needs update", tone: "accent", detail: "Update this server to use it from your phone." };
    case "released":
      return { tag: "Released", tone: "muted", detail: "Not yours. Another identity can claim it." };
    case "checking":
      return { tag: "Checking", tone: "muted", detail: "Connecting and checking ownership…" };
    case "unreachable": {
      const why = server.detail || `${computer[0].toUpperCase()}${computer.slice(1)} can't reach this server.`;
      const next = server.pending ? "Your latest change applies once it's back." : "Trying again automatically.";
      return { tag: "Unreachable", tone: "err", detail: `${why} ${next}` };
    }
    case "error":
      return { tag: "Error", tone: "err", detail: server.detail || "Couldn't reach this server." };
    default:
      return server.owned
        ? { tag: "Owned", tone: "muted", detail: `Offline from ${computer}. Changes apply when it reconnects.` }
        : { tag: "Offline", tone: "muted", detail: enabled ? "Connecting soon…" : "Will be claimed when you turn on mobile access." };
  }
}

/** A device that appeared since pairing began. */
export function newlyPaired(before: readonly string[], devices: readonly MobileDevice[]): MobileDevice | undefined {
  return devices.find((d) => !before.includes(d.id));
}
