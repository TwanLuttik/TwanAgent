import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { version } from "../../package.json";
import type { Credentials, CredentialStore } from "../client/types";
import { DEFAULT_PREFS, parseAppPrefs, PrefStore, type AppPrefs } from "../lib/prefs";
import type { Random } from "../protocol/crypto";

export const random: Random = (n) => new Uint8Array(Crypto.getRandomBytes(n));
export const deviceName = () => Device.deviceName || Device.modelName || (Platform.OS === "ios" ? "iPhone" : "Android phone");
export const platform = Platform.OS;

/** The dev app is the only debug build. */
export const appInfo = { version: version, dev: __DEV__ };

const opts: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const KEY = "twanagent.credentials";

export const secureStore: CredentialStore = {
  async load() {
    const raw = await SecureStore.getItemAsync(KEY, opts);
    if (!raw) return null;
    try {
      const c = JSON.parse(raw) as Credentials;
      return c.identity && c.seed && c.grant ? c : null;
    } catch {
      return null;
    }
  },
  save: (c) => SecureStore.setItemAsync(KEY, JSON.stringify(c), opts),
  clear: () => SecureStore.deleteItemAsync(KEY, opts),
};

/** Small preferences. */
export const prefs = {
  load: (key: string) => SecureStore.getItemAsync(`twanagent.pref.${key}`, opts).catch(() => null),
  save: (key: string, value: string) => void SecureStore.setItemAsync(`twanagent.pref.${key}`, value, opts).catch(() => {}),
};

export const appPrefs = new PrefStore<AppPrefs>(DEFAULT_PREFS, () => prefs.load("app"), parseAppPrefs, (t) => prefs.save("app", t));

const quiet = (p: () => Promise<void>) => {
  if (appPrefs.get().haptics) void p().catch(() => {});
};
export const haptic = {
  tap: () => quiet(() => Haptics.selectionAsync()),
  light: () => quiet(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  medium: () => quiet(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),
  success: () => quiet(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  warn: () => quiet(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),
  error: () => quiet(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
};
