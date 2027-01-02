import { useEffect, type ReactNode } from "react";
import { Modal, Pressable, StyleSheet, useWindowDimensions, View, type StyleProp, type ViewStyle } from "react-native";
import { GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardAwareScrollView, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { settle, spring, tween, usePresence } from "../hooks/useAnimate";
import { useDragDismiss } from "../hooks/useDragDismiss";
import { Pill, T } from "./controls";
import { Icon, type IconName } from "./Icon";
import { C, GUTTER, ink } from "./theme";

export function Grabber() {
  return <View style={s.grabber} />;
}

type Props = {
  open: boolean;
  onClose: () => void;
  title?: string;
  note?: string;
  children: ReactNode;
  /** Limits dragging to the handle, leaving the content free to scroll. */
  scrolls?: boolean;
  tall?: boolean;
  /** Adds a close button beside the title. */
  closable?: boolean;
};

/** A bottom sheet. Drag it down or tap outside to dismiss. */
export function Sheet(p: Props) {
  return usePresence(p.open, 220) ? <Body {...p} /> : null;
}

/** Scrolling content for a sheet that keeps a focused field above the keyboard. */
export function SheetScroll({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return (
    <KeyboardAwareScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={[{ paddingHorizontal: GUTTER, paddingBottom: 8 }, style]} bottomOffset={72} bounces={false} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" indicatorStyle="white">
      {children}
    </KeyboardAwareScrollView>
  );
}

const OVERHANG = 40;

function Body({ open, onClose, title, note, children, scrolls, tall, closable }: Props) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const v = useSharedValue(0);
  const drag = useSharedValue(0);
  const size = useSharedValue(height * 0.6);
  const keyboard = useReanimatedKeyboardAnimation();
  const pan = useDragDismiss(drag, onClose, { enabled: open && !scrolls });
  const handle = useDragDismiss(drag, onClose, { enabled: open && !!scrolls });

  useEffect(() => {
    v.value = open ? spring(1, settle) : tween(0, 200);
  }, [open, v]);

  const rest = Math.max(insets.bottom, 12) + 8 + OVERHANG;
  const room = height - insets.top - 24 + OVERHANG;
  const shade = useAnimatedStyle(() => ({ opacity: v.value * (1 - Math.min(1, Math.max(0, drag.value) / Math.max(1, size.value))) }));
  const slide = useAnimatedStyle(() => ({ transform: [{ translateY: (1 - v.value) * (size.value + OVERHANG) + drag.value }] }));
  // The sheet grows upward with the keyboard, so its content stays above it.
  const lift = useAnimatedStyle(() => {
    const k = Math.abs(keyboard.height.value);
    return { paddingBottom: Math.max(rest, k + 8 + OVERHANG), maxHeight: room };
  });

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1, justifyContent: "flex-end" }} pointerEvents={open ? "auto" : "none"}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(0,0,0,0.6)" }, shade]}>
          <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" />
        </Animated.View>
        <GestureDetector gesture={pan}>
          <Animated.View
            accessibilityViewIsModal
            onAccessibilityEscape={onClose}
            onLayout={(e) => (size.value = e.nativeEvent.layout.height)}
            style={[s.sheet, tall && { height: height * 0.8 }, lift, slide]}
          >
            <GestureDetector gesture={handle}>
              <View style={s.head}>
                <Grabber />
                {title ? (
                  <View style={s.titleRow}>
                    <View style={{ flex: 1 }}>
                      <T accessibilityRole="header" style={closable ? s.big : s.title} numberOfLines={1}>{title}</T>
                      {note ? <T style={{ fontSize: 13, lineHeight: 18, color: C.muted }} numberOfLines={2}>{note}</T> : null}
                    </View>
                    {closable ? <Pill icon="close" a11y="Close" onPress={onClose} /> : null}
                  </View>
                ) : null}
              </View>
            </GestureDetector>
            {children}
          </Animated.View>
        </GestureDetector>
      </GestureHandlerRootView>
    </Modal>
  );
}

export function SheetAction({ icon, label, onPress, color = C.ink }: { icon: IconName; label: string; onPress: () => void; color?: string }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [s.action, pressed && { backgroundColor: ink(0.08) }]}>
      <Icon name={icon} size={19} color={color === C.ink ? C.soft : color} weight={1.9} />
      <T style={{ fontSize: 16, lineHeight: 21, color, flex: 1 }}>{label}</T>
    </Pressable>
  );
}

const s = StyleSheet.create({
  // Runs past the bottom edge so pulling up shows no gap.
  sheet: { marginBottom: -OVERHANG, backgroundColor: "#161616", borderTopLeftRadius: 28, borderTopRightRadius: 28, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth * 2, borderBottomWidth: 0, borderColor: ink(0.12) },
  head: { paddingTop: 8, paddingBottom: 8 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER + 4, paddingTop: 10, paddingBottom: 6 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  big: { fontSize: 20, lineHeight: 26, fontWeight: "700", letterSpacing: -0.3 },
  grabber: { alignSelf: "center", width: 38, height: 5, borderRadius: 3, backgroundColor: ink(0.22) },
  action: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 50, paddingHorizontal: 14, marginHorizontal: 8, borderRadius: 14 },
});
