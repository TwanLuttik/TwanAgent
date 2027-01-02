import { useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import Svg, { Circle, Defs, LinearGradient, Stop } from "react-native-svg";
import { ui } from "../connect/parts";
import { spring, useFollow } from "../hooks/useAnimate";
import { CAPTAIN_AVATAR_COLORS, newCaptainSeed, type CaptainAvatarColor } from "../lib/avatar";
import { css, tintOf } from "../lib/tint";
import { haptic } from "../platform/native";
import { Avatar, Backdrop } from "../ui/Avatar";
import { Pill, Press, T } from "../ui/controls";
import { C, ink } from "../ui/theme";

const DOT = 28;

function Swatch({ color, on, onPress, disabled }: { color: CaptainAvatarColor; on: boolean; onPress: () => void; disabled?: boolean }) {
  const v = useFollow(on ? 1 : 0, 180, true);
  const ring = useAnimatedStyle(() => ({ opacity: Math.min(1, v.value), transform: [{ scale: 0.8 + 0.2 * v.value }] }));
  return (
    <Press role="radio" state={{ checked: on }} label={color.name} onPress={onPress} disabled={disabled} slop={2} scale={0.88} style={s.swatch}>
      <Animated.View style={[s.ring, ring]} />
      <Svg width={DOT} height={DOT}>
        <Defs>
          <LinearGradient id={color.id} x1="0" y1="0" x2="1" y2="1">
            <Stop offset="0" stopColor={css(color.from)} />
            <Stop offset="1" stopColor={css(color.to)} />
          </LinearGradient>
        </Defs>
        <Circle cx={DOT / 2} cy={DOT / 2} r={DOT / 2} fill={`url(#${color.id})`} />
      </Svg>
    </Press>
  );
}

/** The captain's sphere, its color, and a shuffle. `chat` previews how messages are tinted. */
export function LookPicker({ color, fallback = "", seed, name, onColor, onSeed, chat, disabled }: { color: string; /** Hex of a color outside the palette. */ fallback?: string; seed: number; name?: string; onColor: (id: string) => void; onSeed: (seed: number) => void; chat?: boolean; disabled?: boolean }) {
  const tint = tintOf(color || fallback);
  const pop = useSharedValue(1);
  const bounce = useAnimatedStyle(() => ({ transform: [{ scale: pop.value }] }));
  const [width, setWidth] = useState(0);
  const kick = () => {
    pop.value = 0.86;
    pop.value = spring(1, { duration: 380, dampingRatio: 0.55 });
  };
  const shuffle = () => {
    haptic.light();
    kick();
    onSeed(newCaptainSeed());
  };
  const each = width ? Math.floor(width / 5) : 0;
  return (
    <View style={ui.cluster}>
      <View style={s.stage}>
        <Backdrop a={tint.a} b={tint.b} seed={seed} wash={0.34} dots={0.5} fade={0.95} />
        <Press onPress={shuffle} disabled={disabled} label="Shuffle avatar" scale={0.92}>
          <Animated.View style={bounce}><Avatar tint={tint} seed={seed} size={72} moving glow /></Animated.View>
        </Press>
        <View style={{ flex: 1, gap: 10, alignItems: "flex-start" }}>
          <View style={{ alignSelf: "stretch" }}>
            <T style={s.name} numberOfLines={1}>{name?.trim() || "New captain"}</T>
            <T style={s.sub}>{color ? tint.color.name : "Custom color"}</T>
          </View>
          <Pill icon="shuffle" label="Shuffle" tone="glass" edge={ink(0.14)} disabled={disabled} onPress={shuffle} />
        </View>
      </View>
      <View style={{ padding: 10, backgroundColor: "rgba(10,10,10,0.6)" }}>
        <View style={s.grid} accessibilityRole="radiogroup" accessibilityLabel="Avatar color" onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {each ? CAPTAIN_AVATAR_COLORS.map((c) => (
            <View key={c.id} style={{ width: each, alignItems: "center" }}>
              <Swatch color={c} on={c.id === color} disabled={disabled} onPress={() => {
                if (c.id === color) return;
                haptic.tap();
                kick();
                onColor(c.id);
              }} />
            </View>
          )) : <View style={{ height: 84 }} />}
        </View>
      </View>
      {chat ? (
        <View style={[s.chat, ui.divider]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={[s.bubble, { backgroundColor: C.bubble, borderBottomLeftRadius: 6 }]}><T style={s.said}>On it.</T></View>
          <View style={[s.bubble, { backgroundColor: tint.bubble, borderBottomRightRadius: 6 }]}><T style={[s.said, { color: "#fff" }]}>Can you take this?</T></View>
        </View>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  stage: { flexDirection: "row", alignItems: "center", gap: 18, padding: 18, overflow: "hidden" },
  name: { fontSize: 19, lineHeight: 25, fontWeight: "700", letterSpacing: -0.3 },
  sub: { fontSize: 13, lineHeight: 18, color: C.soft },
  grid: { flexDirection: "row", flexWrap: "wrap", rowGap: 4 },
  swatch: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  ring: { position: "absolute", width: 37, height: 37, borderRadius: 19, borderWidth: 2, borderColor: C.ink },
  chat: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", gap: 8, padding: 12 },
  bubble: { paddingHorizontal: 13, paddingVertical: 8, borderRadius: 17, flexShrink: 1 },
  said: { fontSize: 14, lineHeight: 19 },
});
