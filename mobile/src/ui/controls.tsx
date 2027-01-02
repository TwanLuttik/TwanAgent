import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type AccessibilityRole, type AccessibilityState, type Insets, type StyleProp, type TextInputProps, type TextProps, type TextStyle, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";
import { useConfirm } from "../hooks/useAction";
import { press, spring, tween, useCycle, useEnter, useFirstTime } from "../hooks/useAnimate";
import { useReducedMotion } from "../hooks/useMotion";
import { haptic } from "../platform/native";
import { Icon, type IconName } from "./Icon";
import { alpha, C, ink, roleColors } from "./theme";

export function T({ style, ...p }: TextProps) {
  return <Text maxFontSizeMultiplier={1.5} {...p} style={[s.text, style]} />;
}

type PressProps = { onPress?: () => void; onLongPress?: () => void; style?: StyleProp<ViewStyle>; outer?: StyleProp<ViewStyle>; children: ReactNode; disabled?: boolean; label?: string; hint?: string; scale?: number; selected?: boolean; slop?: number | Insets; role?: AccessibilityRole; state?: AccessibilityState; solid?: boolean };

/** Shrinks and dims under the finger. `solid` keeps it opaque, as glass needs. */
export function Press({ onPress, onLongPress, style, outer, children, disabled, label, hint, scale = 0.96, selected, slop = 6, role = "button", state, solid }: PressProps) {
  const v = useSharedValue(0);
  const calm = useReducedMotion();
  const to = calm ? 1 : scale;
  const dim = solid ? 0 : 0.25;
  const base = disabled ? 0.45 : 1;
  const feel = useAnimatedStyle(() => ({ opacity: base * (1 - dim * v.value), transform: [{ scale: 1 + (to - 1) * v.value }] }));
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, selected, ...state }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      onPressIn={() => (v.value = tween(1, 90))}
      onPressOut={() => (v.value = spring(0, press))}
      hitSlop={slop}
      pressRetentionOffset={12}
      style={outer}
    >
      <Animated.View style={[style, feel]}>{children}</Animated.View>
    </Pressable>
  );
}

/** A full-width row that lights up under the finger. */
export function RowPress({ onPress, onLongPress, longLabel, style, children, disabled, label, fill = "rgba(245,245,245,0)", lit = C.bubble, role = "button", state, hint }: { onPress?: () => void; onLongPress?: () => void; /** Names the long press for screen readers. */ longLabel?: string; style?: StyleProp<ViewStyle>; children: ReactNode; disabled?: boolean; label?: string; fill?: string; lit?: string; role?: AccessibilityRole; state?: AccessibilityState; hint?: string }) {
  const v = useSharedValue(0);
  const glow = useAnimatedStyle(() => ({ opacity: v.value }));
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, ...state }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityActions={onLongPress && longLabel ? [{ name: "longpress", label: longLabel }] : undefined}
      onAccessibilityAction={onLongPress && longLabel ? (e) => e.nativeEvent.actionName === "longpress" && onLongPress() : undefined}
      onPressIn={() => (v.value = tween(1, 60))}
      onPressOut={() => (v.value = tween(0, 220))}
      style={[{ backgroundColor: fill }, style]}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: lit, borderRadius: StyleSheet.flatten(style)?.borderRadius ?? 0 }, glow]} />
      {children}
    </Pressable>
  );
}

type Tone = "plain" | "solid" | "accent" | "danger" | "glass";
const TONES: Record<Tone, { bg: string; fg: string }> = {
  plain: { bg: C.bubble, fg: C.ink },
  solid: { bg: C.ink, fg: C.canvas },
  accent: { bg: C.accent, fg: "#fff" },
  danger: { bg: C.err, fg: "#fff" },
  glass: { bg: "rgba(10,10,10,0.55)", fg: C.ink },
};

export function Pill({ label, icon, onPress, tone = "plain", busy, disabled, large, edge, a11y }: { label?: string; icon?: IconName; onPress: () => void; tone?: Tone; busy?: boolean; disabled?: boolean; large?: boolean; edge?: string; a11y?: string }) {
  const t = TONES[tone];
  return (
    <Press onPress={onPress} disabled={disabled || busy} label={a11y ?? label} style={[s.pill, large && s.pillLarge, !label && s.pillIcon, { backgroundColor: t.bg }, edge ? { borderWidth: 1, borderColor: edge } : null]}>
      {busy ? <ActivityIndicator size="small" color={t.fg} style={{ transform: [{ scale: 0.75 }], height: 16 }} /> : icon ? <Icon name={icon} size={icon === "stop" ? 11 : large ? 17 : 14} color={t.fg} /> : null}
      {label ? <T style={[s.pillText, large && { fontSize: 15.5, lineHeight: 20 }, { color: t.fg }]} numberOfLines={2}>{label}</T> : null}
    </Press>
  );
}

export function StopPill({ onStop, label = "Stop", name, edge }: { onStop: () => Promise<unknown>; label?: string; name: string; edge?: string }) {
  const { phase, press } = useConfirm(onStop);
  return <Pill icon="stop" tone={phase === "idle" ? "glass" : "danger"} edge={phase === "idle" ? edge : undefined} busy={phase === "stopping"} label={phase === "confirm" ? "Confirm" : phase === "stopping" ? "Stopping" : label} a11y={phase === "confirm" ? `Confirm stopping ${name}` : `Stop ${name}`} onPress={press} />;
}

export function Field({ style, onFocus, onBlur, ...p }: TextInputProps) {
  const [on, setOn] = useState(false);
  return (
    <TextInput
      placeholderTextColor={C.faint}
      keyboardAppearance="dark"
      selectionColor={C.accentSoft}
      maxFontSizeMultiplier={1.5}
      {...p}
      onFocus={(e) => { setOn(true); onFocus?.(e); }}
      onBlur={(e) => { setOn(false); onBlur?.(e); }}
      style={[s.field, on && { borderColor: alpha(C.accentSoft, 0.6) }, p.editable === false && { opacity: 0.6 }, style]}
    />
  );
}

/** Fades and rises into place once. With `once`, remounting under the same id doesn't replay it. */
export function Rise({ children, delay = 0, from = 6, x = 0, style, once, skip }: { children: ReactNode; delay?: number; from?: number; x?: number; style?: StyleProp<ViewStyle>; once?: string; skip?: boolean }) {
  const first = useFirstTime(once);
  const v = useEnter(delay, 260, skip || !first);
  const move = useAnimatedStyle(() => ({ opacity: v.value, transform: [{ translateY: (1 - v.value) * from }, { translateX: (1 - v.value) * x }] }));
  return <Animated.View style={[style, move]}>{children}</Animated.View>;
}

export function Section({ title, count, children }: { title: string; count?: string | number; children?: ReactNode }) {
  return (
    <View style={s.section} accessibilityRole="header">
      <T style={s.sectionText} numberOfLines={1}>{title}</T>
      {count !== undefined ? <T style={[s.sectionText, { color: C.muted, fontWeight: "400" }]}>{count}</T> : null}
      <View style={s.hair} />
      {children}
    </View>
  );
}

export function Card({ children, tone, style }: { children: ReactNode; tone?: string; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.card, tone ? { backgroundColor: alpha(tone, 0.1), borderColor: alpha(tone, 0.35) } : null, style]}>{children}</View>;
}

export function Dot({ color, size = 7, pulse }: { color: string; size?: number; pulse?: boolean }) {
  const box = { width: size, height: size, borderRadius: size, backgroundColor: color };
  return pulse ? <Pulsing style={box} /> : <View style={box} />;
}

function Pulsing({ style }: { style: ViewStyle }) {
  const v = useCycle(900, true, true);
  const fade = useAnimatedStyle(() => ({ opacity: 1 - 0.65 * v.value }));
  return <Animated.View style={[style, fade]} />;
}

export function Breathing({ children, style, lines }: { children: ReactNode; style?: StyleProp<TextStyle>; lines?: number }) {
  const v = useCycle(1100, true, true);
  const fade = useAnimatedStyle(() => ({ opacity: 1 - 0.5 * v.value }));
  return (
    <Animated.Text numberOfLines={lines} maxFontSizeMultiplier={1.5} style={[s.text, style, fade]}>
      {children}
    </Animated.Text>
  );
}

export type GlyphState = "todo" | "active" | "done" | "skipped" | "failed" | "stopped" | "waiting";

const ring = (color: string, dash?: string) => <Circle cx="8" cy="8" r="6.2" stroke={color} strokeWidth="1.6" fill="none" strokeDasharray={dash} />;

function Spinner({ size }: { size: number }) {
  const spin = useCycle(1000);
  const turn = useAnimatedStyle(() => ({ transform: [{ rotate: `${spin.value * 360}deg` }] }));
  return (
    <Animated.View style={[{ width: size, height: size }, turn]}>
      <Svg width={size} height={size} viewBox="0 0 16 16">
        {ring(alpha(C.accent, 0.3))}
        <Path d="M8 1.8a6.2 6.2 0 0 1 6.2 6.2" stroke={C.accentSoft} strokeWidth="1.8" fill="none" strokeLinecap="round" />
      </Svg>
    </Animated.View>
  );
}

export function Glyph({ state, size = 16 }: { state: GlyphState; size?: number }) {
  if (state === "active") return <Spinner size={size} />;
  const stroke = { strokeWidth: 1.7, fill: "none", strokeLinecap: "round", strokeLinejoin: "round" } as const;
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16">
      {state === "done" ? (
        <>
          <Circle cx="8" cy="8" r="7" fill={alpha(C.ok, 0.2)} />
          <Path d="M5 8.2l2 2 4-4.2" stroke={C.ok} {...stroke} />
        </>
      ) : state === "failed" ? (
        <>
          <Circle cx="8" cy="8" r="7" fill={alpha(C.err, 0.2)} />
          <Path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" stroke={C.err} {...stroke} />
        </>
      ) : state === "waiting" ? (
        <>
          <Circle cx="8" cy="8" r="7" fill={alpha(C.warn, 0.22)} />
          <Path d="M8 4.8v3.6M8 11h.01" stroke={C.warn} {...stroke} />
        </>
      ) : state === "stopped" ? (
        <>
          {ring(C.muted)}
          <Path d="M6.2 6.2h3.6v3.6H6.2z" fill={C.muted} />
        </>
      ) : state === "skipped" ? (
        <>
          {ring(C.faint)}
          <Path d="M5.5 8h5" stroke={C.faint} {...stroke} />
        </>
      ) : (
        ring(C.faint, "2.6 2.3")
      )}
    </Svg>
  );
}

export function RoleMark({ role, name, size = 20 }: { role: string; name?: string; size?: number }) {
  const c = roleColors(role);
  const letter = (role || name || "?").trim()[0]?.toUpperCase() ?? "?";
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.28, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", borderWidth: size > 28 ? 1 : 0, borderColor: c.edge }}>
      <Text allowFontScaling={false} style={{ color: c.fg, fontSize: size * (size > 28 ? 0.42 : 0.55), fontWeight: "600" }}>{letter}</Text>
    </View>
  );
}

export function Empty({ icon, title, text, children }: { icon: IconName; title: string; text?: string; children?: ReactNode }) {
  return (
    <Rise style={{ alignItems: "center", paddingVertical: 48, paddingHorizontal: 32, gap: 6 }}>
      <View style={s.emptyIcon}><Icon name={icon} size={22} color={C.dim} weight={1.7} /></View>
      <T style={{ fontWeight: "600", fontSize: 16, lineHeight: 22, textAlign: "center" }}>{title}</T>
      {text ? <T style={{ color: C.muted, fontSize: 14, lineHeight: 20, textAlign: "center", maxWidth: 320 }}>{text}</T> : null}
      {children ? <View style={{ marginTop: 12 }}>{children}</View> : null}
    </Rise>
  );
}

export type Tab<K extends string> = { id: K; label: string; icon: IconName; dot?: string; badge?: string };

/** The floating dock with a sliding highlight. */
export function Dock<K extends string>({ tabs, value, onChange, compact }: { tabs: Tab<K>[]; value: K; onChange: (k: K) => void; compact?: boolean }) {
  const [boxes, setBoxes] = useState<Record<string, { x: number; w: number }>>({});
  const x = useSharedValue(0);
  const w = useSharedValue(0);
  const placed = useRef(false);
  const box = boxes[value];
  useEffect(() => {
    if (!box) return;
    x.value = placed.current ? spring(box.x) : box.x;
    w.value = placed.current ? spring(box.w) : box.w;
    placed.current = true;
  }, [box, x, w]);
  const glide = useAnimatedStyle(() => ({ width: w.value, transform: [{ translateX: x.value }] }));
  return (
    <View style={s.dock} accessibilityRole="tablist">
      {box ? <Animated.View style={[s.glide, glide]} /> : null}
      {tabs.map((t) => {
        const on = t.id === value;
        return (
          <Pressable
            key={t.id}
            hitSlop={{ top: 5, bottom: 5 }}
            accessibilityRole="tab"
            accessibilityLabel={t.badge ? `${t.label}, ${t.badge}` : t.label}
            accessibilityState={{ selected: on }}
            onLayout={(e) => {
              const { x: bx, width } = e.nativeEvent.layout;
              setBoxes((b) => (b[t.id]?.x === bx && b[t.id]?.w === width ? b : { ...b, [t.id]: { x: bx, w: width } }));
            }}
            onPress={() => {
              if (on) return;
              haptic.tap();
              onChange(t.id);
            }}
            style={[s.tab, compact && s.tabCompact]}
          >
            <Icon name={t.icon} size={15} color={on ? C.ink : C.dim} />
            <T style={{ fontSize: 13.5, color: on ? C.ink : C.dim, fontWeight: on ? "600" : "500" }}>{t.label}</T>
            {t.badge ? <T style={{ fontSize: 12, color: C.muted, fontVariant: ["tabular-nums"] }}>{t.badge}</T> : null}
            {t.dot && !on ? <Dot color={t.dot} size={6} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  text: { color: C.ink, fontSize: 15, lineHeight: 21 },
  pill: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 36, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 99 },
  pillLarge: { minHeight: 48, paddingHorizontal: 20, gap: 8 },
  pillIcon: { width: 36, paddingHorizontal: 0 },
  pillText: { fontSize: 13.5, lineHeight: 18, fontWeight: "600", flexShrink: 1 },
  field: { backgroundColor: ink(0.06), borderWidth: 1, borderColor: C.hair, borderRadius: 12, minHeight: 44, paddingHorizontal: 13, paddingVertical: 10, color: C.ink, fontSize: 15 },
  section: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 6, marginBottom: 10 },
  sectionText: { fontSize: 12.5, lineHeight: 16, fontWeight: "600", color: C.dim, flexShrink: 1 },
  hair: { flex: 1, height: 1, backgroundColor: C.hair },
  emptyIcon: { width: 52, height: 52, borderRadius: 26, backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair, alignItems: "center", justifyContent: "center", marginBottom: 8 },
  card: { backgroundColor: C.fill, borderRadius: 14, padding: 12, borderWidth: 1, borderColor: "transparent" },
  dock: { flexDirection: "row", padding: 4, borderRadius: 99, backgroundColor: C.glass, borderWidth: 1, borderColor: ink(0.1), boxShadow: "0 8px 24px -8px rgba(0,0,0,0.8)" },
  glide: { position: "absolute", top: 4, bottom: 4, left: 0, borderRadius: 99, backgroundColor: ink(0.12) },
  tab: { flexDirection: "row", alignItems: "center", gap: 6, height: 34, paddingHorizontal: 14 },
  tabCompact: { gap: 5, paddingHorizontal: 11 },
});
