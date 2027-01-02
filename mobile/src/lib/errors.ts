import type { NetworkKind } from "../client/dial.ts";
import { AddressError, overTailscale, shortAddress } from "../protocol/address.ts";
import { REVIEW_ON_DESKTOP } from "../protocol/approval.ts";
import { ConnectError, RpcError } from "../protocol/connection.ts";
import { endpointHost, LinkError } from "../protocol/link.ts";

export type Explained = { title: string; text: string; tips: string[] };

export function explainPairing(e: unknown, endpoints: string[] = []): Explained {
  if (e instanceof LinkError) return { title: e.code === "expired" ? "Link expired" : e.code === "unsupported" ? "Update needed" : "That link didn't work", text: e.message, tips: [] };
  if (e instanceof ConnectError) {
    if (e.kind === "unreachable" || e.kind === "timeout") {
      const where = [...new Set(endpoints.map(endpointHost))].join(", ");
      const tailscale = endpoints.some(overTailscale);
      const only = tailscale && endpoints.every(overTailscale);
      return {
        title: only ? "Is Tailscale on?" : "Can't reach your computer",
        text: only ? `Nothing answered at ${where}. Tailscale may be off on this phone.` : where ? `Nothing answered at ${where}.` : "Your computer didn't answer.",
        tips: [
          tailscale ? "Turn on Tailscale on this phone and sign in to the same tailnet as your computer." : "If you use Tailscale, turn it on here and sign in to the same tailnet as your computer.",
          "Make sure your computer is awake and TwanAgent is open.",
          tailscale ? "Check that mobile access is still on in TwanAgent." : "Join the same Wi-Fi as your computer and allow local network access.",
        ],
      };
    }
    if (e.kind === "untrusted") return { title: "Couldn't verify this computer", text: `${e.message} Nothing was shared. Make a new pairing link on your computer.`, tips: [] };
    if (e.kind === "denied") {
      if (e.code === "expired") return { title: "Link expired", text: "This pairing link expired or was already used. Make a new one in TwanAgent on your computer.", tips: [] };
      if (e.code === "unsupported") return { title: "Versions don't match", text: "Update TwanAgent on this phone and on your computer, then try again.", tips: [] };
      return { title: "Pairing was refused", text: e.message, tips: [] };
    }
    return { title: "Couldn't pair", text: e.message, tips: [] };
  }
  return { title: "Couldn't pair", text: e instanceof Error ? e.message : "Something went wrong.", tips: [] };
}

/** Failures of pairing by address. `comparing` is true once a code was shown. */
export function explainAddress(e: unknown, url = "", comparing = false, network: NetworkKind = "other"): Explained {
  const say = (title: string, text: string, tips: string[] = []): Explained => ({ title, text, tips });
  if (e instanceof AddressError) return say(e.code === "public" ? "Use a private address" : "Check the address", e.message);
  if (!(e instanceof ConnectError)) return explainPairing(e);
  const where = shortAddress(url);
  if (e.kind === "unreachable" || e.kind === "timeout") {
    if (comparing || e.spent) return say("Connection lost", "The connection to your computer dropped before pairing finished. Try again.");
    if (network === "none") return say("This phone is offline", "Connect to Wi-Fi or mobile data, then try again.");
    const awake = "Make sure your computer is awake, TwanAgent is open, and mobile access is on.";
    if (overTailscale(url)) {
      const named = /[g-z]/.test(endpointHost(url));
      return say("Is Tailscale on?", `Nothing answered at ${where}. Tailscale may be off on this phone.`, [
        "Open the Tailscale app, turn it on, and sign in to the same tailnet as your computer.",
        awake,
        named ? "Check the name, or try the IP address shown in Settings → Mobile." : "Check the address in Settings → Mobile on your computer.",
      ]);
    }
    return say("Can't reach your computer", `Nothing answered at ${where}.`, ["Join the same Wi-Fi as your computer.", "Turn on Allow local network in Settings → Mobile.", awake]);
  }
  if (e.kind === "wrong_host") return say("That's a server", "Pair with the address of the computer running TwanAgent. Your servers come along automatically.");
  if (e.kind === "untrusted") return say("Couldn't verify this computer", `${e.message} Nothing was paired. Check the address or scan a pairing code instead.`);
  if (e.kind === "protocol") return say("That isn't TwanAgent", `Something answered at ${where}, but it didn't speak TwanAgent's protocol. Check the address and port.`);
  if (e.kind === "denied") {
    switch (e.code) {
      case "expired":
        return comparing ? say("Pairing timed out", "The codes weren't confirmed in time. Try again.") : say("Start pairing on your computer", "In TwanAgent on your computer, open Settings → Mobile and choose Pair a phone. Then try again here.");
      case "declined":
        return say("Request declined", "Your computer declined this request. If that was a mistake, try again.");
      case "cancelled":
        return say("Pairing was closed", "Pairing was closed on your computer. Choose Pair a phone there and try again.");
      case "busy":
        return say("Try again in a moment", e.message);
      case "invalid":
        return comparing ? say("Pairing was refused", e.message) : say("Couldn't connect by address", "Your computer didn't accept this request. Update TwanAgent on your computer, or scan a pairing code instead.");
    }
  }
  return explainPairing(e, [url]);
}

export function explain(e: unknown): string {
  if (e instanceof RpcError) {
    if (e.code === "rate_limited") return "Slow down a little and try again.";
    if (e.code === "unavailable") return e.message || "Not connected.";
    if (e.code === "forbidden") return e.message === REVIEW_ON_DESKTOP ? e.message : "That isn't allowed from this phone.";
  }
  return e instanceof Error && e.message ? e.message : "Something went wrong.";
}
