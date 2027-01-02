import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, Linking, Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureHandlerRootView, useExclusiveGestures, usePanGesture, usePinchGesture, useSimultaneousGestures, useTapGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { settle, spring, tween, useFollow } from "../hooks/useAnimate";
import { useClient } from "../hooks/useClient";
import { usePicture } from "../hooks/usePicture";
import { haptic } from "../platform/native";
import type { ImageRef } from "../protocol/types";
import { Pill, T } from "../ui/controls";
import { RoundButton } from "../ui/Header";
import { Icon } from "../ui/Icon";
import { C } from "../ui/theme";

export const hostOf = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
const MAX = 5;

function clamp(v: number, lo: number, hi: number) {
  "worklet";
  return Math.min(hi, Math.max(lo, v));
}

type PageProps = { img: ImageRef; w: number; h: number; current: boolean; drag: SharedValue<number>; onClose: () => void; onTap: () => void; onZoom: (z: boolean) => void };

function Page({ img, w, h, current, drag, onClose, onTap, onZoom }: PageProps) {
  const client = useClient();
  const { pic, failed, retry } = usePicture(img, true);
  const thumb = client.heldImage(img);
  const shown = pic ?? thumb;
  const iw = shown?.width || img.width || w;
  const ih = shown?.height || img.height || h;
  const fit = Math.min(w / iw, h / ih);
  const fw = iw * fit;
  const fh = ih * fit;

  const [zoomed, setZoomed] = useState(false);
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const base = useSharedValue({ s: 1, x: 0, y: 0, fx: 0, fy: 0 });
  const from = useSharedValue({ x: 0, y: 0 });

  const mark = useCallback((z: boolean) => {
    setZoomed(z);
    onZoom(z);
  }, [onZoom]);

  useEffect(() => {
    if (current) return;
    scale.value = 1;
    x.value = 0;
    y.value = 0;
    setZoomed(false);
  }, [current, scale, x, y]);

  const limitX = (v: number, s: number) => {
    "worklet";
    const m = Math.max(0, (fw * s - w) / 2);
    return clamp(v, -m, m);
  };
  const limitY = (v: number, s: number) => {
    "worklet";
    const m = Math.max(0, (fh * s - h) / 2);
    return clamp(v, -m, m);
  };
  const reset = () => {
    "worklet";
    scale.value = spring(1, settle);
    x.value = spring(0, settle);
    y.value = spring(0, settle);
    scheduleOnRN(mark, false);
  };

  const pinch = usePinchGesture({
    onActivate: (e) => {
      "worklet";
      base.value = { s: scale.value, x: x.value, y: y.value, fx: e.focalX - w / 2, fy: e.focalY - h / 2 };
      scheduleOnRN(mark, true);
    },
    onUpdate: (e) => {
      "worklet";
      const b = base.value;
      const s = clamp(b.s * e.scale, 0.7, MAX * 1.2);
      const k = s / b.s;
      scale.value = s;
      x.value = e.focalX - w / 2 - (b.fx - b.x) * k;
      y.value = e.focalY - h / 2 - (b.fy - b.y) * k;
    },
    onDeactivate: () => {
      "worklet";
      if (scale.value <= 1.02) return reset();
      const s = Math.min(MAX, scale.value);
      scale.value = spring(s, settle);
      x.value = spring(limitX(x.value, s), settle);
      y.value = spring(limitY(y.value, s), settle);
    },
  });

  const move = usePanGesture({
    enabled: zoomed,
    maxPointers: 1,
    onActivate: () => {
      "worklet";
      from.value = { x: x.value, y: y.value };
    },
    onUpdate: (e) => {
      "worklet";
      x.value = limitX(from.value.x + e.translationX, scale.value);
      y.value = limitY(from.value.y + e.translationY, scale.value);
    },
  });

  const dismiss = usePanGesture({
    enabled: !zoomed,
    maxPointers: 1,
    activeOffsetY: [-14, 14],
    failOffsetX: [-14, 14],
    onUpdate: (e) => {
      "worklet";
      drag.value = e.translationY;
    },
    onDeactivate: (e) => {
      "worklet";
      if (!e.canceled && (Math.abs(drag.value) > 110 || Math.abs(e.velocityY) > 900)) {
        drag.value = tween(Math.sign(drag.value || 1) * h * 0.6, 200);
        scheduleOnRN(onClose);
      } else drag.value = spring(0, settle);
    },
  });

  const twice = useTapGesture({
    numberOfTaps: 2,
    maxDelay: 250,
    onActivate: (e) => {
      "worklet";
      if (scale.value > 1.02) return reset();
      const s = clamp(Math.max(w / fw, h / fh), 2.5, 4);
      scale.value = spring(s, settle);
      x.value = spring(limitX((w / 2 - e.x) * (s - 1), s), settle);
      y.value = spring(limitY((h / 2 - e.y) * (s - 1), s), settle);
      scheduleOnRN(mark, true);
    },
  });
  const once = useTapGesture({
    onActivate: () => {
      "worklet";
      scheduleOnRN(onTap);
    },
  });

  const taps = useExclusiveGestures(twice, once);
  const gesture = useSimultaneousGestures(pinch, move, dismiss, taps);
  const place = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }] }));

  return (
    <View style={{ width: w, height: h }}>
      <GestureDetector gesture={gesture}>
        <View style={s.page} accessible accessibilityRole="image" accessibilityLabel={img.name || "Image"} accessibilityHint="Double tap to zoom">
          <Animated.View style={[{ width: w, height: h }, place]}>
            {shown ? <Image source={{ uri: shown.uri }} resizeMode="contain" fadeDuration={0} style={{ width: w, height: h }} /> : null}
          </Animated.View>
        </View>
      </GestureDetector>
      {!pic ? (
        <View style={[s.status, shown ? { bottom: 110 } : { top: h / 2 - 30 }]} pointerEvents="box-none">
          {failed ? (
            <View style={s.notice}>
              <T style={s.small}>{shown ? "Showing a preview" : "This image couldn't be loaded"}</T>
              <Pill label="Try again" icon="refresh" onPress={retry} />
            </View>
          ) : (
            <View style={s.notice} pointerEvents="none"><ActivityIndicator color={C.soft} /></View>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function Lightbox({ list, start, onClose }: { list: ImageRef[]; start: number; onClose: () => void }) {
  const { width: w, height: h } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [at, setAt] = useState(start);
  const [zoomed, setZoomed] = useState(false);
  const [chrome, setChrome] = useState(true);
  const v = useSharedValue(0);
  const drag = useSharedValue(0);
  const leaving = useRef(false);
  const bars = useFollow(chrome ? 1 : 0, 160);

  useEffect(() => {
    v.value = tween(1, 200);
  }, [v]);
  const close = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    v.value = tween(0, 180);
    setTimeout(onClose, 180);
  }, [onClose, v]);
  const toggle = useCallback(() => setChrome((c) => !c), []);

  const shade = useAnimatedStyle(() => ({ opacity: v.value * (1 - Math.min(0.8, Math.abs(drag.value) / 320)) }));
  const stage = useAnimatedStyle(() => ({ opacity: v.value, transform: [{ translateY: drag.value }, { scale: (0.94 + 0.06 * v.value) * (1 - Math.min(0.2, Math.abs(drag.value) / 1500)) }] }));
  const bar = useAnimatedStyle(() => ({ opacity: v.value * bars.value * (1 - Math.min(1, Math.abs(drag.value) / 80)) }));

  const img = list[at] ?? list[0];
  const link = img.url && /^https?:\/\//i.test(img.url) ? img.url : "";
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={close} supportedOrientations={["portrait", "landscape"]}>
      <GestureHandlerRootView style={{ flex: 1 }} onAccessibilityEscape={close}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: "#000" }, shade]} />
        <Animated.View style={[{ flex: 1 }, stage]}>
          <ScrollView
            horizontal
            pagingEnabled
            scrollEnabled={!zoomed && list.length > 1}
            showsHorizontalScrollIndicator={false}
            contentOffset={{ x: start * w, y: 0 }}
            onMomentumScrollEnd={(e) => {
              const next = Math.max(0, Math.min(list.length - 1, Math.round(e.nativeEvent.contentOffset.x / w)));
              if (next !== at) haptic.tap();
              setAt(next);
            }}
          >
            {list.map((p, i) =>
              Math.abs(i - at) <= 1 ? <Page key={p.id + i} img={p} w={w} h={h} current={i === at} drag={drag} onClose={close} onTap={toggle} onZoom={setZoomed} /> : <View key={p.id + i} style={{ width: w, height: h }} />,
            )}
          </ScrollView>
        </Animated.View>
        <Animated.View pointerEvents={chrome ? "box-none" : "none"} style={[s.bar, { top: insets.top + 6 }, bar]}>
          <View style={s.title} pointerEvents="none">
            <T style={{ fontSize: 14, lineHeight: 19, fontWeight: "600", flexShrink: 1 }} numberOfLines={1}>{img.url ? hostOf(img.url) : img.name || "Image"}</T>
            {list.length > 1 ? <T style={s.small}>{at + 1} of {list.length}</T> : null}
          </View>
          <RoundButton plain icon="close" label="Close image" onPress={close} />
        </Animated.View>
        {link ? (
          <Animated.View pointerEvents={chrome ? "box-none" : "none"} style={[s.foot, { bottom: insets.bottom + 16 }, bar]}>
            <Pressable onPress={() => void Linking.openURL(link).catch(() => {})} accessibilityRole="link" style={({ pressed }) => [s.title, { flexDirection: "row", gap: 8 }, pressed && { opacity: 0.7 }]}>
              <Icon name="forward" size={15} />
              <T style={{ fontSize: 14, lineHeight: 19, fontWeight: "600" }}>Open page</T>
            </Pressable>
          </Animated.View>
        ) : null}
      </GestureHandlerRootView>
    </Modal>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  small: { fontSize: 12.5, lineHeight: 17, color: C.dim, fontVariant: ["tabular-nums"] },
  bar: { position: "absolute", left: 14, right: 14, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  foot: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  title: { flexShrink: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 16, minHeight: 44, paddingVertical: 4, borderRadius: 22, backgroundColor: "rgba(28,28,30,0.8)" },
  status: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  notice: { alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 18, backgroundColor: "rgba(20,20,20,0.85)" },
});
