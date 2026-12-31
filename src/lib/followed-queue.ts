import type { ChatMessage } from "./chat-types.ts";
import { chatShouldQueue } from "./turn.ts";

type Turns = { has(id: string): boolean };
type Drain = (id: string, workspace: string, messages: ChatMessage[]) => void;

/** Turns this window only watches have no `runTurn` of their own to send the queue afterwards. */
const drains = new WeakMap<Turns, Drain>();

export function bindFollowedQueue(turns: Turns, drain: Drain): void {
  drains.set(turns, drain);
}

/** Call after the watched turn left `turns`. A newer turn on the same chat sends the queue itself. */
export function releaseFollowedQueue(turns: Turns | undefined, id: string, workspace: string, messages: ChatMessage[]): boolean {
  if (!turns || !id || !workspace || chatShouldQueue(turns, id)) return false;
  const drain = drains.get(turns);
  if (!drain) return false;
  drain(id, workspace, messages);
  return true;
}
