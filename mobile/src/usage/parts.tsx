import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { tween } from "../hooks/useAnimate";
import { motionReduced } from "../hooks/useMotion";
import { haptic } from "../platform/native";
import type { UsageProvider } from "../protocol/types";
import { Dot, T } from "../ui/controls";
import { Glide } from "../ui/Motion";
import { ProviderMark } from "../ui/ProviderMark";
import { C, ink } from "../ui/theme";

export const NUM = { fontVariant: ["tabular-nums" as const] };

/** A few equal choices with a sliding highlight. */
export function Segments<K extends string>({ label, items, value, onChange, off, style, small }: { label: string; items: { id: K; label: string }[]; value: K; onChange: (k: K) => void; off?: K; style?: StyleProp<ViewStyle>; small?: boolean }) {
  const [width, setWidth] = useState(0);
  const each = width / items.length;
  const at = items.findIndex((i) => i.id === value);
  return (
    <View style={[s.track, small && { height: 30 }, style]} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <View style={{ flex: 1, flexDirection: "row" }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {each > 0 && at >= 0 ? <Glide x={at * each} width={each} style={s.glide} /> : null}
        {items.map((i) => {
          const on = i.id === value;
          const disabled = i.id === off;
          return (
            <Pressable
              key={i.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: on, disabled }}
              accessibilityLabel={`${label}: ${i.label}`}
              disabled={disabled}
              hitSlop={{ top: 6, bottom: 6 }}
              onPress={() => {
                if (on) return;
                haptic.tap();
                onChange(i.id);
              }}
              style={s.seg}
            >
              <T numberOfLines={1} maxFontSizeMultiplier={1.2} style={[s.segText, small && { fontSize: 12.5 }, on && { color: C.ink, fontWeight: "600" }, disabled && { color: ink(0.25) }]}>{i.label}</T>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** A share of a track that grows into place. */
export function Fill({ share, color, opacity = 1, radius = 99 }: { share: number; color: string; opacity?: number; radius?: number }) {
  const to = Math.max(0, Math.min(1, share || 0));
  const v = useSharedValue(motionReduced() ? to : 0);
  useEffect(() => {
    v.value = tween(to, 420);
  }, [to, v]);
  const grow = useAnimatedStyle(() => ({ width: `${v.value * 100}%` }));
  return <Animated.View style={[{ position: "absolute", left: 0, top: 0, bottom: 0, minWidth: to > 0 ? 3 : 0, borderRadius: radius, backgroundColor: color, opacity }, grow]} />;
}

export function Block({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <View style={{ gap: 10 }}>
      <View style={s.head}>
        <T accessibilityRole="header" style={s.title}>{title}</T>
        {right}
      </View>
      {children}
    </View>
  );
}

export function Panel({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.panel, style]}>{children}</View>;
}

export function Mark({ provider, size = 15 }: { provider: UsageProvider; size?: number }) {
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      {provider === "other" ? <Dot color={C.faint} size={8} /> : <ProviderMark provider={provider} size={size} />}
    </View>
  );
}

export const u = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  small: { fontSize: 12.5, lineHeight: 17, color: C.muted, ...NUM },
  tiny: { fontSize: 11.5, lineHeight: 15, color: C.muted, ...NUM },
  body: { fontSize: 14, lineHeight: 19, ...NUM },
  rule: { height: 1, backgroundColor: C.hair },
});

const s = StyleSheet.create({
  track: { height: 34, padding: 3, borderRadius: 11, borderCurve: "continuous", backgroundColor: ink(0.06) },
  glide: { position: "absolute", top: 0, bottom: 0, left: 0, borderRadius: 8, borderCurve: "continuous", backgroundColor: ink(0.14) },
  seg: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 2 },
  segText: { fontSize: 13.5, lineHeight: 18, color: C.dim, fontWeight: "500", ...NUM },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, minHeight: 24 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: "600", letterSpacing: -0.2 },
  panel: { backgroundColor: C.fill, borderRadius: 16, borderCurve: "continuous", padding: 14 },
});
