import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/** Space under a bottom bar that follows the keyboard frame by frame. */
export function KeyboardGap({ active = true }: { active?: boolean }) {
  const insets = useSafeAreaInsets();
  const { height, progress } = useReanimatedKeyboardAnimation();
  const rest = Math.max(insets.bottom - 6, 10);
  const gap = useAnimatedStyle(() => ({ height: active ? rest + (8 - rest) * progress.value + Math.abs(height.value) : rest }));
  return <Animated.View style={gap} />;
}
