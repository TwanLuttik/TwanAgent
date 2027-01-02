import { createNavigationContainerRef, DarkTheme, NavigationContainer, StackActions, useIsFocused, type InitialState, type NavigationState, type Theme } from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackNavigationOptions, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { targetOf } from "../alerts/runtime";
import { ImageViewer } from "../chat/Images";
import { MessageMenu } from "../chat/MessageMenu";
import type { CaptainClient, CaptainRef } from "../client/types";
import { ClientContext, useClient } from "../hooks/useClient";
import { useReducedMotion } from "../hooks/useMotion";
import { scopeClient } from "../lib/scoped-client";
import { depthBack, entriesFor, follow, viewingIn, type AppSettingsParams, type ConfigStart, type Entry, type Route, type Routes } from "../lib/stack";
import { haptic } from "../platform/native";
import { runtime } from "../platform/runtime";
import { CaptainScreen } from "../screens/CaptainScreen";
import { ConfigScreen } from "../screens/ConfigScreen";
import { CreateScreen } from "../screens/CreateScreen";
import { DocScreen } from "../screens/DocScreen";
import { ListScreen } from "../screens/ListScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { UsageScreen } from "../screens/UsageScreen";
import { MemberPage } from "../team/MemberPage";
import { CoverAvatars } from "../ui/Avatar";
import { OpenDocContext, type OpenDoc } from "../ui/DocLinks";
import { C } from "../ui/theme";

const Stack = createNativeStackNavigator<Routes>();
const theme: Theme = { ...DarkTheme, colors: { ...DarkTheme.colors, background: C.canvas, card: C.canvas, primary: C.accentSoft, text: C.ink, border: C.hair, notification: C.warn } };

type Nav = { open: (r: CaptainRef) => void; left: (told: boolean) => void };
const NavContext = createContext<Nav>(null!);
const Root = createContext<CaptainClient>(null!);

const topOf = (s: NavigationState | undefined) => (s ? (s.routes[s.index] as Entry) : undefined);

function useScoped(captainId: string, memberId?: string) {
  const client = useContext(Root);
  return useMemo(() => scopeClient(client, captainId, memberId), [client, captainId, memberId]);
}

/** Holds avatars and loops still once a screen is fully covered. */
function useCoveredLater(navigation: NativeStackScreenProps<Routes>["navigation"], focused: boolean) {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    if (focused) setCovered(false);
    return navigation.addListener("transitionEnd", (e) => setCovered(e.data.closing && !navigation.isFocused()));
  }, [navigation, focused]);
  return covered && !focused;
}

type Navigation = NativeStackScreenProps<Routes>["navigation"];

function useFrame(navigation: Navigation) {
  const back = useCallback(() => navigation.isFocused() && navigation.goBack(), [navigation]);
  const lock = useCallback((locked: boolean) => navigation.setOptions({ gestureEnabled: !locked }), [navigation]);
  return { back, lock };
}

function ListRoute({ navigation }: NativeStackScreenProps<Routes, "List">) {
  const { open } = useContext(NavContext);
  const root = useContext(Root);
  const settings = useCallback((at: AppSettingsParams = {}) => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    navigation.push("Settings", at);
  }, [navigation]);
  const create = useCallback(() => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    navigation.push("Create", {});
  }, [navigation]);
  const configure = useCallback((target: CaptainRef) => {
    if (!navigation.isFocused()) return;
    haptic.medium();
    const params = { target, peek: true };
    follow(root, { name: "Config", params });
    navigation.push("Config", params);
  }, [navigation, root]);
  const focused = useIsFocused();
  const covered = useCoveredLater(navigation, focused);
  const usage = useCallback(() => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    navigation.push("Usage", {});
  }, [navigation]);
  return (
    <CoverAvatars covered={covered}>
      <ListScreen onOpen={open} onUsage={usage} onSettings={settings} onCreate={create} onConfigure={configure} />
    </CoverAvatars>
  );
}

function SettingsRoute({ route, navigation }: NativeStackScreenProps<Routes, "Settings">) {
  const { left } = useContext(NavContext);
  const { back, lock } = useFrame(navigation);
  return <SettingsScreen {...route.params} onBack={back} onLeft={left} onLock={lock} />;
}

function CreateRoute({ route, navigation }: NativeStackScreenProps<Routes, "Create">) {
  const root = useContext(Root);
  const { back, lock } = useFrame(navigation);
  const created = useCallback((target: CaptainRef, warning?: string) => {
    const params = { target, warning };
    follow(root, { name: "Captain", params });
    navigation.replace("Captain", params);
  }, [navigation, root]);
  return <CreateScreen {...route.params} onBack={back} onCreated={created} onLock={lock} />;
}

function ConfigRoute({ route, navigation }: NativeStackScreenProps<Routes, "Config">) {
  const { target, peek } = route.params;
  const root = useContext(Root);
  const scoped = useScoped(target.captain.id);
  const focused = useIsFocused();
  const covered = useCoveredLater(navigation, focused);
  const { back, lock } = useFrame(navigation);
  const go = useCallback((to: ConfigStart) => {
    if (!navigation.isFocused()) return;
    Keyboard.dismiss();
    navigation.push("Config", { ...to, target, peek });
  }, [navigation, target, peek]);
  const chat = useCallback((r: CaptainRef) => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    const params = { target: r };
    follow(root, { name: "Captain", params });
    navigation.replace("Captain", params);
  }, [navigation, root]);
  return (
    <ClientContext.Provider value={scoped}>
      <CoverAvatars covered={covered}>
        <ConfigScreen {...route.params} focused={focused} onBack={back} onGo={go} onChat={peek ? chat : undefined} onLock={lock} />
      </CoverAvatars>
    </ClientContext.Provider>
  );
}

function UsageRoute({ route, navigation }: NativeStackScreenProps<Routes, "Usage">) {
  const back = useCallback(() => navigation.isFocused() && navigation.goBack(), [navigation]);
  return <UsageScreen {...route.params} onBack={back} />;
}

// Dragging across the chart must not swipe back. The edge still does.
const USAGE_OPTIONS: NativeStackNavigationOptions = { fullScreenGestureEnabled: false };

/** Pushes a document above this screen. The chat underneath stays open. */
function useOpenAbove(navigation: NativeStackScreenProps<Routes>["navigation"], target: CaptainRef, under?: string): OpenDoc {
  return useCallback<OpenDoc>((doc, anchor) => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    Keyboard.dismiss();
    const { id, name, path, member_id } = doc;
    navigation.push("Doc", { target, under, anchor, doc: { id, name, path, member_id } });
  }, [navigation, target, under]);
}

function DocRoute({ route, navigation }: NativeStackScreenProps<Routes, "Doc">) {
  const { target, under, ...start } = route.params;
  const scoped = useScoped(target.captain.id, under);
  const open = useOpenAbove(navigation, target, under);
  const back = useCallback(() => navigation.isFocused() && navigation.goBack(), [navigation]);
  const [below] = useState(() => {
    const stack = navigation.getState().routes as Entry[];
    const prev = stack[stack.findIndex((r) => r.key === route.key) - 1];
    if (prev?.name === "Doc") return prev.params?.doc.name;
    if (prev?.name === "Member") return "team member";
    return target.captain.name || scoped.getState().captains.find((r) => r.captain.id === target.captain.id)?.captain.name || "chat";
  });
  // Sideways scrolling through code and tables must not swipe back.
  const sideways = useCallback((wide: boolean) => navigation.setOptions({ fullScreenGestureEnabled: !wide }), [navigation]);
  return (
    <ClientContext.Provider value={scoped}>
      <OpenDocContext.Provider value={open}>
        <DocScreen {...start} backTo={below} onBack={back} onWide={sideways} />
      </OpenDocContext.Provider>
    </ClientContext.Provider>
  );
}

function CaptainRoute({ route, navigation }: NativeStackScreenProps<Routes, "Captain">) {
  const { target, ...start } = route.params;
  const { open } = useContext(NavContext);
  const root = useContext(Root);
  const scoped = useScoped(target.captain.id);
  const focused = useIsFocused();
  const covered = useCoveredLater(navigation, focused);
  const [below] = useState(() => {
    const stack = navigation.getState().routes as Entry[];
    const prev = stack[stack.findIndex((r) => r.key === route.key) - 1];
    return prev && (prev.name === "Captain" || prev.name === "Member") ? prev.params?.target.captain.name || "previous captain" : "";
  });
  const back = useCallback(() => navigation.isFocused() && navigation.goBack(), [navigation]);
  const home = useCallback(() => {
    haptic.medium();
    navigation.popToTop();
  }, [navigation]);
  const member = useCallback((memberId: string) => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    Keyboard.dismiss();
    const params = { target, memberId };
    follow(root, { name: "Member", params });
    navigation.push("Member", params);
  }, [navigation, root, target]);
  const lock = useCallback((locked: boolean) => navigation.setOptions({ gestureEnabled: !locked }), [navigation]);
  const openDoc = useOpenAbove(navigation, target);
  const configure = useCallback(() => {
    if (!navigation.isFocused()) return;
    haptic.tap();
    Keyboard.dismiss();
    navigation.push("Config", { target });
  }, [navigation, target]);
  return (
    <ClientContext.Provider value={scoped}>
      <OpenDocContext.Provider value={openDoc}>
        <CoverAvatars covered={covered}>
          <CaptainScreen {...start} target={target} focused={focused} backTo={below || undefined} onBack={back} onHome={below ? home : undefined} onOpen={open} onMember={member} onConfigure={configure} onLock={lock} />
        </CoverAvatars>
      </OpenDocContext.Provider>
    </ClientContext.Provider>
  );
}

function MemberRoute({ route, navigation }: NativeStackScreenProps<Routes, "Member">) {
  const { target, memberId } = route.params;
  const scoped = useScoped(target.captain.id, memberId);
  const openDoc = useOpenAbove(navigation, target, memberId);
  const back = useCallback(() => navigation.isFocused() && navigation.goBack(), [navigation]);
  const sent = useCallback(() => {
    const stack = navigation.getState().routes;
    const prev = stack[stack.findIndex((r) => r.key === route.key) - 1];
    if (prev?.name === "Captain") navigation.dispatch({ type: "SET_PARAMS", payload: { params: { toChat: Date.now() } }, source: prev.key });
    navigation.goBack();
  }, [navigation, route.key]);
  return (
    <ClientContext.Provider value={scoped}>
      <ImageViewer>
        <MessageMenu>
          <OpenDocContext.Provider value={openDoc}>
            <MemberPage memberId={memberId} onBack={back} onSent={sent} />
          </OpenDocContext.Provider>
        </MessageMenu>
      </ImageViewer>
    </ClientContext.Provider>
  );
}

/** The native stack. The client's open chat follows whichever screen is on top. */
export function Navigator({ route, onLeft }: { route: Route; onLeft: (told: boolean) => void }) {
  const client = useClient();
  const calm = useReducedMotion();
  const [ref] = useState(() => createNavigationContainerRef<Routes>());
  const [initial] = useState(() => {
    // A notification that launched the app opens straight on its captain.
    const tap = runtime.takeTap(client);
    if (!tap) return entriesFor(route);
    const target = targetOf(tap, client.getState().captains);
    return entriesFor(target ? { k: "captain", target } : { k: "list" });
  });
  const stack = useRef<readonly Entry[]>(initial);
  const leftRef = useRef(onLeft);
  leftRef.current = onLeft;

  const sync = useCallback(() => {
    const top = stack.current[stack.current.length - 1];
    follow(client, top);
    runtime.view(client, viewingIn(top));
  }, [client]);
  useEffect(() => () => runtime.view(client, null), [client]);
  useEffect(() => {
    sync();
    // Dedupe can move the open captain to another host.
    let seen = client.getState().captains;
    return client.subscribe(() => {
      const now = client.getState().captains;
      if (now === seen) return;
      seen = now;
      sync();
    });
  }, [client, sync]);

  const track = useCallback((s: NavigationState | undefined) => {
    if (!topOf(s)) return;
    stack.current = s!.routes as Entry[];
    sync();
  }, [sync]);

  /** Opens what a tapped notification is about. */
  const answer = useCallback(() => {
    if (!ref.isReady()) return;
    const tap = runtime.takeTap(client);
    if (!tap) return;
    Keyboard.dismiss();
    const list = (ref.getRootState()?.routes ?? stack.current) as Entry[];
    const target = targetOf(tap, client.getState().captains);
    if (!target) {
      if (list.length > 1) ref.dispatch(StackActions.popToTop());
      return;
    }
    const id = target.captain.id;
    const top = list[list.length - 1];
    const n = viewingIn(top) === id ? 0 : depthBack(list, id);
    if (n || viewingIn(top) === id) {
      const at = list[list.length - 1 - n];
      if (n) {
        stack.current = list.slice(0, list.length - n);
        sync();
        ref.dispatch(StackActions.pop(n));
      }
      ref.dispatch({ type: "SET_PARAMS", payload: { params: { toChat: Date.now() } }, source: at.key });
      return;
    }
    stack.current = [...list, { name: "Captain", params: { target } }];
    sync();
    ref.dispatch(StackActions.push("Captain", { target }));
  }, [client, ref, sync]);
  useEffect(() => runtime.subscribe(answer), [answer]);

  const nav = useMemo<Nav>(() => {
    let last = 0;
    return {
      left: (told) => leftRef.current(told),
      open: (target) => {
        if (!ref.isReady() || Date.now() - last < 400) return;
        const list = (ref.getRootState()?.routes ?? stack.current) as Entry[];
        const top = list[list.length - 1];
        const id = target.captain.id;
        if (top.name === "Captain" && top.params?.target.captain.id === id) return;
        last = Date.now();
        Keyboard.dismiss();
        const n = depthBack(list, id);
        if (n) {
          stack.current = list.slice(0, list.length - n);
          sync();
          ref.dispatch(StackActions.pop(n));
        } else {
          // Open before pushing, so a cached chat is there on the first frame.
          stack.current = [...list, { name: "Captain", params: { target } }];
          sync();
          ref.dispatch(StackActions.push("Captain", { target }));
        }
      },
    };
  }, [ref, sync]);

  const options = useMemo<NativeStackNavigationOptions>(() => ({
    headerShown: false,
    contentStyle: { backgroundColor: C.canvas },
    gestureEnabled: true,
    fullScreenGestureEnabled: true,
    animation: calm ? "fade" : Platform.OS === "android" ? "ios_from_right" : "default",
    animationMatchesGesture: true,
  }), [calm]);
  // A cancelled swipe never changes the stack; this only makes sure.
  const listeners = useMemo(() => ({ gestureCancel: () => track(ref.getRootState()), transitionEnd: () => track(ref.getRootState()) }), [ref, track]);

  return (
    <Root.Provider value={client}>
      <NavContext.Provider value={nav}>
        <NavigationContainer ref={ref} theme={theme} initialState={{ routes: initial } as InitialState} onReady={() => {
            track(ref.getRootState());
            answer();
          }} onStateChange={track}>
          <Stack.Navigator screenOptions={options} screenListeners={listeners}>
            <Stack.Screen name="List" component={ListRoute} />
            <Stack.Screen name="Captain" component={CaptainRoute} />
            <Stack.Screen name="Member" component={MemberRoute} />
            <Stack.Screen name="Doc" component={DocRoute} />
            <Stack.Screen name="Usage" component={UsageRoute} options={USAGE_OPTIONS} />
            <Stack.Screen name="Settings" component={SettingsRoute} />
            {/* Sideways drags in forms and pickers must not swipe back. */}
            <Stack.Screen name="Create" component={CreateRoute} options={USAGE_OPTIONS} />
            <Stack.Screen name="Config" component={ConfigRoute} options={({ route }) => (route.params.page ? USAGE_OPTIONS : {})} />
          </Stack.Navigator>
        </NavigationContainer>
      </NavContext.Provider>
    </Root.Provider>
  );
}
