// Wire types of mobile protocol v1.

export type Signed = { payload: string; sig: string };
export type HostKind = "desktop" | "server";
export type HostCert = { v: 1; host_id: string; name: string; kind: HostKind; key: string; issued_at: number };
export type DeviceGrant = { v: 1; device_id: string; name: string; key: string; scope: "captains"; issued_at: number };
export type PairingLink = { v: 1; identity: string; identity_name: string; endpoints: string[]; secret: string; expires_at: number };
export type DeniedCode = "revoked" | "unknown" | "expired" | "invalid" | "unsupported";

/** `key` is the host key pinned from the desktop's directory. */
export type Host = { id: string; name: string; kind: HostKind; endpoints: string[]; relay: boolean; key: string };

export type CaptainStatus = "idle" | "working" | "needs_you" | "error";
export type Captain = {
  id: string;
  name: string;
  project: string;
  avatar: string;
  color: string;
  /** Desktop palette name. */
  color_id?: string;
  seed: number;
  status: CaptainStatus;
  status_text: string;
  preview: string;
  updated_at: number;
  unread: boolean;
  approvals: number;
  members_active: number;
  parent_id?: string;
  child_phase?: string;
  /** Missing on older hosts. */
  news?: News;
};

export type NewsKind = "reply" | "finished" | "findings" | "error";
/** The newest thing waiting for the user. */
export type Waiting = { id: string; kind: "question" | "approval" | "desktop"; text: string };
/**
 * The latest thing worth a notification. `id` is empty when there is nothing yet.
 * `seen` was read somewhere already; `pending` means queued work will carry on.
 */
export type News = { id: string; kind: NewsKind; text: string; at: number; seen?: true; ask?: Waiting; muted?: true; pending?: true };

export type ToolStatus = "running" | "done" | "error";
export type Tool = { name: string; label: string; status: ToolStatus };
export type Card = { kind: string; title: string; data: unknown };
export type Role = "user" | "captain" | "member" | "system";
/** A picture in a transcript. `id` is opaque; `file` marks an attachment that can't be fetched, unless `doc_id` opens it. */
export type ImageRef = { id: string; name: string; width: number; height: number; member_id?: string; url?: string; file?: boolean; doc_id?: string };
export type ImageData = { mime: string; data: string; width: number; height: number };
/** A markdown file that can be read here. `ref` is the exact text that mentions it; `id` is opaque. */
export type Doc = { id: string; ref: string; name: string; path?: string; member_id?: string };
/** `bytes` is the whole file's size; `truncated` means `text` holds only its start. */
export type DocData = { id: string; name: string; path?: string; text: string; bytes: number; modified_at?: number; truncated?: true; docs?: Doc[] };
/** `feed` is how the desktop chat draws this item. Older hosts leave it out, and `docs` too. */
export type Message = { id: string; role: Role; author: string; text: string; at: number; tools?: Tool[]; card?: Card; suggestions?: string[]; images?: ImageRef[]; feed?: FeedItem; docs?: Doc[] };
/** `activity` is the desktop status line. Hosts that send it don't expect `text` to be drawn. */
export type Live = { running: boolean; status: string; text: string; tools: Tool[]; activity?: string };

export type MemberStatus = "queued" | "working" | "done" | "failed" | "stopped";
export type Member = { id: string; name: string; role: string; status: MemberStatus; goal: string; activity: string; started_at: number; ended_at?: number };

export type StepStatus = "todo" | "active" | "done" | "skipped";
export type StepState = "todo" | "done" | "skipped" | "working" | "checking" | "queued" | "waiting" | "failed" | "stopped" | "paused";
export type PlanStep = { text: string; status: StepStatus; member?: string; state?: StepState; member_id?: string };
export type Plan = { title: string; steps: PlanStep[] };
/** `desktop_only`: `detail` isn't the whole action, so it can only be denied here. */
export type Approval = { id: string; who: string; member_id?: string; title: string; detail: string; at: number; desktop_only?: boolean };
export type ChoiceOption = { label: string; detail?: string };
export type Choice = { id: string; question: string; options: ChoiceOption[]; multiple: boolean; recommended?: string };

export type Outcome = "done" | "failed" | "stopped";
export type Check = { kind: string; ok: boolean; label: string };
export type RunWork = { steps: number; files: number; additions: number; deletions: number; paths: string[]; checks: Check[] };
/** One stretch of a member's work. */
export type Run = {
  key: string;
  id: string;
  name: string;
  role: string;
  task: string;
  resumed: boolean;
  by_user: boolean;
  later: boolean;
  started: boolean;
  stands: boolean;
  started_at: number;
  ended_at: number;
  report: string;
  outcome?: Outcome;
  notes: { from: string; text: string }[];
  work: RunWork;
  images: ImageRef[];
  plan: Plan | null;
  cards: Card[];
};
export type Ask = { id: string; open: boolean; answered: boolean; picked: string[] };
export type MacroStep = { title: string; status: string; ms: number; error: string };

export type FeedItem = { untimed?: boolean } & (
  | { kind: "user"; quote?: { who: string; text: string } }
  | { kind: "captain"; ask?: Ask; failed?: boolean; retry?: string }
  | { kind: "handoff"; id: string }
  | { kind: "brief"; id: string }
  | { kind: "note"; detail: string }
  | { kind: "steps"; count: number; notes: { at: number; text: string }[]; trailing: boolean }
  | { kind: "event"; type: string; label: string; subject: string; detail: string; trigger: string }
  | { kind: "plan"; plan: Plan; current: boolean; moving: boolean }
  | { kind: "card" }
  | { kind: "team"; runs: Run[] }
  | { kind: "child"; id: string; task: string; summary: string; phase: string }
  | { kind: "macro"; what: "run" | "proposal"; id: string; name: string; status: string; reason: string; description: string; error: string; started_at: number; ended_at: number; steps: MacroStep[]; approval_id: string }
);

/** The model a captain runs on. Empty `model` means none was chosen yet. */
export type ModelSettings = { model: string; effort: string; context_window: number | null; provider: string };
export type Effort = { id: string; label: string };
export type ModelOption = { id: string; name: string; efforts: Effort[]; default_effort: string; context_window: number | null; context_windows: number[] };
export type ModelGroup = { id: string; label: string; available: boolean; models: ModelOption[] };
export type ModelList = { groups: ModelGroup[]; current: ModelSettings };
/** What is left out carries over from the current choice when the model offers it. */
export type ModelChange = { model: string; effort?: string; context_window?: number };

/** Opaque to the client; echoed back as received. */
export type Cursor = string | number;

export type Snapshot = {
  captain: Captain;
  messages: Message[];
  from: number;
  reset: boolean;
  has_more: boolean;
  cursor: Cursor;
  live: Live;
  members: Member[];
  plan: Plan | null;
  approvals: Approval[];
  choice: Choice | null;
  /** Missing on older hosts, which can't change the model. */
  model?: ModelSettings;
};

export type CaptainUpdate = {
  captain_id: string;
  captain?: Captain;
  messages?: Message[];
  from?: number;
  reset?: boolean;
  has_more?: boolean;
  cursor?: Cursor;
  members?: Member[];
  plan?: Plan | null;
  approvals?: Approval[];
  choice?: Choice | null;
  model?: ModelSettings | null;
};

export type MemberDetail = { member: Member; messages: Message[]; live: Live };

export type UsageProvider = "xai" | "anthropic" | "minimax" | "openai" | "deepseek" | "other";
/** `used_percent` is 0–100 of the allowance spent. */
export type UsageWindow = { id: string; label: string; used_percent: number; resets_at?: number; window_ms?: number };
export type CreditStatus = "available" | "exhausted" | "api";
/** One login on the desktop. `connected: false` needs signing in again there. */
export type UsageAccount = {
  id: string;
  provider: UsageProvider;
  name: string;
  detail?: string;
  connected: boolean;
  windows: UsageWindow[];
  balance_cents?: number;
  balance_currency?: string;
  credit_status?: CreditStatus;
  fetched_at?: number;
};
export type UsageAccounts = { fetched_at: number; accounts: UsageAccount[] };

export type UsageRange = "24h" | "7d" | "30d" | "90d";
/** `usd` is the estimated API list price. */
export type UsageAmount = { tokens: number; usd: number };
export type UsageBucket = UsageAmount & { at: number; by_provider: Partial<Record<UsageProvider, UsageAmount>> };
export type UsageGroup = UsageAmount & { id: string; name: string; provider: UsageProvider; server_tokens: number; priced: boolean };
export type UsageProviderGroup = UsageGroup & { models: UsageGroup[] };
export type UsageMix = { input: number; cached: number; output: number; saved_usd: number };
export type UsageReport = UsageAmount & {
  range: UsageRange;
  /** Oldest first: hours for 24h, otherwise days ending today. */
  buckets: UsageBucket[];
  providers: UsageProviderGroup[];
  projects: UsageGroup[];
  mix: UsageMix;
  unpriced_tokens: number;
  chats: number;
  avg_turn_ms?: number;
};
export type UsageHistory = { generated_at: number; reports: UsageReport[] };

/** A project a captain can be created in. `id` is opaque. */
export type Project = { id: string; name: string };
/** "" follows the chat's permissions. */
export type RuleValue = "" | "allow" | "ask" | "deny";
export type RuleKey = "shell" | "edits" | "commit" | "mcp" | "routines" | "handoff";
export type Rules = Record<RuleKey, RuleValue> & { allow_commands: string[]; ask_commands: string[] };
export type RoleKey = "scout" | "builder" | "tester" | "reviewer" | "small" | "wake";
/** "" inherits. */
export type RoleModel = { model: string; effort: string };
export type RoleModels = Partial<Record<RoleKey, RoleModel>>;
/** `locked` text was scrubbed or cut by the host and can only be edited on the desktop. */
export type Memory = { id: string; text: string; updated_at: number; locked?: true };
export type RoutineLock = "title" | "prompt";
export type Routine = { id: string; title: string; prompt: string; trigger: string; utc_offset_minutes: number; enabled: boolean; quiet: boolean; next_run?: number; last_run?: number; last_status?: string; locked?: RoutineLock[] };
export type NewRoutine = { title?: string; prompt: string; trigger: string; quiet: boolean };
export type RoutineSave = { routine_id?: string; title?: string; prompt?: string; trigger?: string; enabled?: boolean; quiet?: boolean };
export type MacroStepType = "shell" | "script" | "edit" | "commit" | "ai";
export type Macro = { id: string; name: string; description: string; ask_first: boolean; steps: { title: string; type: MacroStepType }[]; last_run?: { status: string; at: number } };
export type ConfigLock = "name" | "job" | "rules.allow_commands" | "rules.ask_commands";
/** `null` means all, auto, or the default. */
export type CaptainConfig = {
  captain: Captain;
  job: string;
  skills: string[] | null;
  connectors: string[] | null;
  rules: Rules;
  max_followups: number | null;
  muted: boolean;
  max_members: number | null;
  role_models: RoleModels;
  memories: Memory[];
  routines: Routine[];
  macros: Macro[];
  locked?: ConfigLock[];
};
/** Only changed fields. `rules` and `role_models` merge per key; a null role clears it. */
export type SettingsPatch = {
  name?: string;
  color_id?: string;
  seed?: number;
  job?: string;
  skills?: string[] | null;
  connectors?: string[] | null;
  rules?: Partial<Rules>;
  max_followups?: number | null;
  muted?: boolean;
  max_members?: number | null;
  role_models?: Partial<Record<RoleKey, RoleModel | null>>;
};
export type CaptainSetup = { projects: Project[]; groups: ModelGroup[]; default_model: string };
export type CaptainTools = { skills: string[]; connectors: string[] };
export type NewCaptain = { client_id: string; name: string; project_id: string; color_id?: string; seed?: number; job?: string; model?: string; routine?: NewRoutine };
export type CreatedCaptain = { captain: Captain; warning?: string };

type C = { captain_id: string };
type Zone = { utc_offset_minutes?: number };
export type Methods = {
  ping: [{}, { at: number }];
  "hosts.list": [{}, { hosts: Host[] }];
  "captains.list": [{}, { captains: Captain[] }];
  "captain.open": [C & { cursor?: Cursor; limit?: number }, Snapshot];
  "captain.history": [C & { before: string; limit?: number }, { messages: Message[]; has_more: boolean }];
  "captain.close": [C, {}];
  "captain.send": [C & { text: string; client_id: string }, { queued: boolean }];
  "captain.stop": [C & { member_id?: string }, {}];
  "captain.approve": [C & { approval_id: string; allow: boolean }, {}];
  "captain.choose": [C & { choice_id: string; answers: string[] }, {}];
  "captain.seen": [C, {}];
  "member.open": [C & { member_id: string }, MemberDetail];
  "captain.image": [C & { image_id: string; member_id?: string; size?: "thumb" | "full" }, ImageData];
  "captain.doc": [C & { doc_id: string; member_id?: string }, DocData];
  "captain.models": [C, ModelList];
  "captain.set_model": [C & ModelChange, ModelSettings];
  "usage.accounts": [{ refresh?: boolean }, UsageAccounts];
  "usage.history": [{ refresh?: boolean; utc_offset_minutes?: number }, UsageHistory];
  "captain.setup": [{}, CaptainSetup];
  "captain.create": [NewCaptain & Zone, CreatedCaptain];
  "captain.settings": [C, CaptainConfig];
  "captain.tools": [C, CaptainTools];
  "captain.update_settings": [C & Zone & { patch: SettingsPatch }, CaptainConfig];
  "captain.memory_save": [C & { memory_id?: string; text: string }, { memories: Memory[] }];
  "captain.memory_delete": [C & { memory_id: string }, { memories: Memory[] }];
  "captain.routine_save": [C & Zone & RoutineSave, { routines: Routine[] }];
  "captain.routine_delete": [C & { routine_id: string }, { routines: Routine[] }];
  "captain.routine_run": [C & { routine_id: string }, { routines: Routine[] }];
  "device.leave": [{}, {}];
};
export type Method = keyof Methods;

export type Events = {
  "captains.changed": { captains: Captain[] };
  "hosts.changed": { hosts: Host[] };
  "captain.live": C & { live: Live };
  "captain.update": CaptainUpdate;
  "member.update": C & { member: Member };
};
export type Push = { event: string; data: unknown; host?: string };

export type ErrorCode = "forbidden" | "not_found" | "invalid" | "conflict" | "unavailable" | "rate_limited" | "internal";
