import { memo, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useFrameCallback, useSharedValue, type SharedValue } from "react-native-reanimated";
import { useFollow } from "../hooks/useAnimate";
import { useReducedMotion } from "../hooks/useMotion";
import { css, mix, type RGB } from "../lib/tint";
import { C } from "../ui/theme";

const BAR = 3;
const STEP = 5.5;
const HEIGHT = 30;
/** Seconds between samples of the ripple. */
const TICK = 0.055;
const DEPTH = 32;

type Props = { level: SharedValue<number>; from: RGB; to: RGB; finishing: boolean; waiting: boolean };

/**
 * Live microphone loudness. Sound enters in the middle and ripples outward.
 * Everything after the raw level runs on the UI thread.
 */
export const Waveform = memo(function Waveform({ level, from, to, finishing, waiting }: Props) {
  const calm = useReducedMotion();
  const [width, setWidth] = useState(0);
  let count = Math.max(0, Math.min(DEPTH * 2 - 1, Math.floor(width / STEP)));
  if (count % 2 === 0 && count > 0) count--;
  return (
    <View style={s.box} onLayout={(e) => setWidth(e.nativeEvent.layout.width)} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {count > 0 ? calm ? <Still level={level} count={count} color={css(from)} finishing={finishing} /> : <Live level={level} count={count} from={from} to={to} finishing={finishing} waiting={waiting} /> : null}
    </View>
  );
});

function Live({ level, count, from, to, finishing, waiting }: Props & { count: number }) {
  const smooth = useSharedValue(0);
  const clock = useSharedValue(0);
  const acc = useSharedValue(0);
  const trail = useSharedValue<number[]>(new Array(DEPTH).fill(0));
  const settle = useFollow(finishing ? 1 : 0, 320);
  const awake = useFollow(waiting ? 0.35 : 1, 260);

  useFrameCallback((f) => {
    const dt = Math.min(0.05, (f.timeSincePreviousFrame ?? 16) / 1000);
    clock.value += dt;
    const goal = level.value;
    const now = smooth.value;
    // Quick to rise, slow to fall.
    const rate = goal > now ? 28 : 7;
    const next = now + (goal - now) * (1 - Math.exp(-rate * dt));
    smooth.value = next;
    acc.value += dt;
    if (acc.value >= TICK) {
      acc.value = acc.value % TICK;
      const t = trail.value.slice(0, DEPTH - 1);
      t.unshift(next);
      trail.value = t;
    }
  });

  const mid = (count - 1) / 2;
  return (
    <View style={s.row}>
      {Array.from({ length: count }, (_, i) => {
        const off = Math.abs(i - mid);
        return <Bar key={i} i={i} off={off} edge={off / Math.max(1, mid)} color={css(mix(from, to, off / Math.max(1, mid)))} trail={trail} smooth={smooth} acc={acc} clock={clock} settle={settle} awake={awake} count={count} />;
      })}
    </View>
  );
}

type BarProps = { i: number; off: number; edge: number; count: number; color: string; trail: SharedValue<number[]>; smooth: SharedValue<number>; acc: SharedValue<number>; clock: SharedValue<number>; settle: SharedValue<number>; awake: SharedValue<number> };

const Bar = memo(function Bar({ i, off, edge, count, color, trail, smooth, acc, clock, settle, awake }: BarProps) {
  // Each bar answers a little differently, so the two halves aren't mirror images.
  const grain = 0.72 + 0.28 * Math.abs(Math.sin(i * 12.9898));
  const phase = i * 1.7;
  const shape = Math.pow(Math.cos(edge * 1.45), 0.9);
  const style = useAnimatedStyle(() => {
    const t = clock.value;
    const k = Math.min(DEPTH - 1, Math.floor(off * 0.8));
    const list = trail.value;
    const a = k === 0 ? smooth.value : list[k - 1] ?? 0;
    const b = k === 0 ? smooth.value : list[k] ?? 0;
    const v = b + (a - b) * Math.min(1, acc.value / TICK);
    const flutter = 0.86 + 0.14 * Math.sin(t * 11 + phase);
    const loud = v * shape * grain * flutter * awake.value;
    // A calm shimmer while it's quiet.
    const calmWave = 0.5 + 0.5 * Math.sin(t * 2.2 - i * 0.45);
    const hush = (1 - Math.min(1, v * 4)) * calmWave;
    const live = BAR + 2.5 * hush * (0.4 + shape) + (HEIGHT - BAR) * Math.min(1, loud * 1.15);
    // While finishing, a soft pulse sweeps across.
    const x = i / Math.max(1, count - 1);
    const head = ((t * 0.9) % 1.4) - 0.2;
    const sweep = Math.max(0, 1 - Math.abs(x - head) * 4.5);
    const rest = BAR + 7 * sweep * sweep;
    const m = settle.value;
    const liveAlpha = (0.28 + 0.18 * hush + 0.72 * Math.min(1, loud * 1.8)) * (0.55 + 0.45 * shape) * (0.5 + 0.5 * awake.value);
    const restAlpha = 0.2 + 0.6 * sweep;
    return {
      height: live + (rest - live) * m,
      opacity: Math.min(1, liveAlpha + (restAlpha - liveAlpha) * m),
    };
  });
  return <Animated.View style={[s.bar, { backgroundColor: color }, style]} />;
});

/** Reduced motion: a fixed meter that steps a few times a second. */
function Still({ level, count, color, finishing }: { level: SharedValue<number>; count: number; color: string; finishing: boolean }) {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (finishing) return;
    const t = setInterval(() => setStep(Math.round(level.value * 6) / 6), 250);
    return () => clearInterval(t);
  }, [level, finishing]);
  const mid = (count - 1) / 2;
  return (
    <View style={s.row}>
      {Array.from({ length: count }, (_, i) => {
        const edge = Math.abs(i - mid) / Math.max(1, mid);
        const on = !finishing && step > 0 && edge <= step;
        return <View key={i} style={[s.bar, { height: on ? 8 + 14 * step * (1 - edge * 0.6) : BAR + 1, backgroundColor: finishing ? C.muted : color, opacity: on ? 1 : 0.3 }]} />;
      })}
    </View>
  );
}

const s = StyleSheet.create({
  box: { flex: 1, height: HEIGHT, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: STEP - BAR },
  bar: { width: BAR, borderRadius: BAR / 2 },
});
