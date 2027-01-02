import { createNavigationContainerRef, DarkTheme, NavigationContainer, StackActions, useIsFocused, type InitialState, type NavigationState, type Theme } from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackNavigationOptions, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { ImageViewer } from "../chat/Images";
import { MessageMenu } from "../chat/MessageMenu";
import type { CaptainClient, CaptainRef } from "../client/types";
import { ClientContext, useClient } from "../hooks/useClient";
import { useReducedMotion } from "../hooks/useMotion";
import { scopeClient } from "../lib/scoped-client";
import { depthBack, entriesFor, follow, type Entry, type Route, type Routes } from "../lib/stack";
import { haptic } from "../platform/native";
import { CaptainScreen } from "../screens/CaptainScreen";
import { ListScreen } from "../screens/ListScreen";
import { MemberPage } from "../team/MemberPage";
import { CoverAvatars } from "../ui/Avatar";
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

function ListRoute({ route, navigation }: NativeStackScreenProps<Routes, "List">) {
  const { open, left } = useContext(NavContext);
  const focused = useIsFocused();
  const covered = useCoveredLater(navigation, focused);
  return (
    <CoverAvatars covered={covered}>
      <ListScreen sheet={route.params?.sheet} onOpen={open} onLeft={left} />
    </CoverAvatars>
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
    return prev && prev.name !== "List" ? prev.params?.target.captain.name || "previous captain" : "";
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
  return (
    <ClientContext.Provider value={scoped}>
      <CoverAvatars covered={covered}>
        <CaptainScreen {...start} target={target} focused={focused} backTo={below || undefined} onBack={back} onHome={below ? home : undefined} onOpen={open} onMember={member} onLock={lock} />
      </CoverAvatars>
    </ClientContext.Provider>
  );
}

function MemberRoute({ route, navigation }: NativeStackScreenProps<Routes, "Member">) {
  const { target, memberId } = route.params;
  const scoped = useScoped(target.captain.id, memberId);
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
          <MemberPage memberId={memberId} onBack={back} onSent={sent} />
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
  const [initial] = useState(() => entriesFor(route));
  const stack = useRef<readonly Entry[]>(initial);
  const leftRef = useRef(onLeft);
  leftRef.current = onLeft;

  const sync = useCallback(() => follow(client, stack.current[stack.current.length - 1]), [client]);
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
        <NavigationContainer ref={ref} theme={theme} initialState={{ routes: initial } as InitialState} onReady={() => track(ref.getRootState())} onStateChange={track}>
          <Stack.Navigator screenOptions={options} screenListeners={listeners}>
            <Stack.Screen name="List" component={ListRoute} />
            <Stack.Screen name="Captain" component={CaptainRoute} />
            <Stack.Screen name="Member" component={MemberRoute} />
          </Stack.Navigator>
        </NavigationContainer>
      </NavContext.Provider>
    </Root.Provider>
  );
}
