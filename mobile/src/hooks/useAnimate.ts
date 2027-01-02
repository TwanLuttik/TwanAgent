import { useContext, useEffect, useRef, useState } from "react";
import { cancelAnimation, Easing, FadeOut, FadeOutUp, LinearTransition, ReduceMotion, useSharedValue, withDelay, withRepeat, withSpring, withTiming, type SharedValue, type WithSpringConfig } from "react-native-reanimated";
import { AvatarsCovered } from "./useAvatarMotion";
import { motionReduced, useReducedMotion } from "./useMotion";

export const out = Easing.bezier(0.22, 1, 0.36, 1);
export const snappy: WithSpringConfig = { duration: 280, dampingRatio: 0.9 };
export const settle: WithSpringConfig = { duration: 320, dampingRatio: 1 };
export const press: WithSpringConfig = { duration: 220, dampingRatio: 0.7 };

/** Short and eased. Reanimated jumps to the end by itself under Reduce Motion. */
export function tween(to: number, duration = 240, done?: (finished?: boolean) => void) {
  "worklet";
  return withTiming(to, { duration, easing: out, reduceMotion: ReduceMotion.System }, done);
}
export function spring(to: number, config: WithSpringConfig = snappy, done?: (finished?: boolean) => void) {
  "worklet";
  return withSpring(to, { ...config, reduceMotion: ReduceMotion.System }, done);
}

export const leave = FadeOut.duration(140);
export const leaveUp = FadeOutUp.duration(180);
export const shift = LinearTransition.duration(220).easing(out);

/** Follows `to`. */
export function useFollow(to: number, duration = 220, bouncy = false): SharedValue<number> {
  const v = useSharedValue(to);
  useEffect(() => {
    v.value = bouncy ? spring(to) : tween(to, duration);
  }, [to, duration, bouncy, v]);
  return v;
}

/** 0→1 once, when mounted. `skip` starts at rest. */
export function useEnter(delay = 0, duration = 260, skip = false): SharedValue<number> {
  const v = useSharedValue(skip || motionReduced() ? 1 : 0);
  useEffect(() => {
    if (v.value === 1) return;
    v.value = delay ? withDelay(delay, tween(1, duration)) : tween(1, duration);
    // Only on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return v;
}

/** 0→1 on a loop while active and on screen. */
export function useCycle(ms: number, active = true, bounce = false): SharedValue<number> {
  const v = useSharedValue(0);
  const calm = useReducedMotion();
  const covered = useContext(AvatarsCovered);
  const on = active && !calm && !covered;
  useEffect(() => {
    v.value = 0;
    if (!on) return;
    v.value = withRepeat(withTiming(1, { duration: ms, easing: bounce ? Easing.inOut(Easing.ease) : Easing.linear }), -1, bounce);
    return () => cancelAnimation(v);
  }, [ms, on, bounce, v]);
  return v;
}

/** Keeps something mounted for `ms` after `open` turns false, so it can animate out. */
export function usePresence(open: boolean, ms = 200) {
  const [held, setHeld] = useState(open);
  const calm = useReducedMotion();
  if (open && !held) setHeld(true);
  useEffect(() => {
    if (open || !held) return;
    const t = setTimeout(() => setHeld(false), calm ? 0 : ms);
    return () => clearTimeout(t);
  }, [open, held, ms, calm]);
  return open || held;
}

/** True once `on` has held for `ms`, so brief states don't flash. */
export function useLinger(on: boolean, ms = 700) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return setLate(false);
    const t = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && late;
}

/** Remembers which ids already made their entrance. */
const entered = new Set<string>();
export function useFirstTime(id: string | undefined) {
  const first = useRef<boolean | null>(null);
  if (first.current === null) first.current = !id || !entered.has(id);
  useEffect(() => {
    if (id) entered.add(id);
  }, [id]);
  return first.current;
}
