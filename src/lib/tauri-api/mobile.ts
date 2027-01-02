import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MobileAction, MobileOffer, MobileStatus } from "../mobile-access.ts";

export const mobileControl = (request: MobileAction) => invoke<MobileStatus>("mobile_control", { request });

export async function mobileOffer(): Promise<MobileOffer> {
  const reply = await invoke<MobileOffer | MobileStatus>("mobile_control", { request: { op: "pair" } });
  if ("link" in reply) return reply;
  throw new Error(reply.ready ? "Couldn't start pairing." : reply.error);
}

export function onMobileChanged(fn: () => void): Promise<UnlistenFn> {
  return listen("dev-mobile", () => fn());
}

export type MobileModelChange = { id: string; home: string; model: string; effort: string; context_window: number | null };

/** A phone changed a local captain's model. */
export function onMobileModelChanged(fn: (change: MobileModelChange) => void): Promise<UnlistenFn> {
  return listen<MobileModelChange>("dev-mobile-model", (ev) => fn(ev.payload));
}
