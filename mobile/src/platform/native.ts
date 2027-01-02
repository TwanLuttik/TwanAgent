import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { version } from "../../package.json";
import type { CredentialStore } from "../client/types";
import { DEFAULT_PREFS, parseAppPrefs, PrefStore, type AppPrefs } from "../lib/prefs";
import { credentialStore, migratingVault, type Keychain } from "../lib/vault";
import type { Random } from "../protocol/crypto";
import { unlocked } from "./alerts";

export const random: Random = (n) => new Uint8Array(Crypto.getRandomBytes(n));
export const deviceName = () => Device.deviceName || Device.modelName || (Platform.OS === "ios" ? "iPhone" : "Android phone");
export const platform = Platform.OS;

/** The dev app is the only debug build. */
export const appInfo = { version: version, dev: __DEV__ };

function keychain(keychainAccessible: SecureStore.KeychainAccessibilityConstant): Keychain {
  const opts: SecureStore.SecureStoreOptions = { keychainAccessible };
  return {
    get: (key) => SecureStore.getItemAsync(key, opts),
    set: (key, value) => SecureStore.setItemAsync(key, value, opts),
    remove: (key) => SecureStore.deleteItemAsync(key, opts),
  };
}

const before = keychain(SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY);
// Readable on a locked phone once it was unlocked after boot, so background refresh can connect.
// Items never leave this device. Older items move over on their first read.
const vault = Platform.OS === "ios" ? migratingVault(keychain(SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY), before, unlocked) : before;

export const secureStore: CredentialStore = credentialStore(vault);

const prefKey = (key: string) => `twanagent.pref.${key}`;

/** Small preferences. */
export const prefs = {
  load: (key: string) => vault.get(prefKey(key)).catch(() => null),
  save: (key: string, value: string) => void vault.set(prefKey(key), value).catch(() => {}),
};

// A failed read stays a failure here, so defaults never replace what is stored.
export const appPrefs = new PrefStore<AppPrefs>(DEFAULT_PREFS, () => vault.get(prefKey("app")), parseAppPrefs, (t) => prefs.save("app", t));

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
