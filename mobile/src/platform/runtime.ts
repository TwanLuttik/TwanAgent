import { LiveSink } from "../alerts/live-sink";
import { Runtime, type SinkMaker } from "../alerts/runtime";
import { Manager } from "../client/manager";
import type { Session } from "../protocol/connection";
import { alertsPlatform } from "./alerts";
import { clearUsageDisk, usageDisk } from "./cache";
import { pump } from "./clock";
import { appPrefs, random, secureStore } from "./native";

// Debug builds of the desktop listen one port up, beside an installed release.
const ALT_PORT = __DEV__ ? 8743 : undefined;

/**
 * Consumers of captain activity besides notifications. Each gets every frame,
 * presence change, and action, also when the app runs with no screen mounted.
 */
const SINKS: SinkMaker[] = [
  // The demo starts one only when asked, from its own screens.
  ({ owner, demo }) => {
    const live = alertsPlatform?.live;
    if (!live || demo) return null;
    return new LiveSink({ center: live.center, disk: live.disk, owner, on: () => (appPrefs.loaded ? appPrefs.get().liveActivity : null) });
  },
];

/** The app's connection. It lives outside React so background launches can use it. */
export const runtime = new Runtime<Session>({
  store: secureStore,
  prefs: appPrefs,
  make: (creds, initial, onRevoked) => new Manager({ creds, initial, store: secureStore, usageDisk, altPort: ALT_PORT, random, onRevoked }),
  forget: clearUsageDisk,
  platform: alertsPlatform,
  sinks: SINKS,
  pump,
});
