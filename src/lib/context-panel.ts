import { contextUsedPercent, formatTokenCount } from "./context.ts";

/** One file, command, or tool under a row. Calls to the same one add up. */
export type ContextItem = {
  label: string;
  tokens: number;
  count: number;
};

export type ContextPartEstimate = {
  id: string;
  label: string;
  tokens: number;
  /** Extra fact for the row, such as "1 · 2.6 MB". */
  detail?: string;
  items?: ContextItem[];
};

export type ContextInspect = {
  parts: ContextPartEstimate[];
  provider_prompt_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  context_window: number;
};

export type ContextUsageEvent = {
  prompt_tokens: number;
  completion_tokens?: number;
  total_tokens?: number;
  cache_read_tokens?: number;
};

export type ContextHistoryPoint = {
  index: number;
  total: number;
  added: number;
  cache: number;
};

export type ContextRow = {
  id: string;
  label: string;
  tokens: number;
  /** Share of the prompt, already formatted. */
  share: string;
  /** 0–100, for the bar. */
  width: number;
  detail?: string;
  /** Largest first, scaled the same way as the row. */
  items: ContextItem[];
};

export type ContextPanelModel = {
  used: number;
  window: number;
  percent: number;
  /** Null when the provider has not reported a prompt yet. */
  cacheHit: string | null;
  parts: ContextRow[];
  /** Set when estimates were adjusted onto the provider total. */
  scaleNote: string | null;
  session: ContextRow[];
  sessionTotal: number;
  setup: ContextRow[];
  setupTotal: number;
  history: ContextHistoryPoint[];
  peakAdded: number;
};

const SESSION_IDS = new Set(["thinking", "files", "images", "code", "shell", "messages"]);

const PART_ORDER = [
  "tools",
  "skills",
  "system",
  "mcp",
  "thinking",
  "files",
  "images",
  "code",
  "shell",
  "messages",
];

function byOrder<T extends { id: string }>(list: T[]): T[] {
  const rank = (id: string) => {
    const index = PART_ORDER.indexOf(id);
    return index === -1 ? PART_ORDER.length : index;
  };
  return list.slice().sort((a, b) => rank(a.id) - rank(b.id));
}

function count(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** Integer percents at 1% and up. Smaller shares keep one decimal, matching 0.4% and 74%. */
export function formatShare(tokens: number, total: number): string {
  if (total <= 0 || tokens <= 0) return "0%";
  const pct = (tokens / total) * 100;
  if (pct < 0.1) return "<0.1%";
  if (pct < 0.95) {
    const one = pct.toFixed(1);
    return one === "0.0" ? "0%" : `${one}%`;
  }
  return `${Math.round(pct)}%`;
}

export function formatCacheHit(cache: number, prompt: number): string | null {
  if (prompt <= 0) return null;
  const pct = (Math.max(0, cache) / prompt) * 100;
  return `${pct.toFixed(2)}%`;
}

/**
 * Spread `target` across the parts in proportion to their estimates.
 * The integers sum to `target`.
 */
export function scaleTokenCounts(estimates: number[], target: number): number[] {
  const weights = estimates.map((value) => Math.max(0, Math.floor(value)));
  const sum = weights.reduce((total, value) => total + value, 0);
  if (sum <= 0 || target <= 0) return weights;
  const exact = weights.map((value) => (value * target) / sum);
  const floors = exact.map((value) => Math.floor(value));
  let left = target - floors.reduce((total, value) => total + value, 0);
  const order = exact
    .map((value, index) => ({ index, frac: value - floors[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  const out = floors.slice();
  for (const row of order) {
    if (left <= 0) break;
    out[row.index] += 1;
    left -= 1;
  }
  return out;
}

export function scaleNote(estimate: number, provider: number): string | null {
  if (estimate <= 0 || provider <= 0 || estimate === provider) return null;
  const drift = Math.round(Math.abs(1 - provider / estimate) * 100);
  if (drift <= 0) return null;
  const direction = provider < estimate ? "down" : "up";
  return `Breakdown scaled ${direction} ${drift}% to match provider prompt total (cross-model tokenizer drift).`;
}

export function contextHistory(events: ContextUsageEvent[]): ContextHistoryPoint[] {
  const points: ContextHistoryPoint[] = [];
  let previous: ContextUsageEvent | undefined;
  for (const event of events) {
    const prompt = count(event.prompt_tokens);
    if (
      previous &&
      count(previous.prompt_tokens) === prompt &&
      count(previous.completion_tokens ?? 0) === count(event.completion_tokens ?? 0) &&
      count(previous.total_tokens ?? 0) === count(event.total_tokens ?? 0)
    ) {
      continue;
    }
    const added = previous ? Math.max(0, prompt - count(previous.prompt_tokens)) : prompt;
    const cache = Math.min(prompt, count(event.cache_read_tokens ?? 0));
    points.push({ index: points.length + 1, total: prompt, added, cache });
    previous = event;
  }
  return points;
}

function withCurrent(points: ContextHistoryPoint[], used: number, cache: number): ContextHistoryPoint[] {
  if (used <= 0) return points;
  const last = points[points.length - 1];
  if (last && last.total === used) return points;
  const added = last ? Math.max(0, used - last.total) : used;
  return [
    ...points,
    {
      index: points.length + 1,
      total: used,
      added,
      cache: Math.min(used, count(cache)),
    },
  ];
}

function rows(parts: (ContextPartEstimate & { items: ContextItem[] })[], total: number): ContextRow[] {
  return parts.map((part) => {
    const tokens = count(part.tokens);
    const width = total <= 0 ? 0 : Math.min(100, (tokens / total) * 100);
    return {
      id: part.id,
      label: part.label,
      tokens,
      share: formatShare(tokens, total),
      width,
      detail: part.detail,
      items: part.items,
    };
  });
}

export function assembleContextPanel(input: {
  inspect: ContextInspect;
  events: ContextUsageEvent[];
  window?: number;
  live?: { promptTokens?: number; cacheReadTokens?: number } | null;
}): ContextPanelModel {
  const estimates = (input.inspect.parts ?? []).map((part) => ({
    id: part.id,
    label: part.label,
    tokens: count(part.tokens),
    detail: part.detail?.trim() || undefined,
    items: (part.items ?? []).map((item) => ({ label: item.label, tokens: count(item.tokens), count: count(item.count) })),
  }));
  const estimated = estimates.reduce((total, part) => total + part.tokens, 0);
  const livePrompt = count(input.live?.promptTokens ?? 0);
  const provider = livePrompt || count(input.inspect.provider_prompt_tokens);
  const cache = livePrompt
    ? count(input.live?.cacheReadTokens ?? 0)
    : count(input.inspect.cache_read_tokens);
  const scaled = provider > 0 && estimated > 0;
  const tokens = scaled ? scaleTokenCounts(estimates.map((part) => part.tokens), provider) : estimates.map((part) => part.tokens);
  const parts = estimates.map((part, index) => {
    const total = tokens[index] ?? 0;
    const shares = scaleTokenCounts(part.items.map((item) => item.tokens), total);
    return { ...part, tokens: total, items: part.items.map((item, at) => ({ ...item, tokens: shares[at] ?? 0 })) };
  });
  const used = parts.reduce((total, part) => total + part.tokens, 0);
  const window = count(input.window ?? 0) || count(input.inspect.context_window) || 500_000;
  const listed = byOrder(rows(parts, used));
  const session = listed.filter((part) => SESSION_IDS.has(part.id));
  const setup = listed.filter((part) => !SESSION_IDS.has(part.id));
  const history = withCurrent(contextHistory(input.events), used, cache);
  return {
    used,
    window,
    percent: contextUsedPercent(used, window),
    cacheHit: formatCacheHit(cache, provider || used),
    parts: listed,
    scaleNote: scaled ? scaleNote(estimated, provider) : null,
    session,
    sessionTotal: session.reduce((total, part) => total + part.tokens, 0),
    setup,
    setupTotal: setup.reduce((total, part) => total + part.tokens, 0),
    history,
    peakAdded: history.reduce((peak, point) => Math.max(peak, point.added), 0),
  };
}

export function formatContextHeadline(model: ContextPanelModel): string {
  const base = `${model.percent}% · ${formatTokenCount(model.used)} / ${formatTokenCount(model.window)}`;
  return model.cacheHit ? `${base} · Cache hit ${model.cacheHit}` : base;
}
