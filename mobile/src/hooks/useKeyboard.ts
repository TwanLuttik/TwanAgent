import { useKeyboardState } from "react-native-keyboard-controller";

export function useKeyboard() {
  return useKeyboardState((k) => k.isVisible);
}
