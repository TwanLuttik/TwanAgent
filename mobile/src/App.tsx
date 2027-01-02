import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform, Settings, View } from "react-native";
import { parseCaptainLink } from "./alerts/live";
import { pair, type Paired } from "./client/manager";
import { useNetworkChanges } from "./connect";
import type { CaptainClient } from "./client/types";
import { demo, demoAddressPairing, demoAlerts } from "./demo";
import type { Route } from "./lib/stack";
import { demoRoute, demoSettings, demoUsage } from "./nav/demo";
import { Main, Shell } from "./nav/Shell";
import { alertsPlatform } from "./platform/alerts";
import { platform, random, secureStore } from "./platform/native";
import { runtime } from "./platform/runtime";
import { isPairingLink } from "./protocol/link";
import type { PairingLink } from "./protocol/types";
import { PairScreen, type Incoming } from "./screens/PairScreen";
import { Empty, Pill } from "./ui/controls";

// The dev app has its own scheme, twanagent-dev.
const DEMO_LINK = /^twanagent(?:-dev)?:\/\/demo\/?([a-z]*)/i;
const LIST: Route = { k: "list" };

type App = { k: "boot" } | { k: "locked" } | { k: "pair"; notice?: string; preview?: boolean } | { k: "main"; client: CaptainClient; demo: boolean; route: Route; repairing?: boolean };

const current = () => {
  const s = runtime.get();
  return s.k === "live" ? s.client : null;
};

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
  /** What the next change of the runtime should show. */
  const next = useRef<{ route?: Route; notice?: string; preview?: boolean }>({});

  const play = useCallback((client: CaptainClient, route: Route = LIST) => {
    next.current = { route };
    setIncoming(null);
    void demoAlerts?.stopDemoLive();
    void runtime.play(client);
  }, []);

  const exit = useCallback((o: { notice?: string; preview?: boolean; forget?: boolean } = {}) => {
    next.current = o;
    setIncoming(null);
    void demoAlerts?.stopDemoLive();
    runtime.leave(!!o.forget);
  }, []);

  useEffect(() => {
    let booted = false;
    let mounted = true;
    let seen: unknown = null;
    const follow = () => {
      const s = runtime.get();
      if (!booted || s === seen) return;
      seen = s;
      const n = next.current;
      next.current = {};
      if (s.k === "boot" || s.k === "locked") setApp({ k: s.k });
      else if (s.k === "live") setApp({ k: "main", client: s.client, demo: s.demo, route: n.route ?? LIST });
      else {
        setIncoming(null);
        setApp({ k: "pair", preview: n.preview, notice: s.revoked ? "This phone's access was removed. Pair again to reconnect." : n.notice });
      }
    };
    const off = runtime.subscribe(follow);

    const handle = (url: string | null | undefined) => {
      if (!url) return false;
      const d = DEMO_LINK.exec(url);
      if (d && demo) {
        if (d[1] === "pair") exit();
        else if (d[1] === "address") exit({ preview: true });
        else play(demo(random, demoUsage(d[1]), d[1] === "doccards" ? "cards" : "normal", demoSettings(d[1])), demoRoute(d[1]));
        return true;
      }
      const to = parseCaptainLink(url);
      if (to) {
        // A leftover demo activity outlived its demo.
        if (demo && runtime.get().k === "none") {
          void runtime.play(demo(random)).then(() => runtime.open(to));
          return false;
        }
        runtime.open(to);
        return false;
      }
      if (isPairingLink(url)) {
        setIncoming({ url, n: Date.now() });
        setApp((a) => (a.k === "main" ? { ...a, repairing: true } : a));
      }
      return false;
    };
    (async () => {
      // A link that opened the screen after a background launch is only known natively.
      const [first, late] = await Promise.all([Linking.getInitialURL().catch(() => null), alertsPlatform?.takeLink()]);
      let url = first ?? late;
      // `simctl launch <id> <bundle> -demoScreen chat` opens a demo screen without a prompt.
      const screen = demo && Platform.OS === "ios" ? Settings.get("demoScreen") : null;
      if (typeof screen === "string") url = `twanagent://demo/${screen}`;
      const preview = !!url && !!demo && DEMO_LINK.test(url);
      if (!preview) await runtime.boot();
      if (!mounted) return;
      booted = true;
      if (preview && handle(url)) return;
      if (AppState.currentState === "active") runtime.shown(false);
      // Before the first screen, so a link opens straight on its captain.
      const early = parseCaptainLink(url) && runtime.get().k !== "none";
      if (early) handle(url);
      follow();
      if (!early) handle(url);
    })();
    const sub = Linking.addEventListener("url", (e) => booted && handle(e.url));
    let last = AppState.currentState;
    const life = AppState.addEventListener("change", (now) => {
      if (now === "active" && last !== "active") runtime.shown(last === "background" || !alertsPlatform);
      if (now !== "inactive") last = now;
    });
    return () => {
      mounted = false;
      off();
      sub.remove();
      life.remove();
    };
  }, [play, exit]);

  // A locked keychain usually opens within moments of the screen coming up.
  const locked = app.k === "locked";
  useEffect(() => {
    if (!locked) return;
    const t = setInterval(() => AppState.currentState === "active" && void runtime.boot(), 2000);
    return () => clearInterval(t);
  }, [locked]);

  useNetworkChanges((kind) => current()?.networkChanged(kind));

  const join = async (link: PairingLink, name: string) => keep(await pair(link, { random, name, platform }));
  const keep = async ({ creds, session }: Paired) => {
    try {
      await secureStore.save(creds);
    } catch {
      session.close();
      throw new Error("Couldn't save the pairing securely on this phone.");
    }
    // Whatever was kept belongs to the pairing this one replaces.
    setIncoming(null);
    await runtime.join(creds, session);
  };

  let body = null;
  if (app.k === "locked")
    body = (
      <View style={{ flex: 1, justifyContent: "center" }}>
        <Empty icon="lock" title="Can't read your pairing yet" text="This phone's secure storage isn't available right now. Your pairing is still saved.">
          <Pill icon="refresh" label="Try again" onPress={() => void runtime.boot()} />
        </Empty>
      </View>
    );
  else if (app.k === "pair") body = <PairScreen key={app.preview ? "preview" : "pair"} incoming={incoming} notice={app.notice} onJoin={join} onPaired={keep} preview={app.preview && demoAddressPairing ? (a, h) => demoAddressPairing!(a, { ...h, onDone: () => play(demo!(random)) }) : undefined} onDemo={demo ? () => play(demo!(random)) : undefined} />;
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
    body = <Main client={app.client} route={app.route} onLeft={(told) => exit({ forget: true, notice: told || app.demo ? undefined : "Removed from this phone, but no host could be reached. Revoke this device in TwanAgent on your computer too." })} />;
  }

  return body;
}
