import type { CaptainClient, CaptainRef } from "../client/types.ts";

/** A simulated dictation, for demo screenshots. */
export type DictationPreview = "talk" | "idle" | "finishing" | "languages" | "denied";
export type CaptainParams = { target: CaptainRef; tab?: "chat" | "team"; picking?: boolean; image?: boolean; dictate?: DictationPreview; toChat?: number };
export type MemberParams = { target: CaptainRef; memberId: string };
export type Routes = { List: { sheet?: boolean } | undefined; Captain: CaptainParams; Member: MemberParams };
export type Entry = { [K in keyof Routes]: { name: K; params?: Routes[K]; key?: string } }[keyof Routes];

/** Where the app starts. */
export type Route = { k: "list"; sheet?: boolean } | { k: "captain"; target: CaptainRef; tab?: "chat" | "team"; member?: string; picking?: boolean; image?: boolean; dictate?: DictationPreview };

export function entriesFor(r: Route): Entry[] {
  if (r.k === "list") return [{ name: "List", params: { sheet: r.sheet } }];
  const out: Entry[] = [{ name: "List" }, { name: "Captain", params: { target: r.target, tab: r.tab, picking: r.picking, image: r.image, dictate: r.dictate } }];
  if (r.member) out.push({ name: "Member", params: { target: r.target, memberId: r.member } });
  return out;
}

/** Points the client's single open chat at the screen on top. Safe to call repeatedly. */
export function follow(client: CaptainClient, top: Entry | undefined) {
  if (!top || top.name === "List" || !top.params) return client.close();
  const { target } = top.params;
  const id = target.captain.id;
  // Follow the captain if dedupe moves it to another host.
  const hostId = client.getState().captains.find((r) => r.captain.id === id)?.hostId ?? target.hostId;
  client.open(hostId, id);
  const member = client.getState().member;
  if (top.name === "Member" && top.params) {
    if (member?.memberId !== top.params.memberId) client.openMember(top.params.memberId);
  } else if (member) client.closeMember();
}

/** How many screens to pop to reach a captain already in the stack, or 0 when it isn't there. */
export function depthBack(stack: readonly Entry[], captainId: string) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i];
    if (e.name === "Captain" && e.params?.target.captain.id === captainId) return stack.length - 1 - i;
  }
  return 0;
}
