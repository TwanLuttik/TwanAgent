import { memo, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { settle, spring, tween, usePresence } from "../hooks/useAnimate";
import { useDragDismiss } from "../hooks/useDragDismiss";
import type { ModelControls } from "../hooks/useModelSettings";
import { useReducedMotion } from "../hooks/useMotion";
import { effortFor, findModel, orderedEfforts, summarize, windowFor, windowLabel } from "../lib/models";
import { haptic } from "../platform/native";
import type { ModelGroup, ModelOption } from "../protocol/types";
import { Pill, Press, Rise, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Glide, LinesSkeleton, Turn } from "../ui/Motion";
import { ProviderMark } from "../ui/ProviderMark";
import { Grabber } from "../ui/Sheet";
import { alpha, C, ink } from "../ui/theme";

const ROW = 44;
const HEAD = 32;
const GRIP = 48;

/** The current model and thinking level, beside the Chat/Team switcher. */
export function ModelChip({ controls, open, onPress }: { controls: ModelControls; open: boolean; onPress: () => void }) {
  const sum = summarize(controls.groups, controls.now);
  return (
    <Press
      label={`Model: ${[sum.name, sum.effort && `${sum.effort} thinking`].filter(Boolean).join(", ")}`}
      hint="Changes the model and thinking level"
      state={{ expanded: open }}
      slop={4}
      outer={{ flexShrink: 1 }}
      onPress={() => {
        haptic.tap();
        onPress();
      }}
      style={[s.chip, open && { backgroundColor: "#262626" }, sum.problem ? { borderColor: alpha(C.warn, 0.45) } : null]}
    >
      {sum.problem ? <Icon name="alert" size={15} color={C.warn} /> : <ProviderMark provider={sum.provider} />}
      <T style={s.chipName} numberOfLines={1}>{sum.name}</T>
      {sum.effort && !sum.problem ? <T style={s.chipEffort} numberOfLines={1}>{sum.effort}</T> : null}
      <Turn on={open} icon="down" from={180} to={0} color={C.faint} />
    </Press>
  );
}

type Item = { key: string; group: ModelGroup; model?: ModelOption; y: number; h: number };

function layout(groups: ModelGroup[]) {
  const items: Item[] = [];
  const starts: { id: string; y: number }[] = [];
  let y = 0;
  for (const group of groups) {
    starts.push({ id: group.id, y });
    items.push({ key: `g:${group.id}`, group, y, h: HEAD });
    y += HEAD;
    for (const model of group.models) {
      items.push({ key: `m:${model.id}`, group, model, y, h: ROW });
      y += ROW;
    }
  }
  return { items, starts, height: y };
}

/** Picking only a model, outside a chat. `none` is the choice that stands for no model. */
export type ModelChoice = { title?: string; none?: { label: string; note?: string } };
type PickerProps = { controls: ModelControls; open: boolean; running: boolean; room: number; onClose: () => void; choice?: ModelChoice; /** Space kept under the panel. */ lift?: number };

/** A sheet above the composer. It isn't a modal, so the keyboard stays up. */
export function ModelPicker(p: PickerProps) {
  return usePresence(p.open, 180) ? <Popover {...p} /> : null;
}

function Popover({ controls, open, running, room, onClose, choice, lift = 0 }: PickerProps) {
  const v = useSharedValue(0);
  const drag = useSharedValue(0);
  const pan = useDragDismiss(drag, onClose, { distance: 70, enabled: open });
  const lower = useDragDismiss(drag, onClose, { distance: 70, enabled: open });
  useEffect(() => {
    if (open) {
      drag.value = 0;
      v.value = spring(1, settle);
    } else v.value = tween(0, 170);
  }, [open, v, drag]);
  const shade = useAnimatedStyle(() => ({ opacity: v.value * (1 - Math.min(1, Math.max(0, drag.value) / 300)) }));
  const slide = useAnimatedStyle(() => ({ opacity: Math.min(1, v.value * 1.6), transform: [{ translateY: (1 - v.value) * 48 + drag.value }] }));
  const max = Math.max(240, Math.min(room, 540));
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={open ? "auto" : "none"}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(0,0,0,0.55)" }, shade]}>
        <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close model settings" />
      </Animated.View>
      <Animated.View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[s.panel, { maxHeight: max }, lift ? { bottom: lift } : null, slide]}>
        <GestureDetector gesture={pan}>
          <View style={s.grip}>
            <Grabber />
            <View style={s.gripRow}>
              <T accessibilityRole="header" style={{ flex: 1, fontSize: 15, lineHeight: 20, fontWeight: "600" }} numberOfLines={1}>{choice?.title ?? "Model"}</T>
              <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" style={({ pressed }) => pressed && { opacity: 0.6 }}>
                <T style={{ fontSize: 15, lineHeight: 20, fontWeight: "600", color: C.accentSoft }}>Done</T>
              </Pressable>
            </View>
          </View>
        </GestureDetector>
        {choice?.none ? (
          <View style={s.none}>
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{ checked: !controls.now.model }}
              onPress={() => {
                haptic.tap();
                if (controls.now.model) controls.change({ model: "" });
                onClose();
              }}
              style={({ pressed }) => [s.row, !controls.now.model && { backgroundColor: ink(0.1) }, pressed && { backgroundColor: ink(0.06) }]}
            >
              <T style={[s.rowText, !controls.now.model && { color: C.ink, fontWeight: "600" }]} numberOfLines={1}>{choice.none.label}</T>
              {choice.none.note ? <T style={[s.meta, { flexShrink: 1 }]} numberOfLines={1}>{choice.none.note}</T> : null}
              <View style={{ width: 16 }}>{!controls.now.model ? <Icon name="check" size={16} color={C.accentSoft} weight={2.6} /> : null}</View>
            </Pressable>
          </View>
        ) : null}
        <Body controls={controls} running={running} room={max - GRIP - (choice?.none ? ROW + 9 : 0)} lower={lower} onClose={onClose} only={!!choice} />
      </Animated.View>
    </View>
  );
}

function Body({ controls, running, room, lower, onClose, only }: { controls: ModelControls; running: boolean; room: number; lower: ReturnType<typeof useDragDismiss>; onClose: () => void; only: boolean }) {
  const { now, groups, loadError, error, reload } = controls;
  const pick = useRef({ change: controls.change, onClose });
  pick.current = { change: controls.change, onClose };
  const [once] = useState(() => (c: Parameters<ModelControls["change"]>[0]) => {
    pick.current.change(c);
    pick.current.onClose();
  });
  const change = only ? once : controls.change;
  const calm = useReducedMotion();
  const list = useRef<FlatList<Item>>(null);
  const laid = useMemo(() => layout(groups ?? []), [groups]);
  const hit = findModel(groups, now.model);
  const sum = summarize(groups, now);
  const [active, setActive] = useState(hit?.group.id ?? groups?.[0]?.id ?? "");
  const hold = useRef(0);
  const model = hit?.group.available && !only ? hit.model : undefined;
  const efforts = model ? orderedEfforts(model.efforts) : [];
  const windows = model?.context_windows ?? [];
  const rail = (groups?.length ?? 0) > 1;
  const note = error || sum.problem || (running ? "Applies from the next turn." : "");
  const foot = (efforts.length ? 70 : 0) + (windows.length ? 70 : 0) + (note ? (note.length > 48 ? 44 : 27) : 0) + (efforts.length || windows.length || note ? 11 : 0);
  const height = Math.max(ROW * 2, Math.min(laid.height + 8, room - foot - (rail ? 48 : 0) - 2));
  const [start] = useState(() => {
    const at = laid.items.find((i) => i.model?.id === now.model);
    if (!at || at.y + ROW <= height) return 0;
    return Math.max(0, Math.min(at.y - (height - ROW) / 2, laid.height + 8 - height));
  });

  if (!groups) {
    return (
      <View style={s.state}>
        {loadError ? (
          <>
            <T style={s.note}>{loadError}</T>
            <Pill label="Try again" icon="refresh" onPress={reload} />
          </>
        ) : (
          <LinesSkeleton label="Loading models" lines={4} />
        )}
      </View>
    );
  }
  if (!groups.length) return <View style={s.state}><T style={s.note}>No models are available. Set up a provider on your desktop.</T></View>;

  const jump = (id: string) => {
    const to = laid.starts.find((g) => g.id === id);
    if (!to) return;
    haptic.tap();
    setActive(id);
    hold.current = Date.now() + 600;
    list.current?.scrollToOffset({ offset: Math.max(0, Math.min(to.y, laid.height + 8 - height)), animated: !calm });
  };
  const follow = (y: number) => {
    if (Date.now() < hold.current) return;
    let id = laid.starts[0]?.id ?? "";
    for (const g of laid.starts) if (g.y <= y + HEAD) id = g.id;
    if (y > 0 && y + height >= laid.height) id = laid.starts[laid.starts.length - 1].id;
    setActive(id);
  };

  return (
    <>
      {rail ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" style={s.rail} contentContainerStyle={s.railRow}>
          {groups.map((g) => {
            const on = g.id === active;
            return (
              <Pressable key={g.id} accessibilityRole="button" accessibilityLabel={g.available ? g.label : `${g.label}, not connected`} accessibilityState={{ selected: on }} onPress={() => jump(g.id)} style={[s.railTab, on && { backgroundColor: ink(0.12) }, !g.available && !on && { opacity: 0.4 }]}>
                <ProviderMark provider={g.id} size={14} color={on ? undefined : C.muted} />
                <T style={[s.railText, on && { color: C.ink }]}>{g.label}</T>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      <FlatList
        ref={list}
        data={laid.items}
        keyExtractor={(i) => i.key}
        style={{ height, flexGrow: 0, flexShrink: 1 }}
        contentContainerStyle={{ paddingHorizontal: 6, paddingBottom: 8 }}
        contentOffset={{ x: 0, y: start }}
        getItemLayout={(_, i) => ({ length: laid.items[i].h, offset: laid.items[i].y, index: i })}
        initialNumToRender={60}
        keyboardShouldPersistTaps="always"
        indicatorStyle="white"
        scrollEventThrottle={64}
        onScroll={(e) => follow(e.nativeEvent.contentOffset.y)}
        onScrollEndDrag={(e) => e.nativeEvent.contentOffset.y < -60 && onClose()}
        extraData={now.model}
        renderItem={({ item }) =>
          item.model ? (
            <Row model={item.model} on={item.model.id === now.model} off={!item.group.available} onPick={change} />
          ) : (
            <View style={s.head} accessibilityRole="header">
              <ProviderMark provider={item.group.id} size={13} />
              <T style={s.headText}>{item.group.label}</T>
              {item.group.available ? null : <T style={[s.headText, { color: C.faint, fontWeight: "400", flexShrink: 1 }]} numberOfLines={1}>· Connect on desktop</T>}
            </View>
          )
        }
      />
      {foot ? (
        <GestureDetector gesture={lower}>
        <View style={s.foot}>
          {model && efforts.length ? (
            <Segments key={`e:${efforts.map((e) => e.id).join()}`} title="Thinking" value={effortFor(model, now.effort)} items={efforts} onPick={(effort) => change({ model: model.id, effort })} />
          ) : null}
          {model && windows.length ? (
            <Segments key={`w:${windows.join()}`} title="Context size" value={String(windowFor(model, now.context_window))} items={windows.map((w) => ({ id: String(w), label: windowLabel(w) }))} onPick={(w) => change({ model: model.id, context_window: Number(w) })} />
          ) : null}
          {note ? (
            <Rise key={note} style={s.noteRow}>
              <Icon name={error || sum.problem ? "alert" : "clock"} size={13} color={error ? C.err : sum.problem ? C.warn : C.muted} />
              <T style={[s.note, { flex: 1, textAlign: "left" }, error ? { color: C.err } : sum.problem ? { color: C.warn } : null]} numberOfLines={2}>{note}</T>
            </Rise>
          ) : null}
        </View>
        </GestureDetector>
      ) : null}
    </>
  );
}

const Row = memo(function Row({ model, on, off, onPick }: { model: ModelOption; on: boolean; off: boolean; onPick: ModelControls["change"] }) {
  const size = windowLabel(model.context_windows.length ? Math.max(...model.context_windows) : model.context_window);
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: on, disabled: off }}
      accessibilityLabel={model.name}
      disabled={off}
      onPress={() => {
        if (on) return;
        haptic.tap();
        onPick({ model: model.id });
      }}
      style={({ pressed }) => [s.row, on && { backgroundColor: ink(0.1) }, pressed && !on && { backgroundColor: ink(0.06) }, off && { opacity: 0.4 }]}
    >
      <T style={[s.rowText, on && { color: C.ink, fontWeight: "600" }]} numberOfLines={1}>{model.name}</T>
      {size ? <T style={s.meta}>{size}</T> : null}
      <View style={{ width: 16 }}>{on ? <Icon name="check" size={16} color={C.accentSoft} weight={2.6} /> : null}</View>
    </Pressable>
  );
});

/** Equal segments with a sliding highlight, like the dock. */
function Segments({ title, value, items, onPick }: { title: string; value: string; items: { id: string; label: string }[]; onPick: (id: string) => void }) {
  const [width, setWidth] = useState(0);
  const at = items.findIndex((i) => i.id === value);
  const each = width / Math.max(1, items.length);
  return (
    <Rise from={4}>
      <T style={s.label}>{title}</T>
      <View style={s.track} accessibilityRole="radiogroup" accessibilityLabel={title}>
        <View style={{ flex: 1, flexDirection: "row" }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {each > 0 && at >= 0 ? <Glide x={at * each} width={each} style={s.glide} /> : null}
          {items.map((i) => {
            const on = i.id === value;
            return (
              <Pressable
                key={i.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`${title}: ${i.label}`}
                onPress={() => {
                  if (on) return;
                  haptic.tap();
                  onPick(i.id);
                }}
                style={s.seg}
              >
                <T numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} maxFontSizeMultiplier={1.2} style={[s.segText, on && { color: C.ink, fontWeight: "600" }]}>{i.label}</T>
              </Pressable>
            );
          })}
        </View>
      </View>
    </Rise>
  );
}

const s = StyleSheet.create({
  chip: { flexDirection: "row", alignItems: "center", gap: 6, height: 44, paddingHorizontal: 13, borderRadius: 99, backgroundColor: C.glass, borderWidth: 1, borderColor: ink(0.1), boxShadow: "0 8px 24px -8px rgba(0,0,0,0.8)", flexShrink: 1 },
  chipName: { fontSize: 13.5, fontWeight: "600", flexShrink: 1 },
  chipEffort: { fontSize: 13, color: C.dim, flexShrink: 0.3 },
  panel: { position: "absolute", left: 10, right: 10, bottom: 2, borderRadius: 22, backgroundColor: "#161616", borderWidth: 1, borderColor: ink(0.12), overflow: "hidden", boxShadow: "0 16px 40px -8px rgba(0,0,0,0.9)" },
  none: { paddingHorizontal: 6, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: C.hair },
  grip: { height: GRIP, paddingTop: 7, flexShrink: 0 },
  gripRow: { flex: 1, flexDirection: "row", alignItems: "center", paddingHorizontal: 16 },
  state: { minHeight: 140, alignItems: "center", justifyContent: "center", gap: 12, padding: 20 },
  rail: { flexGrow: 0, flexShrink: 0, height: 48, borderBottomWidth: 1, borderBottomColor: C.hair },
  railRow: { alignItems: "center", gap: 4, paddingHorizontal: 8 },
  railTab: { flexDirection: "row", alignItems: "center", gap: 6, height: 34, paddingHorizontal: 11, borderRadius: 99 },
  railText: { fontSize: 13, lineHeight: 18, color: C.dim, fontWeight: "500" },
  head: { height: HEAD, flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 10, paddingTop: 6 },
  headText: { fontSize: 12.5, lineHeight: 16, fontWeight: "600", color: C.dim },
  row: { height: ROW, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, borderRadius: 12 },
  rowText: { flex: 1, fontSize: 15, color: C.soft },
  meta: { fontSize: 12, lineHeight: 16, color: C.faint, fontVariant: ["tabular-nums"] },
  foot: { borderTopWidth: 1, borderTopColor: C.hair, paddingHorizontal: 12, paddingVertical: 10, gap: 10, backgroundColor: "#131313" },
  label: { fontSize: 12, lineHeight: 16, fontWeight: "600", color: C.dim, marginBottom: 6, marginLeft: 2 },
  track: { height: 38, padding: 3, borderRadius: 12, backgroundColor: ink(0.06) },
  glide: { position: "absolute", top: 0, bottom: 0, left: 0, borderRadius: 9, backgroundColor: ink(0.14) },
  seg: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 2 },
  segText: { fontSize: 13, lineHeight: 18, color: C.dim, fontWeight: "500" },
  noteRow: { flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 2 },
  note: { fontSize: 12.5, lineHeight: 17, color: C.muted, textAlign: "center" },
});
