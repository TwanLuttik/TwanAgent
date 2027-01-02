import { memo, useState, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, TextInput } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useConfirm } from "../hooks/useAction";
import { useEnter, useFollow } from "../hooks/useAnimate";
import { useDraft } from "../hooks/useDraft";
import { haptic } from "../platform/native";
import { Press, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { C } from "../ui/theme";

const LIMIT = 20000;

function Pop({ children }: { children: ReactNode }) {
  const v = useEnter(0, 160);
  const move = useAnimatedStyle(() => ({ opacity: 0.4 + 0.6 * v.value, transform: [{ scale: 0.8 + 0.2 * v.value }] }));
  return <Animated.View style={move}>{children}</Animated.View>;
}

export const Composer = memo(function Composer({ id, name, fill, running, queues = running, offline, onSend, onStop, onFocus }: { id: string; name: string; fill: string; running: boolean; queues?: boolean; offline?: boolean; onSend: (t: string) => void; onStop: () => Promise<unknown>; onFocus?: () => void }) {
  const [text, change] = useDraft(id);
  const [focused, setFocused] = useState(false);
  const stop = useConfirm(onStop);
  const ready = !!text.trim();
  const lit = useFollow(focused ? 1 : 0, 180);
  const edge = useAnimatedStyle(() => ({ borderColor: `rgba(245,245,245,${0.1 + 0.14 * lit.value})` }));
  const send = () => {
    if (!ready) return;
    haptic.light();
    onSend(text);
    change("");
  };
  const mode = running && !ready ? "stop" : ready ? "send" : "idle";
  return (
    <Animated.View style={[s.box, edge]}>
      <TextInput
        value={text}
        onChangeText={change}
        onFocus={() => {
          setFocused(true);
          onFocus?.();
        }}
        onBlur={() => setFocused(false)}
        placeholder={offline ? `Message ${name} (offline)` : queues ? `Queue a message for ${name}` : `Message ${name}`}
        placeholderTextColor={C.faint}
        multiline
        maxLength={LIMIT}
        keyboardAppearance="dark"
        selectionColor={C.accentSoft}
        style={s.input}
        maxFontSizeMultiplier={1.5}
        accessibilityLabel={`Message ${name}`}
      />
      {text.length > LIMIT - 1000 ? <T style={s.left}>{LIMIT - text.length}</T> : null}
      <Pop key={mode}>
        {mode === "stop" ? (
          <Press onPress={stop.press} disabled={stop.phase === "stopping"} label={stop.phase === "confirm" ? "Confirm stop" : "Stop all work"} scale={0.9} style={[s.btn, { backgroundColor: stop.phase === "idle" ? C.bubble : C.err }, stop.phase === "confirm" && { paddingHorizontal: 13 }]}>
            {stop.phase === "stopping" ? <ActivityIndicator size="small" color="#fff" /> : <Icon name="stop" size={13} color="#fff" />}
            {stop.phase === "confirm" ? <T style={{ fontSize: 13.5, fontWeight: "600", color: "#fff" }}>Stop all</T> : null}
          </Press>
        ) : (
          <Press onPress={send} disabled={!ready} label="Send" scale={0.88} style={[s.btn, { backgroundColor: ready ? fill : C.bubble }]}>
            <Icon name="up" size={18} color="#fff" weight={2.4} />
          </Press>
        )}
      </Pop>
    </Animated.View>
  );
});

const s = StyleSheet.create({
  box: { flexDirection: "row", alignItems: "flex-end", gap: 6, padding: 5, paddingLeft: 16, borderRadius: 24, backgroundColor: C.glass, borderWidth: 1 },
  input: { flex: 1, color: C.ink, fontSize: 16, lineHeight: 21, maxHeight: 132, paddingTop: 7, paddingBottom: 8 },
  left: { fontSize: 11.5, lineHeight: 16, color: C.warn, alignSelf: "center", fontVariant: ["tabular-nums"] },
  btn: { minWidth: 36, height: 36, borderRadius: 18, flexDirection: "row", gap: 5, alignItems: "center", justifyContent: "center" },
});
