import type { EndpointKind } from "../protocol/link.ts";
import type { Captain, Host, ImageRef, MemberDetail, ModelChange, ModelGroup, ModelSettings, Signed } from "../protocol/types.ts";
import type { NetworkKind } from "./dial.ts";
import type { DocRef } from "./docs.ts";
import type { Picture } from "./images.ts";
import type { ChatState } from "./chat-state.ts";
import type { DocData, UsageAccounts, UsageHistory } from "../protocol/types.ts";
import type { SettingsStore, SettingsSupport } from "./settings.ts";
import type { UsageCache, UsageSupport } from "./usage.ts";

export type Credentials = {
  identity: string;
  identity_name: string;
  /** Device Ed25519 seed, base64url. */
  seed: string;
  grant: Signed;
  device_id: string;
  device_name: string;
  hosts: Host[];
  /** Addresses the user added, by host id. They lapse when the host's key changes. */
  manual?: Record<string, { key: string; endpoints: string[] }>;
  prefer_tailscale?: boolean;
};

export interface CredentialStore {
  load(): Promise<Credentials | null>;
  save(c: Credentials): Promise<void>;
  clear(): Promise<void>;
}

export type HostPhase = "connecting" | "online" | "relayed" | "offline";
/** One way to reach a host. `address` is for display, `url` identifies it. */
export type HostAddress = { url: string; address: string; network: EndpointKind; manual: boolean };

export type HostView = {
  host: Host;
  phase: HostPhase;
  /** Name of the relaying desktop. */
  via?: string;
  error?: string;
  /** How the direct connection runs, while online. */
  route?: HostAddress;
  /** Every known address, the user's own first. */
  addresses: HostAddress[];
  /** Whether this host can create captains and change their settings. */
  settings?: SettingsSupport;
};

export type CaptainRef = { hostId: string; captain: Captain };

export type PendingSend = { client_id: string; text: string; at: number; state: "sending" | "queued" | "sent" | "failed"; error?: string };

export type ChatView = {
  hostId: string;
  captainId: string;
  chat: ChatState | null;
  phase: "loading" | "live" | "stale" | "error";
  error: string;
  paging: boolean;
  pending: PendingSend[];
};

export type MemberView = { memberId: string; detail: MemberDetail | null; error: string };

export type ClientState = {
  identity: { name: string; fingerprint: string; device: string };
  hosts: HostView[];
  preferTailscale: boolean;
  captains: CaptainRef[];
  /** True once any host has answered. */
  loaded: boolean;
  chat: ChatView | null;
  member: MemberView | null;
  /** Whether the desktop serves usage. Remembered while it is offline. */
  usageSupport: UsageSupport;
};

/** Something the user did to a captain from this phone. */
export type ClientAction = { kind: "send" | "answer" | "approve" | "routine" | "stop"; hostId: string; captainId: string; text?: string };

/** Following every captain from outside the UI. */
export interface ClientFeed {
  /** Each full list a host sends. `fresh` marks the first over a connection. */
  onList(fn: (l: { hostId: string; captains: Captain[]; fresh: boolean }) => void): () => void;
  onAction(fn: (a: ClientAction) => void): () => void;
  /** Away from the screen: slower reconnects and pings, and the open chat isn't marked read. */
  setBackground(on: boolean): void;
  /** Connects or checks every host and resolves once each answered or failed, or time ran out. True when any answered. */
  sync(limitMs: number): Promise<boolean>;
  /** Closes connections but keeps what is known. `start` opens them again. */
  suspend(): void;
}

/** The one interface the UI talks to. */
export interface CaptainClient {
  readonly feed?: ClientFeed;
  getState(): ClientState;
  subscribe(fn: () => void): () => void;
  start(): void;
  stop(): void;
  /** App came to the foreground. */
  resume(): void;
  /** The phone's network changed. Checks live connections and redials the rest. */
  networkChanged(kind?: NetworkKind): void;
  /** Adds an address for a host and tries it. Rejects with AddressError when it isn't acceptable. */
  addAddress(hostId: string, input: string): Promise<HostAddress>;
  removeAddress(hostId: string, url: string): void;
  setPreferTailscale(on: boolean): void;
  refresh(): Promise<void>;
  open(hostId: string, captainId: string): void;
  close(): void;
  loadOlder(): Promise<void>;
  send(text: string): Promise<void>;
  retrySend(clientId: string): Promise<void>;
  dropSend(clientId: string): void;
  stopWork(memberId?: string): Promise<void>;
  approve(approvalId: string, allow: boolean): Promise<void>;
  choose(choiceId: string, answers: string[]): Promise<void>;
  /** Models the open captain can run on. `heldModels` is the last list from its host. */
  models(): Promise<ModelGroup[]>;
  heldModels(): ModelGroup[] | undefined;
  setModel(change: ModelChange): Promise<ModelSettings>;
  /** A picture of the open captain. `held` answers at once when it was fetched before. */
  image(ref: ImageRef, full?: boolean): Promise<Picture>;
  heldImage(ref: ImageRef, full?: boolean): Picture | undefined;
  /** A markdown file of the open captain, asked for anew each time. `heldDoc` is the copy read before. */
  doc(ref: DocRef): Promise<DocData>;
  heldDoc(ref: DocRef): DocData | undefined;
  /** Plan limits of the desktop's logins. Always asks the desktop; the UI reads `usage`. */
  usageAccounts(refresh?: boolean): Promise<UsageAccounts>;
  /** Spend and tokens for every range. `utcOffset` is minutes east of UTC. */
  usageHistory(refresh?: boolean, utcOffset?: number): Promise<UsageHistory>;
  /** The same, kept on the phone and refreshed only when stale. */
  readonly usage: UsageCache;
  /** Creating captains and their settings. Held in memory only. */
  readonly settings: SettingsStore;
  openMember(memberId: string): void;
  closeMember(): void;
  /** Resolves false when no host could be told. */
  leave(): Promise<boolean>;
}
