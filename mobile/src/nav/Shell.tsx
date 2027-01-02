import { StatusBar } from "expo-status-bar";
import type { ReactNode } from "react";
import { View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import type { CaptainClient } from "../client/types";
import { ClientContext } from "../hooks/useClient";
import { clearDrafts } from "../hooks/useDraft";
import type { Route } from "../lib/stack";
import { C } from "../ui/theme";
import { Toasts } from "../ui/Toast";
import { Navigator } from "./Navigator";

/** Providers every screen relies on. */
export function Shell({ children }: { children: ReactNode }) {
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: C.canvas }}>
      <SafeAreaProvider style={{ backgroundColor: C.canvas }}>
        <KeyboardProvider statusBarTranslucent navigationBarTranslucent preserveEdgeToEdge>
          <StatusBar style="light" />
          <Toasts>
            <View style={{ flex: 1, backgroundColor: C.canvas }}>{children}</View>
          </Toasts>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const keys = new WeakMap<CaptainClient, number>();
let next = 0;

/** One connected workspace. A new client gets a fresh stack. */
export function Main({ client, route, onLeft }: { client: CaptainClient; route: Route; onLeft: (told: boolean) => void }) {
  let key = keys.get(client);
  if (key === undefined) keys.set(client, (key = ++next));
  return (
    <ClientContext.Provider value={client}>
      {/* No fade here: Liquid Glass doesn't render under a fading parent. */}
      <Navigator key={key} route={route} onLeft={(told) => { clearDrafts(); onLeft(told); }} />
    </ClientContext.Provider>
  );
}
