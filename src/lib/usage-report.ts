import { folderName, projectKey } from "./core.ts";
import { knownProviderFor, type ProviderId } from "./provider.ts";
import {
  formatModelName,
  modelRate,
  rangeStartMs,
  usageCostUsd,
  usageDeltasBetween,
  usageOnServer,
  type UsageEvent,
  type UsageRange,
} from "./usage.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export type UsageMetric = "usd" | "tokens";
export type UsageProvider = ProviderId | "other";
export type UsageAmount = { tokens: number; usd: number };

export const USAGE_PROVIDER_NAMES: Record<UsageProvider, string> = {
  xai: "Grok",
  anthropic: "Claude",
  minimax: "MiniMax",
  openai: "OpenAI",
  deepseek: "DeepSeek",
  other: "Other",
};

/** Same hues as the provider marks. Grok follows the theme so it stays visible. */
export const USAGE_PROVIDER_COLORS: Record<UsageProvider, string> = {
  xai: "var(--usage-xai)",
  anthropic: "#d97757",
  minimax: "#e21680",
  openai: "#10a37f",
  deepseek: "#4d6bfe",
  other: "#8d8d92",
};

const PROVIDER_LOGOS: Record<UsageProvider, string> = {
  xai: "logo.grok",
  anthropic: "logo.claude",
  minimax: "logo.minimax",
  openai: "logo.openai",
  deepseek: "logo.deepseek",
  other: "",
};

export function usageProviderLogo(id: UsageProvider): string {
  return PROVIDER_LOGOS[id];
}

export type UsageGroup = UsageAmount & {
  key: string;
  name: string;
  /** Project name on a chat. Empty elsewhere. */
  detail: string;
  provider: UsageProvider;
  /** Tokens copied from a paired server. */
  server: number;
  /** False when no row in the group has a list price. */
  priced: boolean;
};

export type UsageProviderGroup = UsageGroup & { models: UsageGroup[] };

export type UsageBucket = UsageAmount & {
  atMs: number;
  byProvider: Partial<Record<UsageProvider, UsageAmount>>;
  byModel: Map<string, UsageAmount>;
};

export type UsageReport = UsageAmount & {
  range: UsageRange;
  buckets: UsageBucket[];
  providers: UsageProviderGroup[];
  projects: UsageGroup[];
  chats: UsageGroup[];
  unpricedTokens: number;
  avgDurationMs: number | null;
};

export function usageProviderFor(model: string): UsageProvider {
  const id = model.trim();
  return (id && knownProviderFor(id)) || "other";
}

function dayStart(atMs: number, shift = 0): number {
  const d = new Date(atMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift).getTime();
}

function add(target: UsageAmount, tokens: number, usd: number) {
  target.tokens += tokens;
  target.usd += usd;
}

/** Largest first by the chosen metric, then by tokens. */
export function sortUsage<T extends UsageAmount & { name: string }>(rows: readonly T[], metric: UsageMetric): T[] {
  return [...rows].sort((a, b) => b[metric] - a[metric] || b.tokens - a.tokens || a.name.localeCompare(b.name));
}

/**
 * Everything the usage overview shows for one range, from a single pass.
 * The buckets, groups, and totals cover the same window, so the bars add up to the headline.
 * 24 hours is 24 one-hour bars ending now. Longer ranges are one bar per calendar day.
 */
export function buildUsageReport(
  events: UsageEvent[],
  opts: { range: UsageRange; nowMs?: number; workspacePath?: string | null },
): UsageReport {
  const { range } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const startMs = rangeStartMs(range, nowMs);
  const want = opts.workspacePath ? projectKey(opts.workspacePath) : "";
  const count = range === "24h" ? 24 : range;
  const buckets: UsageBucket[] = Array.from({ length: count }, (_, i) => ({
    atMs: range === "24h" ? startMs + i * HOUR : dayStart(startMs, i),
    tokens: 0,
    usd: 0,
    byProvider: {},
    byModel: new Map(),
  }));

  const report: UsageReport = {
    range,
    tokens: 0,
    usd: 0,
    buckets,
    providers: [],
    projects: [],
    chats: [],
    unpricedTokens: 0,
    avgDurationMs: null,
  };
  const providers = new Map<UsageProvider, UsageProviderGroup>();
  const models = new Map<string, UsageGroup>();
  const projects = new Map<string, UsageGroup>();
  const chats = new Map<string, UsageGroup>();
  const priced = new Map<string, boolean>();
  let durationSum = 0;
  let durationCount = 0;

  const rows = usageDeltasBetween(events, startMs, nowMs, want);
  // Rows arrive in order, so the calendar day is looked up once per day instead of once per row.
  let dayFrom = Infinity;
  let dayTo = -Infinity;
  for (const { ev, atMs, delta } of rows) {
    if (typeof ev.duration_ms === "number" && ev.duration_ms >= 0) {
      durationSum += ev.duration_ms;
      durationCount += 1;
    }
    const model = ev.model.trim();
    let hasRate = priced.get(model);
    if (hasRate === undefined) {
      hasRate = modelRate(model) != null;
      priced.set(model, hasRate);
    }
    const usd = hasRate ? (usageCostUsd(delta, model, ev.prompt_tokens) ?? 0) : 0;
    const tokens = delta.total;
    if (tokens <= 0 && usd <= 0) continue;
    const server = usageOnServer(ev) ? tokens : 0;

    const into = (map: Map<string, UsageGroup>, key: string, make: () => Pick<UsageGroup, "name" | "detail" | "provider">) => {
      let group = map.get(key);
      if (!group) {
        group = { key, ...make(), tokens: 0, usd: 0, server: 0, priced: false };
        map.set(key, group);
      }
      add(group, tokens, usd);
      group.server += server;
      group.priced ||= hasRate;
      return group;
    };

    add(report, tokens, usd);
    if (!hasRate) report.unpricedTokens += tokens;

    const known = models.get(model);
    const modelGroup = into(models, model, () => ({ name: formatModelName(model), detail: "", provider: usageProviderFor(model) }));
    const id = modelGroup.provider;
    let provider = providers.get(id);
    if (!provider) {
      provider = { key: id, name: USAGE_PROVIDER_NAMES[id], detail: "", provider: id, tokens: 0, usd: 0, server: 0, priced: false, models: [] };
      providers.set(id, provider);
    }
    if (!known) provider.models.push(modelGroup);
    add(provider, tokens, usd);
    provider.server += server;
    provider.priced ||= hasRate;

    const project = into(projects, projectKey(ev.workspace_path) || ev.workspace_path, () => ({
      name: ev.workspace_name || folderName(ev.workspace_path) || "No project",
      detail: "",
      provider: "other",
    }));
    const chat = into(chats, `${project.key}\0${ev.conversation_id || `event:${ev.id}`}`, () => ({
      name: "",
      detail: project.name,
      provider: id,
    }));
    if (ev.conversation_title.trim()) chat.name = ev.conversation_title.trim();
    chat.provider = id;

    if (range !== "24h" && !(atMs >= dayFrom && atMs < dayTo)) {
      dayFrom = dayStart(atMs);
      dayTo = dayStart(atMs, 1);
    }
    const index = range === "24h" ? Math.floor((atMs - startMs) / HOUR) : Math.round((dayFrom - startMs) / DAY);
    const bucket = buckets[Math.max(0, Math.min(count - 1, index))]!;
    add(bucket, tokens, usd);
    add((bucket.byProvider[id] ??= { tokens: 0, usd: 0 }), tokens, usd);
    let part = bucket.byModel.get(model);
    if (!part) {
      part = { tokens: 0, usd: 0 };
      bucket.byModel.set(model, part);
    }
    add(part, tokens, usd);
  }

  report.avgDurationMs = durationCount > 0 ? durationSum / durationCount : null;
  report.providers = sortUsage([...providers.values()], "tokens");
  report.projects = sortUsage([...projects.values()], "tokens");
  report.chats = sortUsage([...chats.values()], "tokens").map((chat) => (chat.name ? chat : { ...chat, name: "Untitled chat" }));
  return report;
}
