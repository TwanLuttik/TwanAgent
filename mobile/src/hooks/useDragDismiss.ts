import { usePanGesture } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { settle, spring } from "./useAnimate";

/** Dragging down moves `drag`; far or fast enough calls `onDismiss`. */
export function useDragDismiss(drag: SharedValue<number>, onDismiss: () => void, { distance = 90, enabled = true }: { distance?: number; enabled?: boolean } = {}) {
  const start = useSharedValue(0);
  return usePanGesture({
    enabled,
    activeOffsetY: 8,
    failOffsetX: [-18, 18],
    maxPointers: 1,
    onActivate: () => {
      "worklet";
      start.value = drag.value;
    },
    onUpdate: (e) => {
      "worklet";
      const y = start.value + e.translationY;
      // Resist pulling past the top.
      drag.value = y >= 0 ? y : -Math.min(16, Math.sqrt(-y) * 1.5);
    },
    onDeactivate: (e) => {
      "worklet";
      if (!e.canceled && (drag.value > distance || (e.velocityY > 700 && drag.value > 16))) scheduleOnRN(onDismiss);
      else drag.value = spring(0, settle);
    },
  });
}
