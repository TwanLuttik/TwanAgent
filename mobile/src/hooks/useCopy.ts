import * as Clipboard from "expo-clipboard";
import { useCallback } from "react";
import { haptic } from "../platform/native";
import { useToast } from "./useAction";

export function useCopy() {
  const toast = useToast();
  return useCallback(
    (text: string, said = "Copied") => {
      Clipboard.setStringAsync(text).then(
        () => {
          haptic.success();
          toast(said);
        },
        () => {
          haptic.error();
          toast("Couldn't copy that");
        },
      );
    },
    [toast],
  );
}
