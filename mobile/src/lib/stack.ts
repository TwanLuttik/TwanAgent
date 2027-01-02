import type { DocRef } from "../client/docs.ts";
import type { CaptainClient, CaptainRef } from "../client/types.ts";
import type { UsageRange } from "../protocol/types.ts";
import type { SettingsPage } from "./settings.ts";

/** A simulated dictation, for demo screenshots. */
export type DictationPreview = "talk" | "idle" | "finishing" | "languages" | "denied";
export type CaptainParams = { target: CaptainRef; tab?: "chat" | "team"; picking?: boolean; image?: boolean; dictate?: DictationPreview; toChat?: number; /** Something that went wrong while creating it. */ warning?: string };
export type MemberParams = { target: CaptainRef; memberId: string };
export type UsageTab = "history" | "limits";
/** Where the usage screen opens. `scrub` and `end` are for demo screenshots. */
export type UsageParams = { tab?: UsageTab; range?: UsageRange; metric?: "usd" | "tokens"; by?: "models" | "projects"; scrub?: boolean; end?: boolean };
export type DocStart = { doc: DocRef; anchor?: string; /** For demo screenshots. */ source?: boolean };
/** `under` is the member page the document was opened from, which stays loaded. */
export type DocParams = DocStart & { target: CaptainRef; under?: string };
/** `at` opens on that part; `host` unfolds that host. */
export type AppSettingsParams = { at?: "connection" | "alerts"; host?: string; /** For demo screenshots. */ end?: boolean; /** For demo screenshots. */ alerts?: "on" | "ask" | "denied"; /** Demo only: fires a real notification or Live Activity. */ stage?: "notify" | "live" | "livesolo" | "liveask" | "livedone" };
/** For demo screenshots. */
export type CreateParams = { template?: string; picking?: "project" | "model" };
/**
 * A captain's settings. Without `page` it is the overview. `routine` edits one routine, or a new one as "new".
 * `peek` marks settings opened from the list, which leave the chat closed. `show` is for demo screenshots.
 */
export type ConfigStart = { page?: SettingsPage; routine?: string; show?: string };
export type ConfigParams = ConfigStart & { target: CaptainRef; peek?: boolean };
export type Routes = { List: {} | undefined; Captain: CaptainParams; Member: MemberParams; Usage: UsageParams | undefined; Doc: DocParams; Settings: AppSettingsParams | undefined; Create: CreateParams | undefined; Config: ConfigParams };
export type Entry = { [K in keyof Routes]: { name: K; params?: Routes[K]; key?: string } }[keyof Routes];

/** Where the app starts. */
export type Route = { k: "list" } | { k: "usage"; start?: UsageParams } | { k: "settings"; start?: AppSettingsParams } | { k: "create"; start?: CreateParams } | { k: "captain"; target: CaptainRef; tab?: "chat" | "team"; member?: string; picking?: boolean; image?: boolean; dictate?: DictationPreview; doc?: DocStart; config?: ConfigStart; warning?: string };

export function entriesFor(r: Route): Entry[] {
  if (r.k === "list") return [{ name: "List" }];
  if (r.k === "settings") return [{ name: "List" }, { name: "Settings", params: r.start ?? {} }];
  if (r.k === "create") return [{ name: "List" }, { name: "Create", params: r.start ?? {} }];
  if (r.k === "usage") return [{ name: "List" }, { name: "Usage", params: r.start ?? {} }];
  const out: Entry[] = [{ name: "List" }, { name: "Captain", params: { target: r.target, tab: r.tab, picking: r.picking, image: r.image, dictate: r.dictate, warning: r.warning } }];
  if (r.member) out.push({ name: "Member", params: { target: r.target, memberId: r.member } });
  if (r.doc) out.push({ name: "Doc", params: { ...r.doc, target: r.target, under: r.member } });
  if (r.config) {
    const { page, routine, show } = r.config;
    out.push({ name: "Config", params: { target: r.target, ...(page ? {} : { show }) } });
    if (page) out.push({ name: "Config", params: { target: r.target, page, ...(routine ? {} : { show }) } });
    if (page && routine) out.push({ name: "Config", params: { target: r.target, page, routine, show } });
  }
  return out;
}

/** Points the client's single open chat at the screen on top. Safe to call repeatedly. */
export function follow(client: CaptainClient, top: Entry | undefined) {
  if (!top || top.name === "List" || top.name === "Usage" || top.name === "Settings" || top.name === "Create" || !top.params) return client.close();
  const { target } = top.params;
  const id = target.captain.id;
  // Follow the captain if dedupe moves it to another host.
  const hostId = client.getState().captains.find((r) => r.captain.id === id)?.hostId ?? target.hostId;
  // Settings opened from the list need no chat; others keep the one beneath them open.
  if (top.name === "Config" && top.params?.peek) return client.close();
  client.open(hostId, id);
  const member = client.getState().member;
  const wanted = top.name === "Member" ? top.params?.memberId : top.name === "Doc" ? top.params?.under : undefined;
  if (wanted) {
    if (member?.memberId !== wanted) client.openMember(wanted);
  } else if (member) client.closeMember();
}

/** The captain whose chat is on screen. */
export const viewingIn = (top: Entry | undefined) => (top?.name === "Captain" ? (top.params?.target.captain.id ?? null) : null);

/** How many screens to pop to reach a captain already in the stack, or 0 when it isn't there. */
export function depthBack(stack: readonly Entry[], captainId: string) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i];
    if (e.name === "Captain" && e.params?.target.captain.id === captainId) return stack.length - 1 - i;
  }
  return 0;
}
