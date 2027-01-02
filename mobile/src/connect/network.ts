import { requireOptionalNativeModule } from "expo";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import type { NetworkKind } from "../client/dial";

type Net = typeof import("expo-network");
type State = { type?: string; isConnected?: boolean };

// Loaded lazily: a dev client built before expo-network was added lacks the native module.
let net: Net | null | undefined;
function load(): Net | null {
  if (net !== undefined) return net;
  try {
    net = Platform.OS !== "web" && requireOptionalNativeModule("ExpoNetwork") ? (require("expo-network") as Net) : null;
  } catch {
    net = null;
  }
  return net;
}

function kindOf(s: State): NetworkKind {
  if (s.type === "NONE" || s.isConnected === false) return s.type === "UNKNOWN" ? "other" : "none";
  if (s.type === "WIFI" || s.type === "ETHERNET") return "wifi";
  if (s.type === "CELLULAR") return "cellular";
  if (s.type === "VPN") return "vpn";
  return "other";
}

let latest: NetworkKind = "other";
/** The last network seen. */
export const currentNetwork = () => latest;

/** Calls `onChange` when the phone moves between networks. Does nothing without the native module. */
export function useNetworkChanges(onChange: (kind: NetworkKind) => void) {
  const fn = useRef(onChange);
  fn.current = onChange;
  useEffect(() => {
    const n = load();
    if (!n) return;
    let last = "";
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const key = (s: State) => `${s.type}:${s.isConnected}`;
    n.getNetworkStateAsync().then(
      (s) => {
        if (!alive || last) return;
        last = key(s);
        latest = kindOf(s);
      },
      () => {},
    );
    let sub: { remove(): void } | null = null;
    try {
      sub = n.addNetworkStateListener((s) => {
        const k = key(s);
        const first = !last;
        if (k === last) return;
        last = k;
        latest = kindOf(s);
        if (first) return;
        // One switch often arrives as a burst.
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fn.current(latest), 400);
      });
    } catch {}
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      sub?.remove();
    };
  }, []);
}
