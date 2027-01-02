import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import type { CaptainRef } from "../client/types";
import { tintOf, type Tint } from "../lib/tint";
import { haptic } from "../platform/native";
import type { Approval, Choice, Member, Run } from "../protocol/types";
import { Avatar } from "../ui/Avatar";
import { T } from "../ui/controls";
import { Icon, type IconName } from "../ui/Icon";
import { Turn } from "../ui/Motion";
import { alpha, C, ink } from "../ui/theme";

export type FeedActions = {
  tint: Tint;
  captain: string;
  /** Absent while a question waits. */
  send?: (text: string) => void;
  openMember: (id: string) => void;
  find: (id: string, name: string) => CaptainRef | undefined;
  openCaptain: (r: CaptainRef) => void;
};
export type FeedNow = { members: Map<string, Member>; approvals: Approval[]; busy: boolean; choice: Choice | null; runs: Map<string, Run> };

export const Actions = createContext<FeedActions>(null!);
export const Now = createContext<FeedNow>({ members: new Map(), approvals: [], busy: false, choice: null, runs: new Map() });
export const useActions = () => useContext(Actions);
export const useFeedNow = () => useContext(Now);

/** Open state that follows `auto` until the reader toggles it. */
export function useFold(auto = false): [boolean, () => void] {
  const [set, setSet] = useState<boolean | null>(null);
  const open = set ?? auto;
  return [open, () => { haptic.tap(); setSet(!open); }];
}

/** Ignores repeat taps for a moment. */
export function useLatch(ms = 6000): [boolean, () => void] {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const t = setTimeout(() => setOn(false), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return [on, () => setOn(true)];
}

export function Chevron({ open, size = 13, color = C.muted }: { open: boolean; size?: number; color?: string }) {
  return <Turn on={open} size={size} color={color} />;
}

export function Panel({ children, tone, style }: { children: ReactNode; tone?: string; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.panel, tone ? { backgroundColor: alpha(tone, 0.08), borderColor: alpha(tone, 0.32) } : null, style]}>{children}</View>;
}

/** A quiet control under a card. */
export function Chip({ label, icon, fold, on, color, onPress, disabled, children }: { label?: string; icon?: IconName; fold?: boolean; on?: boolean; color?: string; onPress?: () => void; disabled?: boolean; children?: ReactNode }) {
  const fg = color ?? (on ? C.ink : C.dim);
  const body = (
    <>
      {fold !== undefined ? <Chevron open={fold} size={11} color={fg} /> : icon ? <Icon name={icon} size={12} color={fg} /> : null}
      {label ? <T style={[s.chipText, { color: fg }]} numberOfLines={1}>{label}</T> : null}
      {children}
    </>
  );
  if (!onPress) return <View style={s.chip}>{body}</View>;
  return (
    <Pressable onPress={onPress} disabled={disabled} hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }} accessibilityRole="button" accessibilityState={{ expanded: fold ?? on, disabled }} style={({ pressed }) => [s.chip, (on || pressed) && { backgroundColor: ink(0.1) }, disabled && { opacity: 0.45 }]}>
      {body}
    </Pressable>
  );
}

export function Face({ who, name, size = 20, moving }: { who?: CaptainRef; name: string; size?: number; moving?: boolean }) {
  if (who) return <Avatar tint={tintOf(who.captain)} seed={who.captain.seed} size={size} moving={moving} />;
  return (
    <View style={{ width: size, height: size, borderRadius: size, backgroundColor: ink(0.14), alignItems: "center", justifyContent: "center" }}>
      <T allowFontScaling={false} style={{ fontSize: size * 0.5, lineHeight: size * 0.65, fontWeight: "600" }}>{name.trim()[0]?.toUpperCase() || "C"}</T>
    </View>
  );
}

export const bits = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 14, lineHeight: 20, fontWeight: "600", flexShrink: 1 },
  meta: { fontSize: 12, lineHeight: 16, color: C.muted, fontVariant: ["tabular-nums"] },
  line: { fontSize: 13, lineHeight: 18, color: C.muted },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 2, rowGap: 2, marginHorizontal: -7 },
  drawer: { backgroundColor: ink(0.05), borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8 },
});

const s = StyleSheet.create({
  panel: { backgroundColor: C.fill, borderRadius: 14, borderWidth: 1, borderColor: C.hair, overflow: "hidden" },
  chip: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 32, maxWidth: "100%", paddingHorizontal: 7, borderRadius: 8 },
  chipText: { flexShrink: 1, fontSize: 12.5, lineHeight: 16, fontWeight: "500", fontVariant: ["tabular-nums"] },
});
