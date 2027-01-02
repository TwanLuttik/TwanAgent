// Tolerant readers. Unknown fields are dropped, missing ones get defaults,
// and unknown enum values fall back, so a newer host can't break the app.
import { guardApproval } from "./approval.ts";
import type { ModelGroup, ModelList, ModelOption, ModelSettings } from "./types.ts";
import type { Doc, DocData, FeedItem, ImageData, Outcome, ImageRef, PlanStep, Run, StepState } from "./types.ts";
import type { Approval, Captain, News, CaptainUpdate, Card, Choice, Cursor, Host, Live, Member, MemberDetail, Message, Plan, Snapshot, Tool } from "./types.ts";

type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
export const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const bool = (v: unknown) => v === true;
const oneOf = <T extends string>(v: unknown, all: readonly T[], fallback: T): T => (all.includes(v as T) ? (v as T) : fallback);
const opt = (v: unknown) => str(v) || undefined;
const has = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;

export const strings = (v: unknown) => arr(v).filter((s): s is string => typeof s === "string" && s.length > 0);

export function hashSeed(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const s = str(v);
  if (/^-?\d+$/.test(s)) return Number(s);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function host(v: unknown): Host {
  const o = obj(v);
  return { id: str(o.id), name: str(o.name), kind: oneOf(o.kind, ["desktop", "server"], "server"), endpoints: strings(o.endpoints).slice(0, 16), relay: bool(o.relay), key: typeof o.key === "string" ? o.key : "" };
}
/** Hosts without a key to pin are dropped. */
export const hosts = (v: unknown) => arr(v).map(host).filter((h) => h.id && h.key);

function news(v: unknown): News {
  const o = obj(v);
  const n: News = { id: str(o.id), kind: oneOf(o.kind, ["reply", "finished", "findings", "error"], "finished"), text: str(o.text), at: num(o.at) };
  if (bool(o.seen)) n.seen = true;
  if (bool(o.muted)) n.muted = true;
  if (bool(o.pending)) n.pending = true;
  const a = obj(o.ask);
  if (str(a.id)) n.ask = { id: str(a.id), kind: oneOf(a.kind, ["question", "approval", "desktop"], "question"), text: str(a.text) };
  return n;
}

export function captain(v: unknown): Captain {
  const o = obj(v);
  return {
    id: str(o.id),
    name: str(o.name),
    project: str(o.project),
    avatar: str(o.avatar),
    color: str(o.color),
    color_id: opt(o.color_id),
    seed: hashSeed(o.seed ?? o.id),
    status: oneOf(o.status, ["idle", "working", "needs_you", "error"], "idle"),
    status_text: str(o.status_text),
    preview: str(o.preview),
    updated_at: num(o.updated_at),
    unread: bool(o.unread),
    approvals: num(o.approvals),
    members_active: num(o.members_active),
    parent_id: opt(o.parent_id),
    child_phase: opt(o.child_phase),
    ...(o.news && typeof o.news === "object" && !Array.isArray(o.news) ? { news: news(o.news) } : {}),
  };
}
export const captains = (v: unknown) => arr(v).map(captain).filter((c) => c.id);

export const tools = (v: unknown): Tool[] =>
  arr(v).map((t) => {
    const o = obj(t);
    return { name: str(o.name), label: str(o.label), status: oneOf(o.status, ["running", "done", "error"], "done") };
  });

function card(v: unknown): Card | undefined {
  const o = obj(v);
  const kind = str(o.kind);
  return kind ? { kind, title: str(o.title), data: o.data } : undefined;
}

export function message(v: unknown): Message {
  const o = obj(v);
  const m: Message = { id: str(o.id), role: oneOf(o.role, ["user", "captain", "member", "system"], "system"), author: str(o.author), text: str(o.text), at: num(o.at) };
  const t = tools(o.tools);
  if (t.length) m.tools = t;
  const c = card(o.card);
  if (c) m.card = c;
  const s = strings(o.suggestions);
  if (s.length) m.suggestions = s;
  const pics = images(o.images);
  if (pics.length) m.images = pics;
  const f = o.feed ? feed(o.feed) : undefined;
  if (f) m.feed = f;
  const d = docs(o.docs);
  if (d.length) m.docs = d;
  return m;
}
export const messages = (v: unknown) => arr(v).map(message);

export function live(v: unknown): Live {
  const o = obj(v);
  const l: Live = { running: bool(o.running), status: str(o.status), text: str(o.text), tools: tools(o.tools) };
  if (str(o.activity)) l.activity = str(o.activity);
  return l;
}

function images(v: unknown): ImageRef[] {
  return arr(v)
    .slice(0, 40)
    .map((x) => {
      const o = obj(x);
      const i: ImageRef = { id: str(o.id), name: str(o.name), width: Math.max(0, num(o.width)), height: Math.max(0, num(o.height)) };
      if (str(o.member_id)) i.member_id = str(o.member_id);
      if (/^https?:\/\//i.test(str(o.url))) i.url = str(o.url);
      if (bool(o.file)) i.file = true;
      if (i.file && text(o.doc_id)) i.doc_id = text(o.doc_id);
      return i;
    })
    .filter((i) => i.id);
}

const MIMES = ["image/png", "image/jpeg", "image/gif"];
/** Only raster data in plain base64 reaches an image view. */
export function imageData(v: unknown): ImageData | null {
  const o = obj(v);
  const data = typeof o.data === "string" ? o.data : "";
  if (!MIMES.includes(str(o.mime)) || !data || /[^A-Za-z0-9+/=]/.test(data)) return null;
  return { mime: str(o.mime), data, width: num(o.width), height: num(o.height) };
}

const text = (v: unknown) => (typeof v === "string" ? v : "");
const fileName = (p: string) => p.replace(/[#?].*$/, "").split(/[\\/]/).filter(Boolean).pop() ?? "";

/** One entry per distinct `ref`. Refs are kept exactly as sent, since they match literally. */
export function docs(v: unknown): Doc[] {
  const seen = new Set<string>();
  const out: Doc[] = [];
  for (const x of arr(v).slice(0, 400)) {
    const o = obj(x);
    const id = text(o.id);
    const ref = text(o.ref);
    if (!id || !ref.trim() || ref.length > 2048 || seen.has(ref)) continue;
    seen.add(ref);
    const path = text(o.path);
    const d: Doc = { id, ref, name: text(o.name) || fileName(path) || fileName(ref) || "Document" };
    if (path) d.path = path;
    if (text(o.member_id)) d.member_id = text(o.member_id);
    out.push(d);
  }
  return out;
}

/** Hosts send at most 256 KiB. This only guards against one that doesn't. */
const MAX_DOC = 512 * 1024;

export function docData(v: unknown, id = ""): DocData | null {
  const o = obj(v);
  if (typeof o.text !== "string") return null;
  const cut = o.text.length > MAX_DOC;
  const body = cut ? o.text.slice(0, MAX_DOC) : o.text;
  const path = text(o.path);
  const d: DocData = { id: text(o.id) || id, name: text(o.name) || fileName(path) || "Document", text: body, bytes: Math.max(0, num(o.bytes)) || o.text.length };
  if (path) d.path = path;
  if (num(o.modified_at) > 0) d.modified_at = num(o.modified_at);
  if (cut || bool(o.truncated)) d.truncated = true;
  const refs = docs(o.docs);
  if (refs.length) d.docs = refs;
  return d;
}

const list = (v: unknown, max = 60) => arr(v).slice(0, max).map(obj);

function run(o: Obj, i: number): Run {
  const w = obj(o.work);
  const r: Run = {
    key: str(o.key) || `r${i}`,
    id: str(o.id),
    name: str(o.name) || "Team member",
    role: str(o.role),
    task: str(o.task),
    resumed: bool(o.resumed),
    by_user: bool(o.by_user),
    later: bool(o.later),
    started: bool(o.started),
    stands: bool(o.stands),
    started_at: num(o.started_at),
    ended_at: num(o.ended_at),
    report: str(o.report),
    notes: list(o.notes, 12).map((n) => ({ from: str(n.from), text: str(n.text) })).filter((n) => n.text),
    work: {
      steps: num(w.steps),
      files: num(w.files),
      additions: num(w.additions),
      deletions: num(w.deletions),
      paths: strings(w.paths).slice(0, 40),
      checks: list(w.checks, 8).map((c) => ({ kind: str(c.kind), ok: bool(c.ok), label: str(c.label) })).filter((c) => c.label),
    },
    images: images(o.images),
    plan: o.plan ? plan(o.plan) : null,
    cards: arr(o.cards).slice(0, 12).flatMap((c) => card(c) ?? []),
  };
  if (o.outcome !== undefined || r.report) r.outcome = oneOf<Outcome>(o.outcome, ["done", "failed", "stopped"], "done");
  return r;
}

/** Undefined for kinds this app doesn't know, which then draw as plain messages. */
export function feed(v: unknown): FeedItem | undefined {
  const o = obj(v);
  const f = shape(o);
  if (f && bool(o.untimed)) f.untimed = true;
  return f;
}

function shape(o: Obj): FeedItem | undefined {
  switch (o.kind) {
    case "user": {
      const q = obj(o.quote);
      return str(q.text) ? { kind: "user", quote: { who: str(q.who), text: str(q.text) } } : { kind: "user" };
    }
    case "captain": {
      if (o.ask) {
        const a = obj(o.ask);
        return { kind: "captain", ask: { id: str(a.id), open: bool(a.open), answered: bool(a.answered), picked: strings(a.picked) } };
      }
      return bool(o.failed) ? { kind: "captain", failed: true, retry: opt(o.retry) } : { kind: "captain" };
    }
    case "handoff":
    case "brief":
      return { kind: o.kind, id: str(o.id) };
    case "note":
      return { kind: "note", detail: str(o.detail) };
    case "steps":
      return { kind: "steps", count: num(o.count), notes: list(o.notes, 40).map((n) => ({ at: num(n.at), text: str(n.text) })).filter((n) => n.text), trailing: bool(o.trailing) };
    case "event":
      return { kind: "event", type: str(o.type), label: str(o.label), subject: str(o.subject), detail: str(o.detail), trigger: str(o.trigger) };
    case "plan": {
      const p = plan(o);
      return p ? { kind: "plan", plan: p, current: bool(o.current), moving: bool(o.moving) } : undefined;
    }
    case "card":
      return { kind: "card" };
    case "team": {
      const runs = list(o.runs).map(run);
      return runs.length ? { kind: "team", runs } : undefined;
    }
    case "child":
      return { kind: "child", id: str(o.id), task: str(o.task), summary: str(o.summary), phase: str(o.phase) };
    case "macro":
      return {
        kind: "macro",
        what: oneOf(o.what, ["run", "proposal"], "run"),
        id: str(o.id),
        name: str(o.name),
        status: str(o.status),
        reason: str(o.reason),
        description: str(o.description),
        error: str(o.error),
        started_at: num(o.started_at),
        ended_at: num(o.ended_at),
        steps: list(o.steps, 40).map((s) => ({ title: str(s.title), status: str(s.status), ms: num(s.ms), error: str(s.error) })),
        approval_id: str(o.approval_id),
      };
    default:
      return undefined;
  }
}

const STATES: readonly StepState[] = ["todo", "done", "skipped", "working", "checking", "queued", "waiting", "failed", "stopped", "paused"];

export function member(v: unknown): Member {
  const o = obj(v);
  return {
    id: str(o.id),
    name: str(o.name),
    role: str(o.role),
    status: oneOf(o.status, ["queued", "working", "done", "failed", "stopped"], "done"),
    goal: str(o.goal),
    activity: str(o.activity),
    started_at: num(o.started_at),
    ended_at: num(o.ended_at) || undefined,
  };
}
export const members = (v: unknown) => arr(v).map(member).filter((m) => m.id);

export function plan(v: unknown, title = ""): Plan | null {
  const o = obj(v);
  const steps = arr(o.steps)
    .map((s) => {
      const r = obj(s);
      const step: PlanStep = { text: str(r.text), status: oneOf(r.status, ["todo", "active", "done", "skipped"], "todo"), member: opt(r.member) };
      if (STATES.includes(r.state as StepState)) step.state = r.state as StepState;
      if (str(r.member_id)) step.member_id = str(r.member_id);
      return step;
    })
    .filter((s) => s.text);
  return steps.length ? { title: str(o.title) || title, steps } : null;
}

export const approvals = (v: unknown): Approval[] =>
  arr(v)
    .map((a) => {
      const o = obj(a);
      // Anything but a plain string detail, or an odd flag, fails closed.
      const odd = typeof o.detail !== "string" || (o.desktop_only !== undefined && o.desktop_only !== false);
      return guardApproval({ id: str(o.id), who: str(o.who), member_id: opt(o.member_id), title: str(o.title), detail: str(o.detail), at: num(o.at), desktop_only: odd });
    })
    .filter((a) => a.id);

export function choice(v: unknown): Choice | null {
  const o = obj(v);
  const id = str(o.id);
  if (!id) return null;
  const options = arr(o.options)
    .map((x) => (typeof x === "string" ? { label: x } : { label: str(obj(x).label), detail: opt(obj(x).detail) }))
    .filter((x) => x.label);
  // Accept a label or an index.
  const recommended = typeof o.recommended === "number" ? options[o.recommended]?.label : opt(o.recommended);
  return { id, question: str(o.question), options, multiple: bool(o.multiple), recommended };
}

const tokens = (v: unknown) => (num(v) > 0 ? Math.floor(num(v)) : null);

export function modelSettings(v: unknown): ModelSettings | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = obj(v);
  return { model: str(o.model), effort: str(o.effort), context_window: tokens(o.context_window), provider: str(o.provider) };
}

function modelOption(v: unknown): ModelOption {
  const o = obj(v);
  const id = str(o.id);
  const efforts = arr(o.efforts).slice(0, 12).map((e) => ({ id: str(obj(e).id), label: str(obj(e).label) || str(obj(e).id) })).filter((e) => e.id);
  const windows = arr(o.context_windows).slice(0, 12).map(tokens).filter((w): w is number => w !== null);
  return { id, name: str(o.name) || id, efforts, default_effort: str(o.default_effort), context_window: tokens(o.context_window), context_windows: windows.length > 1 ? windows : [] };
}

export function modelList(v: unknown): ModelList {
  const o = obj(v);
  const groups: ModelGroup[] = arr(o.groups)
    .slice(0, 20)
    .map((g) => {
      const r = obj(g);
      return { id: str(r.id), label: str(r.label) || str(r.id), available: bool(r.available), models: arr(r.models).slice(0, 300).map(modelOption).filter((m) => m.id) };
    })
    .filter((g) => g.models.length);
  return { groups, current: modelSettings(o.current) ?? { model: "", effort: "", context_window: null, provider: "" } };
}

const cursor = (v: unknown): Cursor => (typeof v === "number" ? v : str(v));

export function snapshot(v: unknown): Snapshot {
  const o = obj(v);
  return {
    captain: captain(o.captain),
    messages: messages(o.messages),
    from: num(o.from),
    reset: bool(o.reset),
    has_more: bool(o.has_more),
    cursor: cursor(o.cursor),
    live: live(o.live),
    members: members(o.members),
    plan: plan(o.plan),
    approvals: approvals(o.approvals),
    choice: choice(o.choice),
    ...(modelSettings(o.model) ? { model: modelSettings(o.model)! } : {}),
  };
}

export function update(v: unknown): CaptainUpdate {
  const o = obj(v);
  const u: CaptainUpdate = { captain_id: str(o.captain_id) };
  if (has(o, "captain") && o.captain) u.captain = captain(o.captain);
  if (has(o, "messages") && o.messages !== null) u.messages = messages(o.messages);
  if (has(o, "from") && o.from !== null) u.from = num(o.from);
  if (has(o, "reset") && o.reset !== null) u.reset = bool(o.reset);
  if (typeof o.has_more === "boolean") u.has_more = o.has_more;
  if (has(o, "cursor") && o.cursor !== null) u.cursor = cursor(o.cursor);
  if (has(o, "members") && o.members !== null) u.members = members(o.members);
  if (has(o, "plan")) u.plan = plan(o.plan);
  if (has(o, "approvals") && o.approvals !== null) u.approvals = approvals(o.approvals);
  if (has(o, "choice")) u.choice = choice(o.choice);
  if (has(o, "model")) u.model = modelSettings(o.model);
  return u;
}

export function memberDetail(v: unknown): MemberDetail {
  const o = obj(v);
  return { member: member(o.member), messages: messages(o.messages), live: live(o.live) };
}
