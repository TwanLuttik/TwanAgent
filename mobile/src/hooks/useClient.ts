import { createContext, useContext, useSyncExternalStore } from "react";
import type { CaptainClient, ClientState } from "../client/types";

export const ClientContext = createContext<CaptainClient | null>(null);

export function useClient(): CaptainClient {
  return useContext(ClientContext)!;
}

export function useClientState(): ClientState {
  const c = useClient();
  return useSyncExternalStore(c.subscribe, c.getState);
}
