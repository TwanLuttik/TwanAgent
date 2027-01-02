import { useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion as reducedAtLaunch } from "react-native-reanimated";

let reduced: boolean | null = null;
const subs = new Set<() => void>();
const set = (v: boolean) => {
  reduced = v;
  subs.forEach((f) => f());
};
AccessibilityInfo.isReduceMotionEnabled().then(set).catch(() => {});
AccessibilityInfo.addEventListener("reduceMotionChanged", set);
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

export const motionReduced = () => reduced ?? false;
export function useReducedMotion() {
  const launch = reducedAtLaunch();
  return useSyncExternalStore(subscribe, () => reduced) ?? launch;
}

export function useNow(ms = 1000, active = true) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return now;
}
