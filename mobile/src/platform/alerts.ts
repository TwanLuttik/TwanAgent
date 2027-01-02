// modules/captain-alerts, seen from JavaScript. Absent on Android and in builds made before it.
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { BackgroundEvent, BackgroundHost } from "../alerts/background";
import type { Notice } from "../alerts/coalesce";
import type { LiveCenter } from "../alerts/live-sink";
import type { NoticeCenter, Permission } from "../alerts/notifier";
import type { Disk } from "../alerts/pipeline";
import type { Tap } from "../alerts/runtime";

type Native = {
  addListener(event: "onEvent", fn: (e: { event: BackgroundEvent | "tap" | "liveDismissed" }) => void): { remove(): void };
  canWatch(): boolean;
  permission(): Promise<Permission>;
  request(): Promise<Permission>;
  post(n: Notice): Promise<boolean>;
  clear(captainId: string): Promise<void>;
  clearAll(): void;
  setViewing(captainId: string): void;
  takeTap(): Tap | null;
  openSettings(): void;
  readSeen(): string | null;
  writeSeen(text: string): void;
  clearSeen(): void;
  attach(): Promise<boolean>;
  takeLink(): Promise<string | null>;
  unlocked(): Promise<boolean>;
  arm(linger: boolean, refresh: boolean): void;
  releaseTime(): void;
  refreshed(ok: boolean): void;
  watch(title: string, subtitle: string, progress: number): Promise<boolean>;
  progress(title: string, subtitle: string, progress: number): void;
  unwatch(ok: boolean): void;
  // Missing in builds made before the Live Activity.
  liveScheme?(): string | null;
  liveEnabled(): boolean;
  liveAdopt(): Promise<string | null>;
  liveStart(owner: string, json: string, stale: number): Promise<"ok" | "later" | "off">;
  liveUpdate(json: string, stale: number): Promise<boolean>;
  liveEnd(json: string, linger: number): Promise<void>;
  liveSettings(): void;
  readLive(): string | null;
  writeLive(text: string): void;
  clearLive(): void;
};

function live(n: Native) {
  const scheme = typeof n.liveScheme === "function" ? n.liveScheme() : null;
  if (!scheme) return null;
  const center: LiveCenter = {
    scheme,
    enabled: () => n.liveEnabled(),
    adopt: async () => {
      const raw = await n.liveAdopt();
      return raw ? JSON.parse(raw) : null;
    },
    start: (owner, s, stale) => n.liveStart(owner, JSON.stringify(s), stale),
    update: (s, stale) => n.liveUpdate(JSON.stringify(s), stale),
    end: (s, linger) => n.liveEnd(s ? JSON.stringify(s) : "", linger),
    onDismiss: (fn) => {
      const sub = n.addListener("onEvent", (e) => e.event === "liveDismissed" && fn());
      return () => sub.remove();
    },
  };
  const disk: Disk = { read: () => n.readLive(), write: (t) => n.writeLive(t), clear: () => n.clearLive() };
  return { center, disk, openSettings: () => n.liveSettings() };
}

const native = Platform.OS === "ios" ? requireOptionalNativeModule<Native>("CaptainAlerts") : null;

/** Whether keychain items that need an unlocked phone can be read now. */
export const unlocked = async () => (native ? native.unlocked() : true);

function wrap(n: Native) {
  const center: NoticeCenter = {
    permission: () => n.permission(),
    request: () => n.request(),
    post: async (notice) => void (await n.post(notice)),
    clear: (id) => n.clear(id),
    clearAll: async () => n.clearAll(),
  };
  const host: BackgroundHost = {
    canWatch: n.canWatch(),
    arm: (o) => n.arm(o.linger, o.refresh),
    release: () => n.releaseTime(),
    refreshed: (ok) => n.refreshed(ok),
    watch: (w) => n.watch(w.title, w.subtitle, w.progress),
    progress: (w) => n.progress(w.title, w.subtitle, w.progress),
    unwatch: (ok) => n.unwatch(ok),
  };
  const disk: Disk = { read: () => n.readSeen(), write: (t) => n.writeSeen(t), clear: () => n.clearSeen() };
  return {
    center,
    host,
    disk,
    listen: (fn: (e: BackgroundEvent | "tap") => void) => void n.addListener("onEvent", (e) => e.event !== "liveDismissed" && fn(e.event)),
    attach: () => n.attach(),
    takeTap: () => n.takeTap(),
    takeLink: () => n.takeLink().catch(() => null),
    setViewing: (id: string | null) => n.setViewing(id ?? ""),
    openSettings: () => n.openSettings(),
    live: live(n),
  };
}

export const alertsPlatform = native ? wrap(native) : null;
