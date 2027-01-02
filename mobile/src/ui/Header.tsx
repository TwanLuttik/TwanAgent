import type { ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from "expo-glass-effect";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Press, T } from "./controls";
import { Icon, type IconName } from "./Icon";
import { C, GUTTER, ink } from "./theme";

export const hasGlass = Platform.OS === "ios" && isGlassEffectAPIAvailable() && isLiquidGlassAvailable();
export const CONTROL = 44;

/** Liquid Glass where iOS has it, a frosted fill elsewhere. */
export function Glass({ style, children, interactive, tint, plain }: { style?: StyleProp<ViewStyle>; children?: ReactNode; interactive?: boolean; tint?: string; plain?: boolean }) {
  if (hasGlass && !plain)
    return (
      <GlassView glassEffectStyle="regular" colorScheme="dark" isInteractive={interactive} tintColor={tint} style={style}>
        {children}
      </GlassView>
    );
  return <View style={[s.frost, style]}>{children}</View>;
}

/** A round header control. */
export function RoundButton({ icon, label, onPress, onLongPress, hint, badge, size = CONTROL, weight = 2.2, plain }: { icon: IconName; label: string; onPress: () => void; onLongPress?: () => void; hint?: string; badge?: number; size?: number; weight?: number; /** For controls that fade in and out. */ plain?: boolean }) {
  const box = { minWidth: size, height: size, borderRadius: size / 2 };
  const body = (
    <Glass interactive plain={plain} style={[s.round, box, badge ? { paddingLeft: 8, paddingRight: 12 } : null]}>
      <View style={icon === "back" ? { marginLeft: -2 } : null}>
        <Icon name={icon} size={size < 40 ? 18 : 21} weight={weight} />
      </View>
      {badge ? (
        <View style={s.badge}>
          <T maxFontSizeMultiplier={1.1} style={s.badgeText}>{badge > 9 ? "9+" : badge}</T>
        </View>
      ) : null}
    </Glass>
  );
  // Interactive glass answers the touch itself and dislikes fading parents.
  if (hasGlass && !plain)
    return (
      <Pressable onPress={onPress} onLongPress={onLongPress} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint} hitSlop={6}>
        {body}
      </Pressable>
    );
  return (
    <Press onPress={onPress} onLongPress={onLongPress} label={label} hint={hint} scale={0.9}>
      {body}
    </Press>
  );
}

export function BackButton({ onPress, onLongPress, to, badge }: { onPress: () => void; onLongPress?: () => void; to?: string; badge?: number }) {
  const label = to ? `Back to ${to}` : "Back";
  return (
    <RoundButton
      icon={Platform.OS === "android" ? "arrowLeft" : "back"}
      label={badge ? `${label}. ${badge} other ${badge === 1 ? "captain needs" : "captains need"} you` : label}
      hint={onLongPress ? "Hold to go back to all captains" : undefined}
      onPress={onPress}
      onLongPress={onLongPress}
      badge={badge}
      weight={2.4}
    />
  );
}

/** The bar atop a pushed screen: back, who it is about, and one action. */
export function Header({ back, backdrop, lead, title, sub, subColor, subLines = 1, path, right, children, onTitle, titleHint, chevron = true }: { /** Makes the lead and title one button. */ onTitle?: () => void; chevron?: boolean; titleHint?: string; back: ReactNode; backdrop?: ReactNode; lead?: ReactNode; title: string; sub?: string; /** Keeps the end of a long file name and folder in view. */ path?: boolean; subColor?: string; subLines?: number; right?: ReactNode; children?: ReactNode }) {
  const insets = useSafeAreaInsets();
  const label = sub ? `${title}. ${sub}` : title;
  const name = <T style={[s.title, { flexShrink: 1 }]} numberOfLines={1} ellipsizeMode={path ? "middle" : undefined} maxFontSizeMultiplier={1.25}>{title}</T>;
  const who = (
    <>
      {lead}
      <View style={{ flex: 1 }}>
        {onTitle && chevron ? <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>{name}<Icon name="right" size={13} color={C.dim} weight={2.6} /></View> : name}
        {sub ? <T style={[s.sub, subColor ? { color: subColor } : null]} numberOfLines={subLines} ellipsizeMode={path ? "head" : undefined} maxFontSizeMultiplier={1.25}>{sub}</T> : null}
      </View>
    </>
  );
  return (
    <View style={{ paddingTop: insets.top + 4, paddingHorizontal: GUTTER - 2, paddingBottom: 10 }}>
      {backdrop}
      <View style={s.bar}>
        {back}
        {onTitle ? (
          <Press onPress={onTitle} label={label} hint={titleHint} scale={0.98} slop={4} outer={{ flex: 1 }} style={[s.who, { flex: 0 }]}>{who}</Press>
        ) : (
          <View style={s.who} accessible accessibilityRole="header" accessibilityLabel={label}>{who}</View>
        )}
        {right}
      </View>
      {children}
    </View>
  );
}

const s = StyleSheet.create({
  frost: { backgroundColor: "rgba(28,28,30,0.72)", borderWidth: StyleSheet.hairlineWidth * 2, borderColor: ink(0.14) },
  round: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2 },
  badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 5, backgroundColor: C.warn, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 12, lineHeight: 16, fontWeight: "700", color: "#1a1000", fontVariant: ["tabular-nums"] },
  bar: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: CONTROL + 4 },
  who: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: "600", letterSpacing: -0.3 },
  sub: { fontSize: 13, lineHeight: 17, color: C.dim },
});
