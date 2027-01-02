import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { leave } from "../hooks/useAnimate";
import { Glyph, Rise, T } from "./controls";
import { Icon } from "./Icon";
import { alpha, C, GUTTER } from "./theme";

/** Connection trouble above the content. Tap to retry. */
export function Banner({ text, down, onRetry, style }: { text: string; down?: boolean; onRetry: () => void; style?: StyleProp<ViewStyle> }) {
  const tone = down ? C.err : C.warn;
  return (
    <Animated.View exiting={leave} style={[{ marginHorizontal: GUTTER, marginBottom: 6 }, style]}>
      <Rise from={-6}>
        <Pressable onPress={onRetry} accessibilityRole="button" accessibilityLabel={`${text}. Retry`} accessibilityLiveRegion="polite" style={({ pressed }) => [s.bar, { backgroundColor: alpha(tone, pressed ? 0.2 : 0.12), borderColor: alpha(tone, 0.25) }]}>
          <View>{down ? <Icon name="offline" size={15} color={tone} /> : <Glyph state="active" size={14} />}</View>
          <T style={{ flex: 1, fontSize: 13, lineHeight: 18, color: C.soft }} numberOfLines={2}>{text}</T>
          <T style={{ fontSize: 13, lineHeight: 18, fontWeight: "600", color: tone }}>Retry</T>
        </Pressable>
      </Rise>
    </Animated.View>
  );
}

const s = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", gap: 9, minHeight: 40, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1 },
});
