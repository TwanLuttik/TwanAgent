import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, Switch, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import type { Problem } from "../dictation/controller";
import { languageList, languageName, shortName } from "../dictation/languages";
import { clockLabel, MAX_DICTATION_MS, previewTail } from "../dictation/text";
import { press, spring, tween, useEnter, useFollow } from "../hooks/useAnimate";
import type { DictationControls, LanguageControls } from "../hooks/useDictation";
import { useNow, useReducedMotion } from "../hooks/useMotion";
import { css, fitLuminance, mix, type Tint } from "../lib/tint";
import { Breathing, Dot, Glyph, Press, RowPress, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Sheet, SheetScroll } from "../ui/Sheet";
import { alpha, C, ink } from "../ui/theme";
import { Waveform } from "./Waveform";

const WHITE = [255, 255, 255] as const;

/** Above the controls: language, status, and the words heard so far. */
export function DictationPreview({ c, onLanguages }: { c: DictationControls; onLanguages: () => void }) {
  const { phase, preview, holding, sending, onDevice } = c.state;
  const { settled, pending } = previewTail(preview, 170);
  const finishing = phase === "finishing";
  const chips = c.quick.slice(0, 3);
  if (!chips.includes(c.locale)) chips[chips.length - 1] = c.locale;
  const status = finishing ? (sending ? "Sending…" : "Finishing…") : phase === "starting" ? "Starting…" : holding ? "Release to finish" : onDevice === true ? "On device" : onDevice === false ? "Online" : "";
  return (
    <View style={s.top}>
      <View style={s.head}>
        <View style={[s.langs, finishing && { opacity: 0.4 }]} pointerEvents={finishing ? "none" : "auto"}>
          {chips.map((l) => {
            const on = l === c.locale;
            return (
              <Press key={l} onPress={() => (on ? onLanguages() : c.choose(l))} selected={on} label={`Dictate in ${languageName(l)}`} slop={4} style={[s.chip, on && s.chipOn]}>
                <T style={[s.chipText, on && { color: C.ink }]}>{shortName(l, chips)}</T>
              </Press>
            );
          })}
          <Press onPress={onLanguages} label="More languages" slop={4} style={s.chip}>
            <Icon name="globe" size={13} color={C.dim} />
            <Icon name="down" size={10} color={C.dim} weight={2.6} />
          </Press>
        </View>
        <View style={s.status}>
          {finishing ? <Glyph state="active" size={13} /> : phase === "listening" && !holding && onDevice ? <Icon name="shield" size={12} color={C.muted} /> : null}
          <T style={s.statusText} numberOfLines={1} accessibilityLiveRegion="polite">{status}</T>
        </View>
      </View>
      <View style={s.words}>
        {settled || pending ? (
          <View style={s.clip}>
          <T style={[s.said, { flexShrink: 0 }, finishing && { color: C.dim }]}>
            {settled}
            {settled && pending ? " " : ""}
            <T style={[s.said, { color: C.dim }]}>{pending}</T>
          </T>
          </View>
        ) : (
          <Breathing style={[s.said, { color: C.faint }]}>{phase === "listening" ? `Listening in ${languageName(c.locale, false)}…` : " "}</Breathing>
        )}
      </View>
    </View>
  );
}

function Clock({ since, ran }: { since: number; ran: number | null }) {
  const now = useNow(500, ran === null && since > 0);
  const ms = ran ?? (since ? Math.max(0, now - since) : 0);
  const left = MAX_DICTATION_MS - ms;
  const ending = left < 30000;
  return <T style={[s.clock, ending && { color: C.warn }]} accessibilityLabel={ending ? `${Math.ceil(left / 1000)} seconds left` : `${clockLabel(ms)} elapsed`}>{ending ? `${clockLabel(left + 999)} left` : clockLabel(ms)}</T>;
}

/** Takes the text field's place while dictating. */
export function DictationBar({ c, tint }: { c: DictationControls; tint: Tint }) {
  const { phase, since, ran } = c.state;
  const v = useEnter(0, 240);
  const enter = useAnimatedStyle(() => ({ opacity: v.value, transform: [{ translateX: (1 - v.value) * 18 }] }));
  const finishing = phase === "finishing";
  const from = mix(tint.markRgb, WHITE, 0.25);
  const to = fitLuminance(tint.b, 0.25, 0.6);
  return (
    <Animated.View style={[s.bar, enter]}>
      <Press onPress={() => c.d.cancel()} label="Cancel dictation" scale={0.88} style={[s.round, { backgroundColor: C.bubble }]}>
        <Icon name="close" size={15} color={C.soft} weight={2.3} />
      </Press>
      <View style={s.time}>
        <Dot color={phase === "listening" ? C.err : C.node} pulse={phase === "listening"} />
        <Clock since={since} ran={finishing ? ran : null} />
      </View>
      <Waveform level={c.level} from={from} to={to} finishing={finishing} waiting={phase === "starting"} />
    </Animated.View>
  );
}

/**
 * Tap to dictate, hold to talk. It stays the same view while recording, so the
 * finger that started a hold is the one that ends it.
 */
export function MicButton({ c, tint, lead, selection }: { c: DictationControls; tint: Tint; lead: boolean; selection: () => { start: number; end: number } | undefined }) {
  const { phase, holding } = c.state;
  const calm = useReducedMotion();
  const touched = useRef(false);
  const down = useSharedValue(0);
  const live = useFollow(phase === "idle" ? 0 : 1, 200);
  const grow = useFollow(holding && !calm ? 1 : 0, 200, true);
  const level = c.level;
  const body = useAnimatedStyle(() => ({ transform: [{ scale: 1 - (calm ? 0 : 0.1) * down.value * (1 - grow.value) + 0.12 * grow.value }] }));
  const fill = useAnimatedStyle(() => ({ opacity: live.value }));
  const mic = useAnimatedStyle(() => ({ opacity: 1 - live.value, transform: [{ scale: 1 - 0.4 * live.value }] }));
  const check = useAnimatedStyle(() => ({ opacity: live.value, transform: [{ scale: 0.6 + 0.4 * live.value }] }));
  const halo = useAnimatedStyle(() => ({ opacity: calm ? 0 : live.value * (0.25 + 0.35 * level.value), transform: [{ scale: 1 + 0.12 * grow.value + 0.3 * level.value }] }));
  const idle = phase === "idle";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={idle ? "Dictate" : "Finish dictation"}
      accessibilityHint={idle ? "Tap to start, or hold while you speak" : "Puts what you said in your message"}
      accessibilityState={{ disabled: phase === "finishing", busy: phase === "starting" }}
      onPress={() => {
        // Screen readers can press without touching down first.
        if (!touched.current) c.d.toggle(selection());
        touched.current = false;
      }}
      disabled={phase === "finishing"}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 2 }}
      pressRetentionOffset={80}
      onPressIn={() => {
        touched.current = true;
        down.value = tween(1, 90);
        c.d.press(selection());
      }}
      onPressOut={() => {
        down.value = spring(0, press);
        c.d.release();
      }}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: 18, backgroundColor: css(tint.markRgb) }, halo]} />
      <Animated.View style={[s.round, lead && { backgroundColor: C.bubble }, phase === "finishing" && { opacity: 0.4 }, body]}>
        <Animated.View style={[StyleSheet.absoluteFill, { borderRadius: 18, backgroundColor: C.ink }, fill]} />
        <Animated.View style={[s.center, mic]}><Icon name="mic" size={18} color={lead ? C.ink : C.dim} /></Animated.View>
        <Animated.View style={[s.center, check]}><Icon name="check" size={18} color={C.canvas} weight={2.6} /></Animated.View>
      </Animated.View>
    </Pressable>
  );
}

/** Why dictation stopped, with the way forward. */
export function DictationProblem({ problem, onDismiss, onRetry, onLanguages }: { problem: Problem; onDismiss: () => void; onRetry: () => void; onLanguages: () => void }) {
  const { error, text, kept } = problem;
  const soft = error === "silence" || error === "interrupted";
  const tone = soft ? C.dim : error === "denied" ? C.warn : C.err;
  const action =
    error === "denied" ? { label: "Open Settings", run: () => { onDismiss(); void Linking.openSettings().catch(() => {}); } }
    : error === "language" || error === "network" ? { label: "Language", run: onLanguages }
    : error === "restricted" || error === "silence" || kept ? null
    : { label: "Try again", run: onRetry };
  return (
    <View style={[s.problem, !soft && { borderColor: alpha(tone, 0.3) }]} accessibilityLiveRegion="polite">
      <Icon name={error === "denied" || error === "restricted" ? "micOff" : soft ? "mic" : "alert"} size={16} color={tone} />
      <T style={s.problemText}>{text}</T>
      {action ? (
        <Press onPress={action.run} label={action.label} style={s.action}>
          <T style={s.actionText}>{action.label}</T>
        </Press>
      ) : null}
      <Press onPress={onDismiss} label="Dismiss" slop={10} style={s.dismiss}>
        <Icon name="close" size={13} color={C.muted} weight={2.4} />
      </Press>
    </View>
  );
}

export function LanguageSheet({ c, open, onClose, onPicked, bare }: { c: LanguageControls; open: boolean; onClose: () => void; onPicked?: () => void; /** Leaves out the filler switch. */ bare?: boolean }) {
  // Frozen while open, so rows don't move under the finger.
  const [first, setFirst] = useState(c.quick);
  useEffect(() => {
    if (open) setFirst(c.quick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, c.locales.length]);
  const { top, rest } = languageList(c.locales, first);
  const row = (l: { locale: string; name: string; own: string }) => {
    const on = l.locale === c.locale;
    return (
      <RowPress key={l.locale} role="radio" state={{ checked: on }} label={l.name} fill={on ? ink(0.07) : undefined} style={s.lang} onPress={() => { c.choose(l.locale); onClose(); onPicked?.(); }}>
        <T style={[s.langName, on && { fontWeight: "600" }]} numberOfLines={1}>{l.name}</T>
        {l.own ? <T style={s.own} numberOfLines={1}>{l.own}</T> : null}
        <View style={{ width: 18 }}>{on ? <Icon name="check" size={17} color={C.accentSoft} weight={2.5} /> : null}</View>
      </RowPress>
    );
  };
  return (
    <Sheet open={open} onClose={onClose} title="Dictation language" note="Recognized on this phone when the language allows it." scrolls tall closable>
      <SheetScroll style={{ paddingHorizontal: 8 }}>
        {top.map(row)}
        <View style={s.rule} />
        {bare ? null : (<>
        <View style={s.toggle}>
          <View style={{ flex: 1 }}>
            <T style={{ fontSize: 15 }}>Remove filler words</T>
            <T style={{ fontSize: 12.5, lineHeight: 17, color: C.muted }}>Drops “um” and “uh” from the text</T>
          </View>
          <Switch accessibilityLabel="Remove filler words" value={c.removeFillers} onValueChange={c.setRemoveFillers} trackColor={{ true: C.accent, false: C.node }} ios_backgroundColor={C.node} />
        </View>
        <View style={s.rule} />
        </>)}
        {rest.map(row)}
      </SheetScroll>
    </Sheet>
  );
}

const s = StyleSheet.create({
  top: { paddingHorizontal: 7, paddingTop: 5, paddingBottom: 8, gap: 8 },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  langs: { flexDirection: "row", gap: 4 },
  chip: { flexDirection: "row", alignItems: "center", gap: 3, height: 26, paddingHorizontal: 9, borderRadius: 13, backgroundColor: ink(0.05) },
  chipOn: { backgroundColor: ink(0.16) },
  chipText: { fontSize: 11.5, lineHeight: 15, fontWeight: "700", letterSpacing: 0.4, color: C.dim },
  status: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 },
  statusText: { fontSize: 12, lineHeight: 16, color: C.muted },
  words: { minHeight: 44, paddingHorizontal: 4 },
  // Keeps the newest line in view.
  clip: { maxHeight: 110, justifyContent: "flex-end", overflow: "hidden" },
  said: { fontSize: 16, lineHeight: 22, color: C.ink },
  bar: { flex: 1, height: 36, flexDirection: "row", alignItems: "center", gap: 10, paddingRight: 4 },
  time: { flexDirection: "row", alignItems: "center", gap: 6 },
  clock: { fontSize: 13, lineHeight: 18, color: C.soft, fontVariant: ["tabular-nums"], minWidth: 30 },
  round: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  center: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center" },
  problem: { flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 14, paddingRight: 8, paddingVertical: 8, minHeight: 44, borderRadius: 18, backgroundColor: C.glass, borderWidth: 1, borderColor: ink(0.1) },
  problemText: { flex: 1, fontSize: 13.5, lineHeight: 18, color: C.soft },
  action: { height: 30, paddingHorizontal: 12, borderRadius: 15, backgroundColor: C.ink, justifyContent: "center" },
  actionText: { fontSize: 13, lineHeight: 17, fontWeight: "600", color: C.canvas },
  dismiss: { width: 26, height: 30, alignItems: "center", justifyContent: "center" },
  lang: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 46, paddingHorizontal: 14, borderRadius: 14 },
  langName: { flex: 1, fontSize: 15.5 },
  own: { fontSize: 13.5, color: C.muted, flexShrink: 1 },
  rule: { height: 1, backgroundColor: C.hair, marginVertical: 8, marginHorizontal: 14 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 6 },
});
