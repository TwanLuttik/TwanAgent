import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, BackHandler, Keyboard, StyleSheet, TextInput, View } from "react-native";
import Animated, { interpolateColor, useAnimatedStyle } from "react-native-reanimated";
import { useConfirm } from "../hooks/useAction";
import { useEnter, useFollow } from "../hooks/useAnimate";
import { useDictation, type DictationScope } from "../hooks/useDictation";
import { useDraft } from "../hooks/useDraft";
import { css, type Tint } from "../lib/tint";
import { haptic } from "../platform/native";
import { Press, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Fold } from "../ui/Motion";
import { C } from "../ui/theme";
import { DictationBar, DictationPreview, DictationProblem, LanguageSheet, MicButton } from "./Dictation";

const LIMIT = 20000;
type Range = { start: number; end: number };

function Pop({ children }: { children: ReactNode }) {
  const v = useEnter(0, 160);
  const move = useAnimatedStyle(() => ({ opacity: 0.4 + 0.6 * v.value, transform: [{ scale: 0.8 + 0.2 * v.value }] }));
  return <Animated.View style={move}>{children}</Animated.View>;
}

type Props = { id: string; name: string; tint: Tint; running: boolean; queues?: boolean; offline?: boolean; voice?: DictationScope; onSend: (t: string) => void; onStop: () => Promise<unknown>; onFocus?: () => void };

export const Composer = memo(function Composer({ id, name, tint, running, queues = running, offline, voice, onSend, onStop, onFocus }: Props) {
  const [text, change] = useDraft(id);
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState<Range | undefined>();
  const [picking, setPicking] = useState(false);
  const range = useRef<Range | null>(null);
  const typing = useRef(false);
  const stop = useConfirm(onStop);
  const ready = !!text.trim();

  const c = useDictation(id, voice, onSend, (at) => {
    range.current = { start: at, end: at };
    setCaret({ start: at, end: at });
  });
  const { phase, preview, problem } = c.state;
  const talking = phase !== "idle";
  const heard = !!(preview.settled || preview.pending);

  useEffect(() => {
    if (!caret) return;
    const t = setTimeout(() => setCaret(undefined), 120);
    return () => clearTimeout(t);
  }, [caret]);

  const active = voice?.active ?? true;
  useEffect(() => {
    if (!active) setPicking(false);
  }, [active]);
  useEffect(() => {
    if (!talking) return;
    onFocus?.();
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      c.d.cancel();
      return true;
    });
    return () => sub.remove();
  }, [talking, c.d, onFocus]);

  const demoSheet = voice?.preview === "languages" && phase === "listening";
  useEffect(() => {
    if (demoSheet) setPicking(true);
  }, [demoSheet]);

  const lit = useFollow(focused ? 1 : 0, 180);
  const glow = useFollow(talking ? 1 : 0, 260);
  const shown = useFollow(talking ? 0 : 1, 200);
  const rim = css(tint.markRgb, 0.45);
  const edge = useAnimatedStyle(() => ({ borderColor: interpolateColor(glow.value, [0, 1], [`rgba(245,245,245,${(0.1 + 0.14 * lit.value).toFixed(3)})`, rim]) }));
  const fade = useAnimatedStyle(() => ({ opacity: shown.value }));

  const send = () => {
    if (talking) return c.d.finish(true);
    if (!ready) return;
    haptic.light();
    onSend(text);
    change("");
    range.current = null;
  };
  // A field nobody touched reports its caret at the start.
  const selection = () => (typing.current && range.current ? range.current : undefined);
  const languages = () => {
    Keyboard.dismiss();
    c.prepare();
    setPicking(true);
  };
  const mode = talking ? (heard ? "send" : "idle") : running && !ready ? "stop" : ready ? "send" : "idle";
  const canSend = talking ? heard && phase === "listening" : ready;

  return (
    <View>
      <Fold open={!!problem}>
        {problem ? (
          <View style={{ paddingBottom: 8 }}>
            <DictationProblem problem={problem} onDismiss={() => c.d.dismiss()} onRetry={() => void c.d.start(selection())} onLanguages={languages} />
          </View>
        ) : null}
      </Fold>
      <Animated.View style={[s.box, edge]}>
        <Fold open={talking}>{talking ? <DictationPreview c={c} onLanguages={languages} /> : null}</Fold>
        <View style={s.row}>
          {/* Stays mounted while dictating, so an open keyboard stays open. */}
          <Animated.View style={[talking ? s.away : s.field, fade]} pointerEvents={talking ? "none" : "auto"} accessibilityElementsHidden={talking} importantForAccessibility={talking ? "no-hide-descendants" : "auto"}>
            <TextInput
              value={text}
              onChangeText={(t) => {
                if (!talking) change(t);
              }}
              selection={caret}
              onSelectionChange={(e) => {
                if (typing.current && !talking) range.current = e.nativeEvent.selection;
              }}
              onFocus={() => {
                typing.current = true;
                setFocused(true);
                onFocus?.();
              }}
              onBlur={() => {
                typing.current = false;
                setFocused(false);
              }}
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
          </Animated.View>
          {talking ? <DictationBar c={c} tint={tint} /> : null}
          {!talking && text.length > LIMIT - 1000 ? <T style={s.left}>{LIMIT - text.length}</T> : null}
          {voice ? <MicButton c={c} tint={tint} lead={!ready} selection={selection} /> : null}
          <Pop key={mode}>
            {mode === "stop" ? (
              <Press onPress={stop.press} disabled={stop.phase === "stopping"} label={stop.phase === "confirm" ? "Confirm stop" : "Stop all work"} scale={0.9} style={[s.btn, { backgroundColor: stop.phase === "idle" ? C.bubble : C.err }, stop.phase === "confirm" && { paddingHorizontal: 13 }]}>
                {stop.phase === "stopping" ? <ActivityIndicator size="small" color="#fff" /> : <Icon name="stop" size={13} color="#fff" />}
                {stop.phase === "confirm" ? <T style={{ fontSize: 13.5, fontWeight: "600", color: "#fff" }}>Stop all</T> : null}
              </Press>
            ) : (
              <Press onPress={send} disabled={!canSend} label={talking ? "Finish dictation and send" : "Send"} scale={0.88} slop={{ top: 6, bottom: 6, left: 2, right: 6 }} style={[s.btn, { backgroundColor: mode === "send" ? tint.bubble : C.bubble }]}>
                <Icon name="up" size={18} color="#fff" weight={2.4} />
              </Press>
            )}
          </Pop>
        </View>
      </Animated.View>
      {voice ? <LanguageSheet c={c} open={picking} onClose={() => setPicking(false)} onPicked={() => { if (c.d.getState().phase === "idle") void c.d.start(); }} /> : null}
    </View>
  );
});

const s = StyleSheet.create({
  box: { padding: 5, borderRadius: 24, backgroundColor: C.glass, borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 6 },
  field: { flex: 1, paddingLeft: 11 },
  away: { position: "absolute", left: 0, right: 90, bottom: 0, height: 36, overflow: "hidden" },
  input: { color: C.ink, fontSize: 16, lineHeight: 21, maxHeight: 132, paddingTop: 7, paddingBottom: 8 },
  left: { fontSize: 11.5, lineHeight: 16, color: C.warn, alignSelf: "center", fontVariant: ["tabular-nums"] },
  btn: { minWidth: 36, height: 36, borderRadius: 18, flexDirection: "row", gap: 5, alignItems: "center", justifyContent: "center" },
});
