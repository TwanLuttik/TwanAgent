import { useSyncExternalStore } from "react";
import type { AppPrefs } from "../lib/prefs";
import { appPrefs } from "../platform/native";

export const usePrefs = (): AppPrefs => useSyncExternalStore(appPrefs.subscribe, appPrefs.get);
export const setPrefs = (patch: Partial<AppPrefs>) => appPrefs.set(patch);
