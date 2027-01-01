import {
  autoBody,
  channelRows,
  isAutoAuthor,
  isQuietReply,
  isWorkingNote,
  parseAssignArgs,
  pendingAsk,
  quietTurn,
  RETRY_HEAD,
  type ChannelItem,
} from "./captain.ts";
import {
  callResults,
  cardShown,
  parseFindingsRequest,
  pickedChoices,
  planShown,
  readAsk,
  readCard,
  readPlan,
  readReplies,
  repliesShown,
  type Ask,
  type FindingsRequest,
  type Plan,
  type ResultCard,
} from "./captain-cards.ts";
import { aftermaths, type Aftermath } from "./captain-findings.ts";
import { CHILD_TOOL, FINISH_TOOL, splitChildReports, startedChild } from "./captain-children.ts";
import { isLive, macroCall, PROPOSE_MACRO, RUN_MACRO, type MacroRun } from "./captain-macros.ts";
import { callFailed, LIMIT_NOTE, outcomeOf, startedMemberId, type MemberReport } from "./captain-member.ts";
import { TURN_FAILURE_PREFIX, type ChatImage, type ChatMessage, type ChatToolCall } from "./chat-types.ts";
import { parseToolArgs } from "./tool-text.ts";

/** One stretch of a member's work, from being given a task to its report. */
export type MemberRun = {
  key: string;
  /** Empty until the member is known. */
  id: string;
  name: string;
  role: string;
  task: string;
  /** A later stretch of an earlier member. */
  resumed: boolean;
  /** Stretches of this member after this one. */
  later: number;
  started: boolean;
  startedAt: string;
  endedAt: string;
  report: MemberReport | null;
  /** The command this member last asked approval for. */
  asking: string;
  decisions: { allowed: boolean; what: string }[];
  /** Messages the captain sent while it worked. */
  notes: string[];
  /** The captain has not spoken since this report. */
  fresh: boolean;
  /** The report went straight to the user, without a captain turn. */
  stands?: boolean;
  /** What followed the report. */
  after?: Aftermath;
  /** Short title the captain gave the request this serves. */
  goal?: string;
};

export type FeedEvent =
  | { type: "memory"; id: string; note: string; updated: boolean }
  | { type: "forgot" }
  | { type: "job"; job: string }
  | { type: "routine"; id: string; title: string; trigger: string; once: boolean }
  | { type: "unscheduled"; title: string }
  | { type: "handoff"; name: string; message: string };

export type FeedSteps = { messages: ChatMessage[]; count: number; summary: string; shots: ChatImage[] };

export type FeedAsk = Ask & {
  /** Still waiting for an answer. */
  open: boolean;
  answer: string;
  picked: string[];
};

type Base = {
  key: string;
  /** Transcript row this item starts at. */
  row: number;
  /** Newest transcript row folded into this item. */
  last: number;
  at?: string;
  text: string;
};

export type FeedItem = Base &
  (
    | { kind: "user"; quote: Quote | null; images: ChatImage[]; /** Set when `text` was sent from a findings card. */ request?: FindingsRequest }
    | { kind: "captain"; ask: FeedAsk | null; failed: boolean }
    | { kind: "handoff"; id: string; name: string }
    | { kind: "note"; name: string; detail: string }
    | { kind: "steps"; steps: FeedSteps }
    | { kind: "event"; event: FeedEvent }
    | { kind: "plan"; plan: Plan; /** Row of its latest update. */ updated: number }
    | { kind: "card"; card: ResultCard; after?: Aftermath }
    | { kind: "team"; runs: MemberRun[] }
    /** A child captain this one started. `id` is empty while the call runs. */
    | { kind: "child"; id: string; name: string; task: string; summary: string; goal?: string }
    /** A macro run or proposal. Its state lives in the macro store. */
    | { kind: "macro"; what: "run" | "proposal"; id: string; name: string }
    /** The job this child captain was started with. `id` is its parent. */
    | { kind: "brief"; id: string; name: string }
  );

export type Feed = {
  items: FeedItem[];
  /** Work since the last visible item. */
  trailing: FeedSteps | null;
  /** One-click follow-ups for the newest reply. */
  replies: string[];
  /** A question waits for the user. */
  asking: boolean;
};

/** Mirrors `HEAD` in `captain_runtime/autopilot.rs`. */
const RECORDED = "[Recorded by the app.";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const author = (message: ChatMessage) => text(message.author_kind);

// ---------- Quotes ----------

export type Quote = { who: string; text: string };
const QUOTE_CHARS = 200;

/** `> **Ada:** earlier words` above the reply. The model reads it as written. */
export function withQuote(quote: Quote, body: string): string {
  const flat = quote.text.replace(/\s+/g, " ").trim();
  const short = flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS).trimEnd()}…` : flat;
  const who = quote.who.replace(/[*\n]/g, "").trim() || "Earlier";
  return `> **${who}:** ${short}\n\n${body.trim()}`.trim();
}

export function splitQuote(message: string): { quote: Quote | null; body: string } {
  const match = /^> \*\*([^*\n]+?):\*\* ([^\n]+)(?:\n\n([\s\S]*))?$/.exec(message.trim());
  return match ? { quote: { who: match[1], text: match[2] }, body: (match[3] ?? "").trim() } : { quote: null, body: message };
}

// ---------- Pieces ----------

const STEP_WORDS: [string[], string, string][] = [
  [["edit_file"], "made 1 edit", "made # edits"],
  [["read_file", "list_dir"], "looked at 1 file", "looked at # files"],
  [["grep", "glob"], "ran 1 search", "ran # searches"],
  [["web_search"], "searched the web", "searched the web # times"],
  [["run_command", "run_interactive"], "ran 1 command", "ran # commands"],
  [["request_credential"], "asked for a credential", "asked for # credentials"],
  [["git_status", "git_diff", "git_log"], "checked git", "checked git"],
  [["list_chats", "read_chat"], "checked other chats", "checked other chats"],
  [["browser_screenshot"], "opened a page", "opened # pages"],
  [["load_skill"], "used a skill", "used # skills"],
];

/** `Looked at 3 files, ran 1 command`. */
export function stepsSummary(names: readonly string[]): string {
  const parts: { n: number; say: string }[] = [];
  let other = 0;
  for (const [tools, one, many] of STEP_WORDS) {
    const n = names.filter((name) => tools.includes(name)).length;
    if (n) parts.push({ n, say: n === 1 ? one : many.replace("#", String(n)) });
  }
  const mcp = names.filter((name) => name.startsWith("mcp__")).length;
  if (mcp) parts.push({ n: mcp, say: mcp === 1 ? "used 1 connector tool" : `used ${mcp} connector tools` });
  other = names.length - parts.reduce((n, part) => n + part.n, 0);
  // Edits change the project, so they always show.
  const weight = (part: { n: number; say: string }) => part.n + (/^made /.test(part.say) ? names.length : 0);
  parts.sort((a, b) => weight(b) - weight(a));
  const shown = parts.slice(0, 2);
  other += parts.slice(2).reduce((n, part) => n + part.n, 0);
  const said = shown.map((part) => part.say);
  if (other) said.push(said.length ? `${other} more` : other === 1 ? "took 1 step" : `took ${other} steps`);
  const line = said.join(", ");
  return line ? line[0].toUpperCase() + line.slice(1) : "Thought it through";
}

function eventOf(call: ChatToolCall, result: string): FeedEvent | null {
  const args = parseToolArgs(call.arguments);
  switch (call.name) {
    case "remember": {
      const id = /^Saved memory (\S+?)\.?$/.exec(result)?.[1];
      return id ? { type: "memory", id, note: text(args.note), updated: Boolean(text(args.id)) } : null;
    }
    case "forget":
      return result === "Forgotten." ? { type: "forgot" } : null;
    case "set_job":
      return result === "Job saved." ? { type: "job", job: text(args.job) } : null;
    case "create_routine":
    case "follow_up": {
      const match = /^(Routine|Follow-up) (\S+) "([\s\S]*)" is (?:on|set): (.+?)\.?$/.exec(result);
      return match ? { type: "routine", id: match[2], title: match[3], trigger: match[4], once: match[1] === "Follow-up" } : null;
    }
    case "remove_routine": {
      const title = /^Removed "([\s\S]*)"\.$/.exec(result)?.[1];
      return title === undefined ? null : { type: "unscheduled", title };
    }
    case "handoff": {
      const name = /^Handed to ([\s\S]+?)\. You will hear back/.exec(result)?.[1];
      return name ? { type: "handoff", name, message: text(args.message) } : null;
    }
    default:
      return null;
  }
}

function hash(value: string): string {
  let h = 5381;
  for (let i = 0; i < value.length; i++) h = ((h << 5) + h + value.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const goalOf = (value: unknown) => {
  const goal = text(value).replace(/\s+/g, " ").slice(0, 80).trim();
  return goal ? { goal } : {};
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// ---------- Building ----------

/** The captain chat as drawn: messages, member work, cards, and the steps between them. */
export function buildFeed(messages: readonly ChatMessage[]): Feed {
  const results = callResults(messages);
  const resultOf = (call: ChatToolCall) => {
    const row = results.get(call);
    return row ? text(row.content) : undefined;
  };
  const shown = new Map<number, ChannelItem>(channelRows(messages).map(({ item, row }) => [row, item]));
  const pending = pendingAsk(messages);

  // Members named by id, so a post that raced ahead of its call's result still finds it.
  const claimed = new Set<string>();
  const names = new Map<string, { name: string; role: string }>();
  for (const message of messages) {
    if (message.role === "assistant" && author(message) === "teammate" && text(message.author_id)) {
      const id = text(message.author_id);
      if (!names.has(id)) names.set(id, { name: text(message.author_name) || "Teammate", role: "" });
    }
    for (const call of message.tool_calls ?? []) {
      if (call.name !== "assign" && call.name !== "message_member") continue;
      const id = startedMemberId(resultOf(call) ?? "");
      if (id) claimed.add(id);
      if (id && call.name === "assign") {
        const args = parseAssignArgs(call.arguments);
        if (!("error" in args)) names.set(id, { name: args.name, role: args.role });
      }
    }
  }

  const items: FeedItem[] = [];
  const used = new Map<string, number>();
  const keyFor = (seed: string) => {
    const n = used.get(seed) ?? 0;
    used.set(seed, n + 1);
    return n ? `${seed}~${n}` : seed;
  };

  // Steps wait for the next visible item.
  let work: ChatMessage[] = [];
  let workNames: string[] = [];
  let workShots: ChatImage[] = [];
  let workRow = -1;
  let workNotes = 0;
  const takeWork = (): FeedSteps | null => {
    if (!workNames.length && !workNotes) {
      work = [];
      return null;
    }
    const steps = { messages: work, count: workNames.length, summary: stepsSummary(workNames), shots: workShots };
    work = [];
    workNames = [];
    workShots = [];
    workNotes = 0;
    return steps;
  };
  const flush = () => {
    const row = workRow;
    const steps = takeWork();
    workRow = -1;
    if (steps) items.push({ kind: "steps", key: keyFor(`s:${steps.messages[0]?.tool_calls?.[0]?.id ?? hash(text(steps.messages[0]?.content))}`), row, last: row, text: steps.summary, steps });
  };
  const add = (item: FeedItem) => {
    flush();
    items.push(item);
  };
  const base = (seed: string, row: number, body: string, at?: string): Base => ({ key: keyFor(seed), row, last: row, text: body, ...(at ? { at } : {}) });

  const runs: MemberRun[] = [];
  const waiting = new Set<MemberRun>();
  const holder = new Map<MemberRun, FeedItem>();
  const latest = new Map<string, MemberRun>();
  const ended = new Map<MemberRun, number>();
  let teamThisTurn: Extract<FeedItem, { kind: "team" }> | null = null;
  let lastUser = -1;
  messages.forEach((message, i) => {
    if (message.role === "user") lastUser = i;
  });

  const startRun = (seed: string, row: number, init: Partial<MemberRun> & { name: string }, at = ""): MemberRun => {
    const id = init.id ?? "";
    const run: MemberRun = {
      key: keyFor(`r:${seed}`),
      id,
      role: names.get(id)?.role ?? "",
      task: "",
      resumed: false,
      later: 0,
      started: false,
      startedAt: "",
      endedAt: "",
      report: null,
      asking: "",
      decisions: [],
      notes: [],
      fresh: false,
      ...init,
    };
    runs.push(run);
    if (id) latest.set(id, run);
    const tail = items[items.length - 1];
    if (teamThisTurn && tail === teamThisTurn) {
      teamThisTurn.runs.push(run);
      teamThisTurn.last = row;
      holder.set(run, teamThisTurn);
    } else {
      teamThisTurn = { ...base(`t:${seed}`, row, run.name, at), kind: "team", runs: [run] };
      add(teamThisTurn);
      holder.set(run, teamThisTurn);
    }
    return run;
  };
  const touch = (run: MemberRun, row: number) => {
    const item = holder.get(run);
    if (item) item.last = Math.max(item.last, row);
  };

  const children = new Map<string, Extract<FeedItem, { kind: "child" }>>();
  const addChild = (seed: string, row: number, child: { id: string; name: string; task?: string; summary?: string; goal?: string }, at: string) => {
    const known = child.id ? children.get(child.id) : undefined;
    if (known) {
      // `last` stays put, so a late report doesn't pull the unread marker back up here.
      known.task ||= child.task ?? "";
      known.summary = child.summary || known.summary;
      return;
    }
    const next: Extract<FeedItem, { kind: "child" }> = { ...base(`kid:${seed}`, row, child.name, at), kind: "child", id: child.id, name: child.name, task: child.task ?? "", summary: child.summary ?? "", ...goalOf(child.goal) };
    if (child.id) children.set(child.id, next);
    add(next);
  };
  const plans = new Map<string, Extract<FeedItem, { kind: "plan" }>>();
  const answered = new Set<number>();
  let ask: FeedAsk | null = null;
  let quiet = false;
  let turnStart = 0;
  let replies: string[] = [];
  let replied = false;
  let asking = false;

  const answerRow = (call: ChatToolCall, from: number): number => {
    const result = results.get(call);
    const said = result ? text(result.content) : null;
    for (let i = from + 1; i < messages.length; i++) {
      const next = messages[i];
      if (next === result) return -1;
      if (next.role !== "user" || isAutoAuthor(author(next))) continue;
      return said === null || text(next.content) === said ? i : -1;
    }
    return -1;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const body = text(message.content);
    const who = author(message);
    const item = shown.get(i);
    const at = text(message.finishedAt);

    if (message.role === "user") {
      flush();
      teamThisTurn = null;
      replies = [];
      replied = false;
      quiet = who === "routine" && quietTurn(messages, i);
      if (answered.has(i)) continue;
      if (who === "wake" && body.startsWith(RECORDED)) {
        const told = `\n${autoBody(body)}`;
        // The report may have landed before the reply that closed the turn.
        for (const run of runs) {
          if ((run.fresh || (ended.get(run) ?? -1) > turnStart) && told.includes(`\n${run.name} has finished.`)) run.stands = run.fresh = true;
        }
      }
      turnStart = i;
      if (who === "wake") {
        for (const report of splitChildReports(autoBody(body)).reports) addChild(report.id, i, { ...report, summary: report.summary || "Done." }, at);
      }
      if (item?.kind === "user") {
        const { quote, body: said } = splitQuote(item.text);
        // A quoted reply was written by hand.
        const request = quote ? null : parseFindingsRequest(said);
        add({ ...base(`u:${hash(item.text)}`, i, said, item.at), kind: "user", quote, images: message.images ?? [], ...(request ? { request } : {}) });
      } else if (item?.kind === "note") add({ ...base(`n:${hash(item.text)}`, i, item.text, item.at), kind: "note", name: item.name, detail: routinePrompt(message) });
      else if (item?.kind === "brief") add({ ...base(`b:${hash(item.text)}`, i, item.text, item.at), kind: "brief", id: item.id, name: item.name });
      else if (item?.kind === "handoff") add({ ...base(`h:${hash(item.text)}`, i, item.text, item.at), kind: "handoff", id: item.id, name: item.name });
      else if (!isAutoAuthor(who) && !body && message.images?.length) add({ ...base("u:img", i, "", at), kind: "user", quote: null, images: message.images });
      continue;
    }
    if (message.role !== "assistant") continue;

    if (item?.kind === "teammate") {
      const post = item.text;
      if (post.startsWith(LIMIT_NOTE)) {
        add({ ...base(`n:${item.id}`, i, post, item.at), kind: "note", name: "", detail: "" });
        continue;
      }
      let run = item.id ? latest.get(item.id) : undefined;
      if (!run && item.id && !claimed.has(item.id)) {
        run = runs.find((row) => !row.id && same(row.name, item.name));
        if (run) {
          run.id = item.id;
          latest.set(item.id, run);
        }
      }
      const starting = /^working\.?$/i.test(post);
      const decision = /^(needs approval|approved|denied):\s*([\s\S]*)$/i.exec(post);
      const open = run && !run.report;
      if (!run || !open || (starting && run.started)) {
        const again = Boolean(run);
        run = startRun(`${item.id || item.name}@${at || hash(post)}`, i, { id: item.id, name: item.name, role: run?.role || names.get(item.id)?.role || "", resumed: again }, at);
      }
      touch(run, i);
      const group = holder.get(run);
      if (group && !group.at && at) group.at = at;
      if (starting) {
        run.started = true;
        run.startedAt = at;
      } else if (decision) {
        const kind = decision[1].toLowerCase();
        run.asking = kind === "needs approval" ? decision[2].trim() : "";
        if (kind !== "needs approval") run.decisions.push({ allowed: kind === "approved", what: decision[2].trim() });
      } else {
        run.asking = "";
        run.endedAt = at;
        run.report = { text: post, outcome: outcomeOf({ content: post }) };
        run.fresh = true;
        ended.set(run, i);
      }
      continue;
    }
    if (who !== "captain" && who !== "") continue;

    const calls = message.tool_calls ?? [];
    if (!calls.length) {
      if (item?.kind === "captain") {
        let asked: FeedAsk | null = null;
        if (ask && ask.question === item.text) {
          asked = ask;
          ask = null;
        }
        for (const run of runs) if (run.report) run.fresh = false;
        replied = true;
        teamThisTurn = null;
        const failed = Boolean(message.error) || item.text.startsWith(TURN_FAILURE_PREFIX);
        add({ ...base(`c:${hash(item.text)}`, i, item.text, item.at), kind: "captain", ask: asked, failed });
      } else if (body && !quiet && !isQuietReply(body) && isWorkingNote(messages, i)) {
        if (workRow < 0) workRow = i;
        work.push({ role: "assistant", content: body });
        workNotes++;
      }
      continue;
    }

    ask = null;
    if (quiet) continue;
    const kept: ChatToolCall[] = [];
    const after: (() => void)[] = [];
    const row = i;
    for (const call of calls) {
      if (!call?.name) continue;
      const result = resultOf(call);
      const args = call.name === "assign" || call.name === "message_member" ? parseToolArgs(call.arguments) : {};
      const live = result === undefined && row > lastUser;
      switch (call.name) {
        case "assign": {
          const parsed = parseAssignArgs(call.arguments);
          if ("error" in parsed || (result === undefined ? !live : result === "busy" || callFailed(result))) break;
          const id = result === undefined ? "" : startedMemberId(result);
          after.push(() => {
            const run = startRun(call.id, row, { id, name: parsed.name, role: parsed.role, task: parsed.task, ...goalOf(args.goal) }, at);
            if (live) waiting.add(run);
          });
          continue;
        }
        case "message_member": {
          const note = text(args.message);
          const wanted = text(args.name);
          if (!note || (result === undefined ? !live : callFailed(result))) break;
          const known = (result && startedMemberId(result)) || (names.has(wanted) ? wanted : "") || [...runs].reverse().find((run) => run.id && same(run.name, wanted))?.id || "";
          const steered = result === undefined ? Boolean(latest.get(known) && !latest.get(known)!.report) : / will read this before their next step\./.test(result.split("\n")[0]);
          if (steered) {
            after.push(() => {
              const run = latest.get(known);
              if (run) {
                run.notes.push(note);
                touch(run, row);
              }
            });
            continue;
          }
          const name = (result && /^(.+?) (?:started\.|is queued)/.exec(result)?.[1]) || names.get(known)?.name || latest.get(known)?.name || wanted;
          after.push(() => startRun(call.id, row, { id: known, name, task: note, resumed: true, ...goalOf(args.goal) }, at));
          continue;
        }
        case CHILD_TOOL: {
          const asked = parseToolArgs(call.arguments);
          const started = result === undefined ? null : startedChild(result);
          const name = started?.name || text(asked.name).replace(/\s+/g, " ");
          if (!name || (!started && !live)) break;
          after.push(() => addChild(call.id, row, { id: started?.id ?? "", name, task: text(asked.task), ...goalOf(asked.goal) }, at));
          continue;
        }
        case RUN_MACRO:
        case PROPOSE_MACRO: {
          if (live) continue;
          const found = result === undefined ? null : macroCall(call.name, result);
          if (!found) break;
          after.push(() => add({ ...base(`m:${found.id}`, row, found.name, at), kind: "macro", ...found }));
          continue;
        }
        case FINISH_TOOL:
          // Bookkeeping before the final reply, which carries the outcome.
          continue;
        case "ask_user": {
          const read = readAsk(call);
          if (!read || ask || (result !== undefined && /^(Error:|Skipped:)/.test(result))) break;
          const answerAt = answerRow(call, row);
          const answer = answerAt >= 0 ? text(messages[answerAt].content) : (result ?? "");
          const open = result === undefined && answerAt < 0 && pending?.id === call.id && pending.index === row;
          const picked = pickedChoices(read, answer);
          if (picked.length && answerAt >= 0 && !messages[answerAt].images?.length) answered.add(answerAt);
          if (open) asking = true;
          ask = { ...read, open, answer, picked };
          continue;
        }
        case "set_plan": {
          const plan = planShown(result) ? readPlan(call.arguments) : null;
          if (!plan) {
            if (live) continue;
            break;
          }
          after.push(() => {
            const id = plan.title.toLowerCase();
            const before = plans.get(id);
            if (before && !before.plan.finished) {
              before.plan = plan;
              before.updated = row;
              return;
            }
            const next: Extract<FeedItem, { kind: "plan" }> = { ...base(`p:${call.id}`, row, plan.title, at), kind: "plan", plan, updated: row };
            plans.set(id, next);
            add(next);
          });
          continue;
        }
        case "show_card": {
          const card = cardShown(result) ? readCard(call.arguments) : null;
          if (!card) {
            if (live) continue;
            break;
          }
          after.push(() => add({ ...base(`k:${call.id}`, row, card.title, at), kind: "card", card }));
          continue;
        }
        case "suggest_replies":
          if (repliesShown(result)) replies = readReplies(call.arguments);
          continue;
        case "stop_member":
          if (result?.startsWith("Stopping ")) continue;
          break;
        default: {
          const event = result === undefined ? null : eventOf(call, result);
          if (!event) break;
          after.push(() => add({ ...base(`e:${call.id}`, row, call.name, at), kind: "event", event }));
          continue;
        }
      }
      kept.push(call);
    }

    const note = body && !isQuietReply(body) && body !== ask?.question ? body : "";
    if (kept.length || note) {
      if (workRow < 0) workRow = i;
      work.push({ role: "assistant", content: note, reasoning: message.reasoning, tool_calls: kept });
      if (note) workNotes++;
      for (const call of kept) {
        workNames.push(call.name);
        const result = results.get(call);
        if (!result) continue;
        work.push(result);
        for (const image of result.images ?? []) if (image.kind !== "file" && image.path) workShots.push(image);
      }
    }
    for (const place of after) place();
  }

  const trailing = takeWork();
  const after = aftermaths(messages);
  for (const [run, row] of ended) run.after = after(row);
  for (const item of items) if (item.kind === "card" && item.card.kind === "findings") {
    const { state, picks } = after(item.row);
    // The captain offered this choice itself, whatever else it started.
    item.after = { state: state === "taken" ? "answered" : state, picks };
  }
  const seen = new Map<string, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (!run.id) continue;
    run.later = seen.get(run.id) ?? 0;
    seen.set(run.id, run.later + 1);
  }
  // An old call that never found its member has nothing to show.
  const kept = items.filter((item) => {
    if (item.kind !== "team") return true;
    item.runs = item.runs.filter((run) => run.id || waiting.has(run));
    return item.runs.length > 0;
  });
  return { items: kept, trailing, replies: replied && !asking ? replies : [], asking };
}

const built = new WeakMap<readonly ChatMessage[], Feed>();

/** `buildFeed`, built once per transcript so the chat and the team pane share it. */
export function sharedFeed(messages: readonly ChatMessage[]): Feed {
  let feed = built.get(messages);
  if (!feed) built.set(messages, (feed = buildFeed(messages)));
  return feed;
}

/** What a routine was asked to do. */
function routinePrompt(message: ChatMessage): string {
  if (author(message) !== "routine" && text(message.content).startsWith(RETRY_HEAD)) return "";
  return autoBody(text(message.content)).replace(/^(Routine|Follow-up) "[^"]*": /, "").split("\n\nWhat triggered it")[0].trim();
}

/** Adds cards for live members the transcript doesn't show yet, such as one the user just continued. */
export function withLiveRuns(items: FeedItem[], live: readonly { id: string; name: string; role: string; started_at: number }[]): FeedItem[] {
  if (!live.length) return items;
  const last = new Map<string, MemberRun>();
  const unbound = new Set<string>();
  for (const item of items) {
    if (item.kind !== "team") continue;
    for (const run of item.runs) {
      if (run.id) last.set(run.id, run);
      else unbound.add(run.name.toLowerCase());
    }
  }
  const extra: MemberRun[] = [];
  for (const row of live) {
    const before = last.get(row.id);
    if (before ? !before.report : unbound.has(row.name.toLowerCase())) continue;
    // The live list trails the report by a moment.
    if (before && !(row.started_at > Date.parse(before.endedAt) + 1000)) continue;
    extra.push({ key: `r:live:${row.id}`, id: row.id, name: row.name, role: row.role, task: "", resumed: Boolean(before), later: 0, started: false, startedAt: "", endedAt: "", report: null, asking: "", decisions: [], notes: [], fresh: false });
  }
  if (!extra.length) return items;
  const moved = new Set(extra.map((run) => run.id));
  const out = items.map((item) => (item.kind === "team" && item.runs.some((run) => moved.has(run.id)) ? { ...item, runs: item.runs.map((run) => (moved.has(run.id) ? { ...run, later: run.later + 1 } : run)) } : item));
  const end = items[items.length - 1]?.last ?? 0;
  out.push({ kind: "team", key: `t:live:${extra[0].id}`, row: end + 1, last: end + 1, text: extra[0].name, runs: extra });
  return out;
}

export type MacroAnchor = Pick<MacroRun, "id" | "name" | "status" | "started_by" | "captain_id" | "started_at">;

/**
 * Adds cards for runs no call in the transcript names: ones the user started,
 * and a live one whose call hasn't reached the transcript yet.
 */
export function withMacroRuns(items: FeedItem[], runs: readonly MacroAnchor[], captain: string): FeedItem[] {
  if (!runs.length || !captain) return items;
  const named = new Set<string>();
  for (const item of items) if (item.kind === "macro") named.add(item.id);
  const extra = runs.filter((run) => run.captain_id === captain && !named.has(run.id) && (run.started_by === "user" || isLive(run)));
  if (!extra.length) return items;
  extra.sort((a, b) => a.started_at - b.started_at);
  const out: FeedItem[] = [];
  let next = 0;
  const place = (row: number) => {
    const run = extra[next++];
    out.push({ kind: "macro", what: "run", id: run.id, name: run.name, text: run.name, key: `m:${run.id}`, row, last: row, at: new Date(run.started_at).toISOString() });
  };
  let row = 0;
  for (const item of items) {
    const at = item.at ? Date.parse(item.at) : NaN;
    while (next < extra.length && at > extra[next].started_at) place(row);
    out.push(item);
    row = item.last;
  }
  while (next < extra.length) place(row + 1);
  return out;
}

const flat = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 160);

/** The stretch of a member's transcript behind one card. */
export function summaryFor<T extends { task: string; report: MemberReport | null }>(run: MemberRun, runs: readonly T[]): T | null {
  if (!runs.length) return null;
  // The transcript hasn't caught up with a new stretch the user started.
  if (!run.task && !run.report && run.resumed && run.later === 0 && runs[runs.length - 1].report) return null;
  const guess = runs.length - 1 - run.later;
  const fits = (row: T | undefined) => {
    if (!row) return false;
    if (run.task) return flat(row.task) === flat(run.task);
    if (run.report?.outcome === "done" && row.report && run.report.text !== "Done.") return flat(row.report.text) === flat(run.report.text);
    return true;
  };
  if (fits(runs[guess])) return runs[guess];
  if (run.task || run.report) {
    for (let i = runs.length - 1; i >= 0; i--) if (fits(runs[i])) return runs[i];
  }
  return run.task ? null : (runs[guess] ?? null);
}

// ---------- Unread ----------

/** Remembers the newest message the reader saw. */
export function seenMark(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const mark = rowMark(messages[i]);
    if (mark) return mark;
  }
  return "";
}

function rowMark(message: ChatMessage): string {
  if (message.role === "tool") return message.tool_call_id ? `t${message.tool_call_id}` : "";
  if (message.role === "system") return "";
  const call = message.tool_calls?.[0]?.id ?? "";
  const body = text(message.content);
  return body || call ? `${message.role[0]}${hash(`${call}|${body}`)}` : "";
}

/** Key of the first item that is new since `mark`, or empty. */
export function firstUnread(messages: readonly ChatMessage[], items: readonly FeedItem[], mark: string): string {
  if (!mark) return "";
  let from = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (rowMark(messages[i]) === mark) {
      from = i;
      break;
    }
  }
  if (from < 0) return "";
  // The reader wrote after that, so they have been here.
  for (let i = from + 1; i < messages.length; i++) {
    if (messages[i].role === "user" && !isAutoAuthor(author(messages[i]))) return "";
  }
  const fresh = items.find((item) => item.last > from && item.kind !== "user" && item.kind !== "steps" && item.kind !== "event");
  if (!fresh) return "";
  // Take the routine note or steps that lead into it along.
  const index = items.indexOf(fresh);
  const lead = items[index - 1];
  return lead && lead.kind === "steps" && lead.row > from ? lead.key : fresh.key;
}

// ---------- Starters ----------

export type Starter = { label: string; icon: string; text: string; draft?: boolean };

export function starters(job: string): Starter[] {
  const out: Starter[] = [];
  if (job.trim()) out.push({ label: "Get started on your job", icon: "play", text: "Take a first look and get started on your job. Tell me what you find." });
  out.push(
    { label: "Catch me up on recent changes", icon: "clock", text: "Catch me up on what changed in this project recently." },
    { label: "Review my uncommitted work", icon: "eye", text: "Have a reviewer look over my uncommitted changes." },
    { label: "Check that the tests pass", icon: "checklist", text: "Run the test suite and tell me how it looks." },
    { label: "Build something…", icon: "wrench", text: "I'd like to build ", draft: true },
  );
  if (!job.trim()) out.push({ label: "Give it a standing job…", icon: "person", text: "From now on, you're responsible for ", draft: true });
  return out.slice(0, 5);
}
