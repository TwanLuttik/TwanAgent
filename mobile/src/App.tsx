import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform, Settings } from "react-native";
import { Manager, pair, type Paired } from "./client/manager";
import { useNetworkChanges } from "./connect";
import type { CaptainClient, Credentials } from "./client/types";
import { demo, demoAddressPairing } from "./demo";
import type { Route } from "./lib/stack";
import { demoRoute, demoSettings, demoUsage } from "./nav/demo";
import { Main, Shell } from "./nav/Shell";
import { clearUsageDisk, usageDisk } from "./platform/cache";
import { platform, random, secureStore } from "./platform/native";
import type { Session } from "./protocol/connection";
import { isPairingLink } from "./protocol/link";
import type { PairingLink } from "./protocol/types";
import { PairScreen, type Incoming } from "./screens/PairScreen";

// The dev app has its own scheme, twanagent-dev.
const DEMO_LINK = /^twanagent(?:-dev)?:\/\/demo\/?([a-z]*)/i;

// Debug builds of the desktop listen one port up, beside an installed release.
const ALT_PORT = __DEV__ ? 8743 : undefined;

type App = { k: "boot" } | { k: "pair"; notice?: string; preview?: boolean } | { k: "main"; client: CaptainClient; demo: boolean; route: Route; repairing?: boolean };

export default function Root() {
  return (
    <Shell>
      <App />
    </Shell>
  );
}

function App() {
  const [app, setApp] = useState<App>({ k: "boot" });
  const [incoming, setIncoming] = useState<Incoming>(null);
  const current = useRef<CaptainClient | null>(null);

  const enter = useCallback((client: CaptainClient, isDemo: boolean, route: Route = { k: "list" }) => {
    current.current?.stop();
    current.current = client;
    client.start();
    setIncoming(null);
    setApp({ k: "main", client, demo: isDemo, route });
  }, []);

  const exit = useCallback((notice?: string) => {
    current.current?.stop();
    current.current = null;
    setIncoming(null);
    setApp({ k: "pair", notice });
  }, []);

  const real = useCallback((creds: Credentials, initial?: Session) => new Manager({ creds, initial, store: secureStore, usageDisk, altPort: ALT_PORT, random, onRevoked: () => exit("This phone's access was removed. Pair again to reconnect.") }), [exit]);

  useEffect(() => {
    let booted = false;
    const handle = (url: string | null | undefined) => {
      if (!url) return false;
      const d = DEMO_LINK.exec(url);
      if (d && demo) {
        if (d[1] === "pair") exit();
        else if (d[1] === "address") {
          exit();
          setApp({ k: "pair", preview: true });
        }
        else enter(demo(random, demoUsage(d[1]), d[1] === "doccards" ? "cards" : "normal", demoSettings(d[1])), true, demoRoute(d[1]));
        return true;
      }
      if (isPairingLink(url)) {
        setIncoming({ url, n: Date.now() });
        setApp((a) => (a.k === "main" ? { ...a, repairing: true } : a));
      }
      return false;
    };
    (async () => {
      let url = await Linking.getInitialURL().catch(() => null);
      // `simctl launch <id> <bundle> -demoScreen chat` opens a demo screen without a prompt.
      const screen = demo && Platform.OS === "ios" ? Settings.get("demoScreen") : null;
      if (typeof screen === "string") url = `twanagent://demo/${screen}`;
      const creds = await secureStore.load().catch(() => null);
      booted = true;
      if (url && DEMO_LINK.test(url) && handle(url)) return;
      if (creds) enter(real(creds), false);
      else {
        clearUsageDisk();
        setApp({ k: "pair" });
      }
      handle(url);
    })();
    const sub = Linking.addEventListener("url", (e) => booted && handle(e.url));
    let last = AppState.currentState;
    const life = AppState.addEventListener("change", (next) => {
      if (next === "active" && last !== "active") current.current?.resume();
      if (next !== "inactive") last = next;
    });
    return () => {
      sub.remove();
      life.remove();
      current.current?.stop();
    };
  }, [enter, exit, real]);

  useNetworkChanges((kind) => current.current?.networkChanged(kind));

  const join = async (link: PairingLink, name: string) => keep(await pair(link, { random, name, platform }));
  const keep = async ({ creds, session }: Paired) => {
    try {
      await secureStore.save(creds);
    } catch {
      session.close();
      throw new Error("Couldn't save the pairing securely on this phone.");
    }
    // Whatever was kept belongs to the pairing this one replaces.
    current.current?.usage.wipe();
    clearUsageDisk();
    enter(real(creds, session), false);
  };

  let body = null;
  if (app.k === "pair") body = <PairScreen key={app.preview ? "preview" : "pair"} incoming={incoming} notice={app.notice} onJoin={join} onPaired={keep} preview={app.preview && demoAddressPairing ? (a, h) => demoAddressPairing!(a, { ...h, onDone: () => enter(demo!(random), true) }) : undefined} onDemo={demo ? () => enter(demo!(random), true) : undefined} />;
  else if (app.k === "main" && app.repairing)
    body = (
      <PairScreen
        incoming={incoming}
        replacing={app.demo ? undefined : app.client.getState().identity.name || "your current workspace"}
        onJoin={join}
        onPaired={keep}
        onCancel={() => {
          setIncoming(null);
          setApp({ ...app, repairing: false });
        }}
      />
    );
  else if (app.k === "main") {
    body = <Main client={app.client} route={app.route} onLeft={(told) => exit(told || app.demo ? undefined : "Removed from this phone, but no host could be reached. Revoke this device in TwanAgent on your computer too.")} />;
  }

  return body;
}
