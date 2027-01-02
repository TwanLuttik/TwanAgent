import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import type { Credentials, CredentialStore } from "../client/types";
import type { Random } from "../protocol/crypto";

export const random: Random = (n) => new Uint8Array(Crypto.getRandomBytes(n));
export const deviceName = () => Device.deviceName || Device.modelName || (Platform.OS === "ios" ? "iPhone" : "Android phone");
export const platform = Platform.OS;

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

/** Small preferences. The keychain is the only storage this app ships. */
export const prefs = {
  load: (key: string) => SecureStore.getItemAsync(`twanagent.pref.${key}`, opts).catch(() => null),
  save: (key: string, value: string) => void SecureStore.setItemAsync(`twanagent.pref.${key}`, value, opts).catch(() => {}),
};

const quiet = (p: Promise<void>) => void p.catch(() => {});
export const haptic = {
  tap: () => quiet(Haptics.selectionAsync()),
  light: () => quiet(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  medium: () => quiet(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),
  success: () => quiet(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  warn: () => quiet(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),
  error: () => quiet(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
};
