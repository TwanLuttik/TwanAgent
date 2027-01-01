import type { ContextHistoryPoint, ContextItem, ContextPanelModel, ContextRow } from "./context-panel.ts";
import { formatShare } from "./context-panel.ts";
import { contextUsageTone, formatTokenCount, type UsageTone } from "./context.ts";

/** Plain wording and derived numbers for the context screen. */

export type ContextPartInfo = {
  name: string;
  hint: string;
  color: string;
  icon: string;
  /** Finishes "Most of it is …". */
  phrase: string;
};

export const SETUP_ID = "setup";

const PARTS: Record<string, ContextPartInfo> = {
  shell: {
    name: "Commands",
    hint: "Terminal commands and their output",
    color: "#4fb286",
    icon: "terminal",
    phrase: "output from terminal commands",
  },
  files: {
    name: "Files",
    hint: "Files read, edited, or searched",
    color: "#5b8def",
    icon: "doc",
    phrase: "files the agent worked with",
  },
  messages: {
    name: "Messages",
    hint: "Your messages, replies, and other tools",
    color: "#9a8cf0",
    icon: "bubble.left",
    phrase: "messages in this chat",
  },
  thinking: {
    name: "Thinking",
    hint: "Earlier reasoning the model keeps",
    color: "#e0a63e",
    icon: "brain",
    phrase: "the model's earlier thinking",
  },
  images: {
    name: "Images",
    hint: "Pictures and screenshots in this chat",
    color: "#e07a9a",
    icon: "photo",
    phrase: "images",
  },
  code: {
    name: "Code blocks",
    hint: "Code quoted inside messages",
    color: "#45aec4",
    icon: "chevron.left.forwardslash.chevron.right",
    phrase: "code quoted in messages",
  },
  [SETUP_ID]: {
    name: "Agent setup",
    hint: "Tools and rules sent with every chat",
    color: "#8e939c",
    icon: "slider.horizontal.3",
    phrase: "the agent's built-in setup",
  },
  tools: {
    name: "Available tools",
    hint: "Descriptions of what the agent can do",
    color: "#8e939c",
    icon: "wrench",
    phrase: "descriptions of the agent's tools",
  },
  skills: {
    name: "Skills",
    hint: "The list of enabled skills",
    color: "#8e939c",
    icon: "book",
    phrase: "the list of skills",
  },
  system: {
    name: "Instructions",
    hint: "The rules the agent follows",
    color: "#8e939c",
    icon: "checklist",
    phrase: "the agent's instructions",
  },
  mcp: {
    name: "Connections",
    hint: "Notes about connected MCP servers",
    color: "#8e939c",
    icon: "cable.connector",
    phrase: "notes about connected servers",
  },
};

export function partInfo(row: Pick<ContextRow, "id" | "label">): ContextPartInfo {
  return (
    PARTS[row.id] ?? { name: row.label, hint: "", color: "#8e939c", icon: "circle", phrase: row.label.toLowerCase() }
  );
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

export function tokensLabel(tokens: number): string {
  return `${formatTokenCount(tokens)} ${tokens === 1 ? "token" : "tokens"}`;
}

/** Whole percents. A partial share never rounds to 0% or 100%. */
export function wholePercent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  if (part >= total) return "100%";
  const pct = (part / total) * 100;
  if (pct < 1) return "<1%";
  return `${Math.min(99, Math.round(pct))}%`;
}

/** The backend folds everything past its limit into one "12 more" item. */
function foldedCount(item: ContextItem): number {
  const match = /^(\d+) more$/.exec(item.label);
  return match ? Number(match[1]) : 0;
}

export function itemCount(items: ContextItem[]): number {
  return items.reduce((sum, item) => sum + (foldedCount(item) || 1), 0);
}

export function partHint(row: ContextRow): string {
  const count = itemCount(row.items);
  if (row.id === "images" && row.detail) {
    const [head, size] = row.detail.split(" · ");
    const images = Number(head);
    if (Number.isFinite(images) && images > 0) {
      return `${plural(images, "image")} in this chat${size ? ` (${size})` : ""}`;
    }
  }
  if (row.id === "tools" && count > 0) return `Descriptions of ${plural(count, "tool")} the agent can use`;
  if (row.id === "skills" && count > 0) return `The list of ${plural(count, "enabled skill")}`;
  if (row.id === "messages" && row.items.some((item) => item.label === "Earlier summary")) {
    return "Messages and a summary of earlier ones";
  }
  return partInfo(row).hint;
}

function bySize(rows: ContextRow[]): ContextRow[] {
  return rows.filter((row) => row.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}

export type ContextBreakdown = {
  /** Largest first. Setup is one row among them. */
  rows: ContextRow[];
  /** The parts inside the setup row, largest first. */
  setup: ContextRow[];
  /** True before the chat has any messages. */
  fresh: boolean;
};

export function contextBreakdown(panel: ContextPanelModel): ContextBreakdown {
  const session = bySize(panel.session);
  const setup = bySize(panel.setup);
  const rows = session.slice();
  if (panel.setupTotal > 0) {
    rows.push({
      id: SETUP_ID,
      label: PARTS[SETUP_ID].name,
      tokens: panel.setupTotal,
      share: formatShare(panel.setupTotal, panel.used),
      width: panel.used > 0 ? Math.min(100, (panel.setupTotal / panel.used) * 100) : 0,
      items: [],
    });
  }
  return { rows: bySize(rows), setup, fresh: session.length === 0 };
}

export function breakdownSummary(rows: ContextRow[]): string {
  const [top, next] = rows;
  if (!top) return "";
  if (rows.length === 1) return `All of it is ${partInfo(top).phrase}.`;
  if (top.width >= 50) return `Most of it is ${partInfo(top).phrase}.`;
  if (next && top.width + next.width >= 60) {
    return `Most of it is ${partInfo(top).phrase} and ${partInfo(next).phrase}.`;
  }
  return `The largest part is ${partInfo(top).phrase}.`;
}

export type ContextStatus = {
  tone: UsageTone;
  label: string;
  /** What happens as the chat keeps growing. */
  next: string;
  /** Suggest starting over. */
  offerNewChat: boolean;
};

export function contextStatus(panel: ContextPanelModel): ContextStatus {
  const tone = contextUsageTone(panel.percent);
  const at = formatTokenCount(panel.compactAt);
  if (tone === "high") {
    return {
      tone,
      label: "Almost full",
      next: "There is very little room left. The agent will try to summarize older messages, but a new chat is the safest way to keep going.",
      offerNewChat: true,
    };
  }
  if (tone === "warn") {
    return {
      tone,
      label: "Getting full",
      next: "The agent will try to summarize older messages to free up space. For a new task, a fresh chat works best.",
      offerNewChat: true,
    };
  }
  const calm = panel.percent < 50 ? "Plenty of room" : "Some room left";
  if (panel.compactAt <= 0) {
    return {
      tone,
      label: calm,
      next: "When this gets close to full, older messages are summarized automatically to free up space.",
      offerNewChat: false,
    };
  }
  if (panel.used >= panel.compactAt) {
    return {
      tone,
      label: calm,
      next: `This chat is past ${at} tokens, where older messages are usually summarized. That can happen on the next step.`,
      offerNewChat: false,
    };
  }
  const left = tokensLabel(panel.compactAt - panel.used);
  const soon = panel.used >= panel.compactAt * 0.85;
  const why = panel.compactForPrice ? "to keep costs down" : "to free up space";
  return {
    tone,
    label: soon ? "Summarizing soon" : calm,
    next: `About ${left} more until older messages are summarized ${why}.`,
    offerNewChat: false,
  };
}

export type ContextItemView = {
  title: string;
  /** Quieter text after the title, such as a folder. */
  detail: string;
  /** What happened, such as "Read". */
  kind: string;
  /** How often, such as "3 times". Empty for once. */
  times: string;
  mono: boolean;
  /** The full original label. */
  full: string;
  tokens: number;
  folded: boolean;
};

const FILE_ACTIONS: Record<string, { kind: string; bare: string; path?: boolean }> = {
  read_file: { kind: "Read", bare: "Read a file", path: true },
  write_file: { kind: "Wrote", bare: "Wrote a file", path: true },
  edit_file: { kind: "Edited", bare: "Edited a file", path: true },
  list_dir: { kind: "Listed", bare: "Project folder", path: true },
  grep: { kind: "Search", bare: "Searched in files" },
  glob: { kind: "Find files", bare: "Looked for files" },
  git_status: { kind: "Git", bare: "Git status" },
  git_diff: { kind: "Git diff", bare: "Git changes", path: true },
  git_log: { kind: "Git", bare: "Git history" },
  git_commit: { kind: "Git", bare: "Git commit" },
};

const MESSAGE_NAMES: Record<string, string> = {
  "Your messages": "Your messages",
  Replies: "Agent replies",
  "System notes": "System notes",
  "Tool results": "Other tool results",
  "Earlier summary": "Summary of earlier messages",
  "In your messages": "In your messages",
  "In replies": "In agent replies",
  Other: "Other",
};

const TOOL_NAMES: Record<string, string> = {
  web_search: "Web searches",
  browser_screenshot: "Browser screenshots",
  spawn_subagent: "Subagents",
  load_skill: "Loaded skills",
  todo_write: "To-do lists",
  enter_plan_mode: "Plan mode",
  exit_plan_mode: "Plans",
  list_chats: "Chat list",
  read_chat: "Other chats read",
  create_chat: "Chats started",
  send_prompt: "Prompts sent to other chats",
  request_credential: "Credential requests",
  run_interactive: "Interactive commands",
};

function splitPath(path: string): { name: string; dir: string } {
  const clean = path.replace(/[\\/]+$/, "");
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (cut < 0) return { name: clean || path, dir: "" };
  return { name: clean.slice(cut + 1), dir: clean.slice(0, cut) || "/" };
}

/** `mcp__linear__list_issues` reads as "list issues" from linear. */
function toolName(name: string): { title: string; detail: string } | null {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { title: mcp[2].replace(/_/g, " "), detail: mcp[1] };
  return TOOL_NAMES[name] ? { title: TOOL_NAMES[name], detail: "" } : null;
}

export function itemView(partId: string, item: ContextItem): ContextItemView {
  const base: ContextItemView = {
    title: item.label,
    detail: "",
    kind: "",
    times: item.count > 1 ? `${item.count.toLocaleString("en-US")} times` : "",
    mono: false,
    full: item.label,
    tokens: item.tokens,
    folded: false,
  };
  const folded = foldedCount(item);
  if (folded) return { ...base, title: `${folded} smaller items`, times: "", folded: true };

  const space = item.label.indexOf(" ");
  const head = space < 0 ? item.label : item.label.slice(0, space);
  const rest = space < 0 ? "" : item.label.slice(space + 1).trim();

  switch (partId) {
    case "shell":
      return item.label === "run_command" ? { ...base, title: "Command" } : { ...base, mono: true };
    case "files": {
      const action = FILE_ACTIONS[head];
      if (!action) return { ...base, kind: "Attached" };
      if (!rest) return { ...base, title: action.bare };
      if (action.path) {
        const { name, dir } = splitPath(rest);
        return { ...base, title: name, detail: dir, kind: action.kind };
      }
      const scoped = /^(.*) in (\S+)$/.exec(rest);
      return scoped
        ? { ...base, title: scoped[1], detail: `in ${scoped[2]}`, kind: action.kind, mono: true }
        : { ...base, title: rest, kind: action.kind, mono: true };
    }
    case "images": {
      const match = /^(.*) · ([\d.]+ (?:B|kB|MB|GB))$/.exec(item.label);
      const name = match ? match[1] : item.label;
      return { ...base, title: splitPath(name).name, detail: match ? match[2] : "" };
    }
    case "thinking": {
      const turn = /^Turn (\d+)$/.exec(item.label);
      return { ...base, title: turn ? `While answering message ${turn[1]}` : item.label, times: "" };
    }
    case "code":
      return { ...base, title: MESSAGE_NAMES[item.label] ?? item.label, times: item.count > 0 ? plural(item.count, "message") : "" };
    case "messages": {
      const named = MESSAGE_NAMES[item.label];
      if (named) {
        const times =
          item.label === "Earlier summary" || item.count <= 0
            ? ""
            : item.label === "Tool results"
              ? plural(item.count, "result")
              : plural(item.count, "message");
        return { ...base, title: named, times };
      }
      const tool = toolName(head);
      if (tool) return { ...base, title: tool.title, detail: rest || tool.detail };
      return base;
    }
    case "tools": {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(item.label);
      return mcp ? { ...base, title: mcp[2], detail: mcp[1], mono: true } : { ...base, mono: true };
    }
    default:
      return base;
  }
}

export type LargestItem = ContextItemView & { partId: string };

/** The biggest single files, commands, and images across the chat. */
export function largestItems(panel: ContextPanelModel, limit = 5): LargestItem[] {
  const out: LargestItem[] = [];
  for (const row of panel.session) {
    if (row.id !== "files" && row.id !== "shell" && row.id !== "images") continue;
    for (const item of row.items) {
      const view = itemView(row.id, item);
      if (!view.folded && view.tokens > 0) out.push({ ...view, partId: row.id });
    }
  }
  return out.sort((a, b) => b.tokens - a.tokens).slice(0, limit);
}

export type ContextStep = {
  index: number;
  total: number;
  /** Change since the step before. 0 on the first step. */
  change: number;
  cache: number;
  at?: string;
  /** A drop large enough to be a summary. */
  dropped: boolean;
};

export type ContextGrowth = {
  steps: ContextStep[];
  /** Average tokens added per step, leaving out drops. */
  average: number;
  biggest: ContextStep | null;
  drops: number;
  /** Share of all recorded input read from cache, 0–1. Null when nothing was recorded. */
  cacheOverall: number | null;
};

function isDrop(before: number, after: number): boolean {
  const lost = before - after;
  return lost > 2000 && lost >= before * 0.2;
}

export function contextGrowth(points: ContextHistoryPoint[], recorded: number): ContextGrowth {
  let drops = 0;
  let grown = 0;
  let counted = 0;
  let biggest: ContextStep | null = null;
  // The request that writes a summary is logged too, so a rebound right after a drop is not growth.
  let settling = 0;
  const steps = points.map((point, index): ContextStep => {
    const before = index > 0 ? points[index - 1].total : point.total;
    const change = point.total - before;
    const dropped = index > 0 && isDrop(before, point.total);
    const step: ContextStep = { index: point.index, total: point.total, change, cache: point.cache, at: point.at, dropped };
    if (dropped) {
      if (settling === 0) drops += 1;
      settling = 2;
    } else if (settling > 0) {
      settling -= 1;
    } else if (index > 0) {
      grown += Math.max(0, change);
      counted += 1;
      if (change > 0 && (!biggest || change > biggest.change)) biggest = step;
    }
    return step;
  });
  let input = 0;
  let cached = 0;
  for (const point of points.slice(0, recorded)) {
    input += point.total;
    cached += point.cache;
  }
  return {
    steps,
    average: counted > 0 ? Math.round(grown / counted) : 0,
    biggest,
    drops,
    cacheOverall: input > 0 ? cached / input : null,
  };
}

export function changeLabel(change: number): string {
  if (change > 0) return `+${formatTokenCount(change)}`;
  if (change < 0) return `−${formatTokenCount(-change)}`;
  return "No change";
}

/** A round number at or above `value`, for the top of a chart. */
export function niceCeiling(value: number): number {
  if (value <= 0) return 1000;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (step * power >= value) return Math.round(step * power);
  }
  return 10 * power;
}

/** Top of the size chart. Uses the whole window once the chat fills a fair part of it. */
export function sizeCeiling(peak: number, window: number, compactAt: number): number {
  if (window > 0 && peak >= window * 0.4) return Math.max(window, peak);
  if (compactAt > 0 && peak >= compactAt * 0.6) return Math.max(peak, niceCeiling(Math.min(window || Infinity, compactAt * 1.1)));
  return niceCeiling(peak * 1.1);
}

export type GrowthBar = {
  /** Positions in the step list, inclusive. */
  from: number;
  to: number;
  added: number;
};

/** Neighboring steps share a bar when there are more steps than room. */
export function growthBars(steps: ContextStep[], room: number): GrowthBar[] {
  const count = Math.max(1, Math.min(steps.length, Math.floor(room)));
  const bars: GrowthBar[] = [];
  for (let bar = 0; bar < count; bar++) {
    const from = Math.floor((bar * steps.length) / count);
    const to = Math.floor(((bar + 1) * steps.length) / count) - 1;
    let added = 0;
    for (let at = from; at <= to; at++) added += Math.max(0, steps[at].change);
    bars.push({ from, to, added });
  }
  return bars;
}

export function cacheSummary(cached: number): string {
  if (cached <= 0) {
    return "The model read everything again on the last step. That is normal at the start of a chat or after a break.";
  }
  return "Context the model remembered from the step before, so it didn't have to read it again. Reusing is faster and usually cheaper.";
}
