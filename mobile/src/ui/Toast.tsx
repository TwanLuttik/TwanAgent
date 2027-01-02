import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, Platform, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { FullWindowOverlay } from "react-native-screens";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ToastContext } from "../hooks/useAction";
import { leaveUp, spring, usePresence } from "../hooks/useAnimate";
import { motionReduced } from "../hooks/useMotion";
import { T } from "./controls";
import { C } from "./theme";

function Bubble({ text }: { text: string }) {
  const v = useSharedValue(motionReduced() ? 1 : 0);
  useEffect(() => {
    v.value = spring(1);
  }, [v]);
  const move = useAnimatedStyle(() => ({ opacity: Math.min(1, v.value), transform: [{ translateY: (1 - v.value) * -16 }, { scale: 0.94 + 0.06 * v.value }] }));
  return (
    <Animated.View style={[s.toast, move]} accessibilityLiveRegion="polite" pointerEvents="none">
      <T style={{ fontSize: 14, lineHeight: 19, textAlign: "center", fontWeight: "500" }}>{text}</T>
    </Animated.View>
  );
}

/** Brief notices above everything, sheets included. */
export function Toasts({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  const insets = useSafeAreaInsets();
  const mounted = usePresence(!!toast, 260);
  const show = useCallback((text: string) => {
    if (!text) return;
    setToast((t) => ({ text, n: (t?.n ?? 0) + 1 }));
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), Math.min(6000, 2200 + toast.text.length * 35));
    return () => clearTimeout(t);
  }, [toast]);
  const layer = (
    <View style={[s.wrap, { top: insets.top + 8 }]} pointerEvents="none">
      {toast ? (
        <Animated.View key={toast.n} exiting={leaveUp}>
          <Bubble text={toast.text} />
        </Animated.View>
      ) : null}
    </View>
  );
  return (
    <ToastContext.Provider value={show}>
      {children}
      {Platform.OS === "ios" ? mounted ? <FullWindowOverlay>{layer}</FullWindowOverlay> : null : layer}
    </ToastContext.Provider>
  );
}

const s = StyleSheet.create({
  wrap: { position: "absolute", left: 24, right: 24, alignItems: "center" },
  toast: { backgroundColor: "#262626", borderRadius: 20, paddingHorizontal: 18, paddingVertical: 11, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: C.rail, boxShadow: "0 10px 30px rgba(0,0,0,0.6)" },
});
