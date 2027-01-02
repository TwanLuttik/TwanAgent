// Racing several addresses of one host, and choosing their order.
import { overTailscale } from "../protocol/address.ts";
import { ConnectError, type DialGate, type Session } from "../protocol/connection.ts";
import { endpointUrl, WS_PATH } from "../protocol/link.ts";

export type RaceOptions = {
  /** Delay before the next address starts alongside the ones still trying. */
  stagger?: number;
  /** Delay before leaving the leading `head` addresses. */
  head?: number;
  headStart?: number;
  /** Most attempts open at once. The gateway allows 4 unauthenticated per source. */
  width?: number;
  /** A failure after the first encrypted frame ends the race. For one-time secrets. */
  once?: boolean;
  bind?: (abort: () => void) => void;
};

const quiet = (e: unknown) => e instanceof ConnectError && (e.kind === "unreachable" || e.kind === "timeout");

/**
 * Starts addresses in order, a little apart. The first host to prove itself wins and
 * the rest are closed before they send credentials. An authenticated denial ends the search.
 */
export function dialAny(endpoints: string[], dial: (url: string, gate: DialGate) => Promise<Session>, o: RaceOptions = {}): Promise<Session> {
  const urls = [...new Set(endpoints.map(endpointUrl).filter((u): u is string => !!u))];
  const stagger = o.stagger ?? 300;
  const width = o.width ?? 3;
  return new Promise((resolve, reject) => {
    const live = new Map<number, () => void>();
    let next = 0;
    let winner = -1;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last: unknown = new ConnectError("unreachable", "This host has no address.");

    const stopOthers = (keep: number) => {
      if (timer) clearTimeout(timer);
      timer = null;
      for (const [i, abort] of [...live]) {
        if (i === keep) continue;
        live.delete(i);
        abort();
      }
    };
    const end = (e: unknown) => {
      if (done) return;
      done = true;
      stopOthers(-1);
      reject(e);
    };
    const win = (i: number) => {
      if (done || (winner >= 0 && winner !== i)) return false;
      winner = i;
      stopOthers(i);
      return true;
    };
    const failed = (i: number, err: unknown) => {
      if (done || !live.has(i)) return;
      live.delete(i);
      if (err instanceof ConnectError && err.kind === "denied" && err.authenticated) return end(err);
      if (o.once && err instanceof ConnectError && err.spent) return end(err);
      if (quiet(last)) last = err;
      if (winner === i) winner = -1;
      launch();
    };
    const launch = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (done || winner >= 0) return;
      if (next >= urls.length) {
        if (!live.size) end(last);
        return;
      }
      if (live.size < width) {
        const i = next++;
        live.set(i, () => {});
        const gate: DialGate = {
          claim: () => win(i),
          bind: (abort) => {
            if (live.has(i)) live.set(i, abort);
            else abort();
          },
        };
        let p: Promise<Session>;
        try {
          p = dial(urls[i], gate);
        } catch (e) {
          p = Promise.reject(e);
        }
        p.then(
          (s) => {
            // Dialers that ignore the gate can finish late.
            if (!win(i)) return s.close();
            done = true;
            live.clear();
            resolve(s);
          },
          (e) => failed(i, e),
        );
      }
      if (next < urls.length && live.size < width && !done && winner < 0) timer = setTimeout(launch, next === o.head ? (o.headStart ?? stagger) : stagger);
    };
    o.bind?.(() => end(new ConnectError("cancelled", "Cancelled.")));
    launch();
  });
}

/** Order to dial in. `head` counts the preferred Tailscale addresses in front. */
export function dialOrder(listed: string[], manual: string[], last: string, preferTailscale: boolean): { urls: string[]; head: number } {
  const all = [...new Set([...manual, ...listed].map(endpointUrl).filter((u): u is string => !!u))];
  const recent = (xs: string[]) => (last && xs.includes(last) ? [last, ...xs.filter((x) => x !== last)] : xs);
  if (!preferTailscale) return { urls: recent(all), head: 0 };
  const tail = recent(all.filter(overTailscale));
  return { urls: [...tail, ...recent(all.filter((x) => !overTailscale(x)))], head: tail.length };
}

/** The same address on another port. Null for anything but a plain gateway address. */
export function onPort(url: string, port: number): string | null {
  const m = /^ws:\/\/(\[[^\]]+\]|[^:/]+):\d+(\/.*)$/.exec(url);
  return m && m[2] === WS_PATH ? `ws://${m[1]}:${port}${WS_PATH}` : null;
}

/**
 * Adds every address again on `port`, ahead of the originals in its group.
 * Debug desktops listen there, beside a release that may hold the usual port.
 */
export function withAltPort(order: { urls: string[]; head: number }, port: number): { urls: string[]; head: number } {
  const lead = (xs: string[]) => {
    const alt = [...new Set(xs.map((u) => onPort(u, port)).filter((u): u is string => !!u))];
    return { urls: [...alt, ...xs.filter((u) => !alt.includes(u))], alt: alt.length };
  };
  if (order.head) {
    const front = lead(order.urls.slice(0, order.head));
    return { urls: [...front.urls, ...lead(order.urls.slice(order.head)).urls], head: front.urls.length };
  }
  const all = lead(order.urls);
  return { urls: all.urls, head: all.alt < all.urls.length ? all.alt : 0 };
}

export type NetworkKind = "wifi" | "cellular" | "vpn" | "none" | "other";

/** Why a host couldn't be reached, in words for the connection sheet. */
export function unreachableText(e: unknown, urls: string[], network: NetworkKind = "other"): string {
  if (!quiet(e)) return e instanceof Error ? e.message : "Something went wrong.";
  if (!urls.length) return "This host has no direct address.";
  if (network === "none") return "This phone is offline. Connect to Wi-Fi or mobile data.";
  if (urls.some(overTailscale)) return network === "vpn" ? "No answer over Tailscale. Check that it's awake and TwanAgent is running." : "Tailscale may be off on this phone. Turn it on, or check that the host is awake.";
  if (network === "cellular") return "Only reachable on the same Wi-Fi. Add its Tailscale address to connect from anywhere.";
  return "No answer on the local network. Join the same Wi-Fi, or add a Tailscale address.";
}
