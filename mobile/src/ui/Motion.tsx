import { useEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View, type DimensionValue, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { tween, useCycle, useFollow } from "../hooks/useAnimate";
import { useReducedMotion } from "../hooks/useMotion";
import { Icon, type IconName } from "./Icon";
import { C, GUTTER, ink } from "./theme";

/** An icon that turns between two angles. */
export function Turn({ on, icon = "right", from = 0, to = 90, size = 13, color = C.muted, weight = 2.4 }: { on: boolean; icon?: IconName; from?: number; to?: number; size?: number; color?: string; weight?: number }) {
  const v = useFollow(on ? 1 : 0, 200);
  const turn = useAnimatedStyle(() => ({ transform: [{ rotate: `${from + (to - from) * v.value}deg` }] }));
  return (
    <Animated.View style={turn}>
      <Icon name={icon} size={size} color={color} weight={weight} />
    </Animated.View>
  );
}

/**
 * Content that unfolds. It rests at its natural height and only clips while moving,
 * so whatever is inside is never cut off once open.
 */
export function Fold({ open, children, gap = 0, style }: { open: boolean; children: ReactNode; gap?: number; style?: StyleProp<ViewStyle> }) {
  const calm = useReducedMotion();
  const [phase, setPhase] = useState<"shut" | "opening" | "open" | "closing">(open ? "open" : "shut");
  const [was, setWas] = useState(open);
  const h = useSharedValue(0);
  const v = useSharedValue(open ? 1 : 0);
  const measured = useRef(0);
  const last = useRef<ReactNode>(children);
  if (open) last.current = children;

  if (was !== open) {
    setWas(open);
    setPhase(calm ? (open ? "open" : "shut") : open ? "opening" : "closing");
  }

  useEffect(() => {
    if (phase === "open") {
      v.value = 1;
      return;
    }
    if (phase === "shut") {
      v.value = 0;
      return;
    }
    h.value = measured.current;
    if (phase === "closing") v.value = tween(0, 180);
    else if (measured.current > 0) v.value = tween(1, 240);
    const t = setTimeout(() => setPhase(phase === "opening" ? "open" : "shut"), phase === "opening" ? 280 : 190);
    return () => clearTimeout(t);
  }, [phase, h, v]);

  const moving = phase === "opening" || phase === "closing";
  // maxHeight rather than height, so at rest the content sizes itself.
  const clip = useAnimatedStyle(() => (moving ? { maxHeight: h.value * v.value, opacity: v.value, marginTop: -gap * (1 - v.value) } : { maxHeight: 100000, opacity: 1, marginTop: 0 }));

  if (phase === "shut") return null;
  return (
    <Animated.View style={[moving && { overflow: "hidden" }, clip]} pointerEvents={phase === "closing" ? "none" : "auto"}>
      <View
        style={[style, s.loose]}
        onLayout={(e) => {
          const next = e.nativeEvent.layout.height;
          measured.current = next;
          h.value = next;
          if (phase === "opening") {
            v.value = tween(1, 240);
          }
        }}
      >
        {open ? children : last.current}
      </View>
    </Animated.View>
  );
}

/** A highlight that slides to `x`. */
export function Glide({ x, width, style }: { x: number; width: number; style?: StyleProp<ViewStyle> }) {
  const v = useFollow(x, 220, true);
  const move = useAnimatedStyle(() => ({ transform: [{ translateX: v.value }] }));
  return <Animated.View style={[style, { width }, move]} />;
}

/** One pane of a tab switch. Hidden panes keep their scroll position. */
export function Pane({ on, side, children }: { on: boolean; side: -1 | 1; children: ReactNode }) {
  const v = useFollow(on ? 1 : 0, 200);
  const move = useAnimatedStyle(() => ({ opacity: v.value, transform: [{ translateX: (1 - v.value) * 14 * side }] }));
  return (
    <Animated.View style={[StyleSheet.absoluteFill, move]} pointerEvents={on ? "auto" : "none"} accessibilityElementsHidden={!on} importantForAccessibility={on ? "auto" : "no-hide-descendants"}>
      {children}
    </Animated.View>
  );
}

// ---------- Skeletons ----------

export function Shimmer({ children, label, style }: { children: ReactNode; label: string; style?: StyleProp<ViewStyle> }) {
  const v = useCycle(800, true, true);
  const fade = useAnimatedStyle(() => ({ opacity: 1 - 0.5 * v.value }));
  return (
    <Animated.View accessible accessibilityRole="progressbar" accessibilityLabel={label} style={[style, fade]}>
      {children}
    </Animated.View>
  );
}

export const Bone = ({ w, h = 11, r = 6 }: { w: DimensionValue; h?: number; r?: number }) => <View style={{ width: w, height: h, borderRadius: r, backgroundColor: ink(0.09) }} />;

export function ListSkeleton({ label = "Loading", rows = 5, face = 38 }: { label?: string; rows?: number; face?: number }) {
  const widths: DimensionValue[] = ["46%", "34%", "52%", "40%", "30%"];
  return (
    <Shimmer label={label} style={{ gap: 22, paddingHorizontal: 12, paddingTop: 12 }}>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Bone w={face} h={face} r={face} />
          <View style={{ flex: 1, gap: 9 }}>
            <Bone w={widths[i % 5]} h={12} />
            <Bone w={i % 2 ? "62%" : "78%"} />
          </View>
        </View>
      ))}
    </Shimmer>
  );
}

export function ChatSkeleton({ label = "Loading chat" }: { label?: string }) {
  const bubble = (w: DimensionValue, h: number, mine?: boolean) => (
    <View style={{ alignSelf: mine ? "flex-end" : "flex-start", width: w, height: h, borderRadius: 18, backgroundColor: ink(mine ? 0.11 : 0.07) }} />
  );
  return (
    <Shimmer label={label} style={{ flex: 1, justifyContent: "flex-end", gap: 14, padding: GUTTER, overflow: "hidden" }}>
      {bubble("58%", 40, true)}
      {bubble("80%", 96)}
      {bubble("100%", 120)}
      {bubble("44%", 40, true)}
      {bubble("70%", 64)}
    </Shimmer>
  );
}

export function LinesSkeleton({ label = "Loading", lines = 4 }: { label?: string; lines?: number }) {
  const widths: DimensionValue[] = ["92%", "78%", "86%", "54%"];
  return (
    <Shimmer label={label} style={{ gap: 12, paddingVertical: 8, alignSelf: "stretch" }}>
      {Array.from({ length: lines }, (_, i) => <Bone key={i} w={widths[i % 4]} h={12} />)}
    </Shimmer>
  );
}

const s = StyleSheet.create({
  loose: { flexShrink: 0 },
});
