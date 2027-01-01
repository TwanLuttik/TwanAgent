import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainActivityLabel, captainCanUseTool, channelItems, isAutoAuthor, RETRY_HEAD, teammateCanUseTool } from "../captain.ts";
import {
  childBrief,
  childCardView,
  childClosed,
  closePrompt,
  freshChildren,
  childRow,
  childStatus,
  childrenOf,
  closeNeedsConfirm,
  familyRemoval,
  holdChildRows,
  missingChildren,
  moveBlocked,
  nestCaptains,
  railCaptains,
  removalText,
  removeFamily,
  reopenedPhase,
  splitChildReports,
  startedChild,
  type RemovalCalls,
} from "../captain-children.ts";
import { captainRetry, CONTINUE_TEXT } from "../captain-retry.ts";
import { captainCan, emptySettings, movedCaptains, readCaptain, readChildLink, type CaptainBadge, type CaptainOverview, type ChildPhase, type StoredCaptain } from "../captain-settings.ts";
import { captainLastFromLine, captainLastFromMessages, isInternalCaptainText } from "../captain-sidebar.ts";
import { buildFeed, firstUnread, seenMark, type FeedItem } from "../captain-timeline.ts";
import { TURN_FAILURE_PREFIX, type ChatMessage } from "../chat-types.ts";
import { isCaptainChannel } from "../hosted-captain.ts";

function captain(id: string, extra: Partial<StoredCaptain> = {}): StoredCaptain {
  return { id, name: id.toUpperCase(), home: "/work/app", avatar: "wave", color: "blue", seed: 1, settings: emptySettings(), remote: false, created_at: 1000, busy: false, needs_you: false, activity: 0, seen: 0, ...extra };
}
const kid = (id: string, parent: string, phase: ChildPhase = "active", extra: Partial<StoredCaptain> = {}, summary = "") =>
  captain(id, { child: { parent_captain_id: parent, phase, summary }, ...extra });
const view = (captains: StoredCaptain[], extra: Partial<CaptainOverview> = {}): CaptainOverview => ({ loaded: true, captains, approvals: [], members: [], ...extra });

const HEAD = "[Child captain started by Ada, not a new message from the user. The user asked Ada to give you this job in your own chat. Work on it now. Your final reply is sent to Ada as a short summary.]";
const WAKE = "[Automatic follow-up, not a new message from the user. Reports are in the conversation.]";
const user = (content: string): ChatMessage => ({ role: "user", content, author_kind: "user" });
const say = (content: string): ChatMessage => ({ role: "assistant", content });
const wake = (...parts: string[]): ChatMessage => ({ role: "user", content: `${WAKE}\n\n${parts.join("\n\n")}`, author_kind: "wake" });
const start = (task: string, head = HEAD): ChatMessage => ({ role: "user", content: `${head}\n\n${task}`, author_kind: "child_start", author_id: "top", author_name: "Ada" });
const report = (name: string, id: string, summary: string) => `${name} finished as your child captain (${id}): ${summary}`;
const fail: ChatMessage = { role: "assistant", content: `${TURN_FAILURE_PREFIX}overloaded`, error: true };
let n = 0;
function create(name: string, result?: string): ChatMessage[] {
  const id = `c${++n}`;
  const rows: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [{ id, name: "create_child_captain", arguments: JSON.stringify({ name, task: `Do ${name}` }) }] }];
  if (result !== undefined) rows.push({ role: "tool", tool_call_id: id, content: result });
  return rows;
}
const started = (name: string, id: string) => create(name, `Started child captain ${name}.\nChild id: ${id}`);
const kinds = (rows: ChatMessage[]) => buildFeed(rows).items.map((item) => item.kind);
const only = <K extends FeedItem["kind"]>(rows: ChatMessage[], kind: K) => buildFeed(rows).items.filter((item): item is Extract<FeedItem, { kind: K }> => item.kind === kind);

describe("child captain data", () => {
  it("parses the child link", () => {
    const row = readCaptain(captain("k", { child: { parent_captain_id: " top ", phase: "done", summary: " Fixed. " } }));
    assert.deepEqual(row.child, { parent_captain_id: "top", phase: "done", summary: "Fixed." });
    assert.equal("child" in readCaptain(captain("a")), false);
    assert.equal("child" in readCaptain(captain("a", { child: null as never })), false);
    assert.equal(readChildLink({ phase: "active" }), undefined);
    assert.equal(readChildLink({ parent_captain_id: "top", phase: "later" })?.phase, "paused");
    assert.equal(readChildLink({ parent_captain_id: "top", phase: "later", summary: "Ok" })?.phase, "done");
  });

  it("keeps the last effort and permission outside settings", () => {
    const row = readCaptain(captain("k", { settings: { ...emptySettings(), last_effort: "high", last_permission: "ask" } as never }));
    assert.equal(row.last_effort, "high");
    assert.equal(row.last_permission, "ask");
    assert.equal("last_effort" in row.settings, false);
    assert.deepEqual(readCaptain(row), row);
  });

  it("gates on the feature flag and notices phase changes", () => {
    assert.equal(captainCan(captain("a", { features: ["child_captains"] }), "child_captains"), true);
    assert.equal(captainCan(captain("a"), "child_captains"), false);
    assert.equal(movedCaptains(view([kid("k", "a")]), view([kid("k", "a", "done")])).length, 1);
  });

  it("knows the author kind and the tool", () => {
    assert.equal(isAutoAuthor("child_start"), true);
    assert.equal(isCaptainChannel([start("Go")]), true);
    assert.equal(captainCanUseTool("create_child_captain"), true);
    assert.equal(teammateCanUseTool("builder", "create_child_captain"), false);
    assert.equal(captainActivityLabel("Ada", "create_child_captain"), "Ada is starting a child captain");
    assert.equal(captainRetry([user("go"), ...started("Bo", "k"), fail])?.text, CONTINUE_TEXT);
    const again = captainRetry([start("Go"), fail]);
    assert.equal(again?.auto, start("Go").content);
    assert.equal(again?.title, "Run this job again");
  });
});

describe("child captain parsing", () => {
  it("reads the tool result", () => {
    assert.deepEqual(startedChild("Started child captain Docs v2.0.\nChild id: abc-1"), { name: "Docs v2.0", id: "abc-1" });
    assert.equal(startedChild("Error: name and task are required"), null);
    assert.equal(startedChild(undefined), null);
  });

  it("strips the header from the brief", () => {
    assert.deepEqual(childBrief(`${HEAD}\n\nFix [this]\n\nnow`), { parent: "Ada", task: "Fix [this]\n\nnow" });
    assert.deepEqual(childBrief(HEAD), { parent: "Ada", task: "" });
    assert.deepEqual(childBrief("[Child captain started by Ada, not a"), { parent: "", task: "" });
    assert.equal(childBrief(`${RETRY_HEAD} Again. This reruns the job Ada started you with as its child captain.]\n\nGo`).parent, "Ada");
  });

  it("splits joined reports and keeps paragraphs", () => {
    const body = ["Scout has finished.", report("Bo", "k1", "One.\nTwo.\n\nThree."), report("Cy", "k2", "Fine."), "Mo was stopped before finishing."].join("\n\n");
    const { reports, rest } = splitChildReports(body);
    assert.deepEqual(reports, [
      { id: "k1", name: "Bo", summary: "One.\nTwo.\n\nThree." },
      { id: "k2", name: "Cy", summary: "Fine." },
    ]);
    assert.equal(rest, "Scout has finished.\n\nMo was stopped before finishing.");
    assert.deepEqual(splitChildReports("Bo has finished."), { reports: [], rest: "Bo has finished." });
  });

  it("keeps internal text out of previews", () => {
    assert.equal(isInternalCaptainText("[Child captain started by A very long name, not a ne…"), true);
    assert.equal(captainLastFromLine("Started child captain Bo. Child id: k1").preview, "");
    assert.equal(captainLastFromLine(report("Bo", "k1", "Ok")).preview, "");
    assert.equal(captainLastFromMessages([start("Fix the build")]).preview, "Fix the build");
  });
});

describe("child captain feed", () => {
  it("shows one card per child and folds the report in", () => {
    const rows = [user("go"), ...started("Bo", "k1"), ...started("Cy", "k2"), say("Started both."), wake(report("Bo", "k1", "Built it."), report("Cy", "k2", "Tested it.")), say("All done.")];
    assert.deepEqual(kinds(rows), ["user", "child", "child", "captain", "captain"]);
    const [bo, cy] = only(rows, "child");
    assert.deepEqual([bo.id, bo.name, bo.task, bo.summary, bo.row, bo.last], ["k1", "Bo", "Do Bo", "Built it.", 1, 1]);
    assert.equal(cy.summary, "Tested it.");
  });

  it("leaves the unread marker below a late report", () => {
    const seen = [user("go"), ...started("Bo", "k1"), say("Started.")];
    const rows = [...seen, wake(report("Bo", "k1", "Built it.")), say("All done.")];
    const { items } = buildFeed(rows);
    assert.equal(firstUnread(rows, items, seenMark(seen)), items[items.length - 1].key);
  });

  it("keeps finish_job out of the steps", () => {
    const finish = (result?: string): ChatMessage[] => {
      const id = `f${++n}`;
      const rows: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [{ id, name: "finish_job", arguments: JSON.stringify({ summary: "Fixed." }) }] }];
      if (result !== undefined) rows.push({ role: "tool", tool_call_id: id, content: result });
      return rows;
    };
    assert.equal(captainCanUseTool("finish_job"), true);
    assert.equal(teammateCanUseTool("builder", "finish_job"), false);
    assert.equal(captainActivityLabel("Bo", "finish_job"), "Bo is wrapping up");
    assert.deepEqual(kinds([start("Go"), ...finish("Job marked finished."), say("Fixed it.")]), ["brief", "captain"]);
    assert.deepEqual(kinds([start("Go"), ...finish("Error: members are still working."), say("Waiting.")]), ["brief", "captain"]);
    assert.equal(buildFeed([start("Go"), ...finish()]).trailing, null);
    assert.equal(captainRetry([user("go"), ...finish("Job marked finished."), fail])?.text, CONTINUE_TEXT);
  });

  it("shows a card for a report whose call is not loaded", () => {
    const rows = [say("Earlier."), wake(report("Bo", "k1", "Built it.")), say("Nice.")];
    assert.deepEqual(kinds(rows), ["captain", "child", "captain"]);
    const [bo] = only(rows, "child");
    assert.deepEqual([bo.id, bo.name, bo.summary], ["k1", "Bo", "Built it."]);
  });

  it("keeps a handoff report joined with a child report clean", () => {
    const rows = [wake("Lin finished the work you handed over: Handed back.", report("Bo", "k1", "Built it."))];
    assert.deepEqual(channelItems(rows), [{ kind: "handoff", id: "", name: "Lin", text: "Handed back." }]);
    assert.deepEqual(kinds(rows).sort(), ["child", "handoff"]);
  });

  it("shows a pending call and leaves failures in the steps", () => {
    assert.equal(only([user("go"), ...create("Bo")], "child")[0].id, "");
    assert.deepEqual(kinds([user("go"), ...create("Bo", "Error: no"), say("Couldn't.")]), ["user", "steps", "captain"]);
  });

  it("opens a child chat with its brief", () => {
    const [brief] = only([start("Fix the build"), say("On it.")], "brief");
    assert.deepEqual([brief.id, brief.name, brief.text], ["top", "Ada", "Fix the build"]);
    const retry = start("Fix the build", `${RETRY_HEAD} The previous attempt failed.]`);
    const [note] = only([start("Fix the build"), fail, retry], "note");
    assert.equal(note.text, "Retrying the job from Ada");
    assert.equal(note.detail, "");
  });
});

describe("child captain status", () => {
  const status = (row: StoredCaptain, extra: Partial<CaptainOverview> = {}) => childStatus(view([row], extra), row);
  it("combines phase and live state", () => {
    assert.equal(status(kid("k", "a", "active", { busy: true })), "working");
    assert.equal(status(kid("k", "a"), { members: [{ id: "m", captain_id: "k", name: "M", role: "", status: "", started_at: 0 }] }), "working");
    assert.equal(status(kid("k", "a", "active", { needs_you: true })), "needs you");
    assert.equal(status(kid("k", "a")), "waiting");
    assert.equal(status(kid("k", "a", "paused")), "paused");
    assert.equal(status(kid("k", "a", "done")), "done");
    assert.equal(status(kid("k", "a", "closed", { busy: true, needs_you: true })), "closed");
  });

  it("confirms closing only unfinished work", () => {
    assert.equal(closeNeedsConfirm("working"), true);
    assert.equal(closeNeedsConfirm("done"), false);
    assert.equal(closeNeedsConfirm("paused"), true);
    assert.match(closePrompt("Bo", "paused").text, /Bo is paused.*follow-ups/);
    assert.equal(closePrompt("Bo", "paused").action, "Close");
    assert.equal(closePrompt("Bo", "working").action, "Stop and close");
    assert.equal(reopenedPhase({ parent_captain_id: "a", phase: "closed", summary: "" }), "paused");
    assert.equal(reopenedPhase({ parent_captain_id: "a", phase: "closed", summary: "Ok" }), "done");
  });

  it("tells a new child from a deleted one", () => {
    const item = { id: "k", name: "Old", summary: "" };
    assert.equal(childCardView({ ...item, id: "" }, view([])).status, "starting");
    assert.equal(childCardView(item, view([]), { settled: false }).status, "starting");
    assert.equal(childCardView(item, view([], { loaded: false })).status, "starting");
    assert.equal(childCardView(item, view([])).status, "deleted");
    assert.equal(childCardView({ ...item, summary: "Kept." }, view([])).summary, "Kept.");
    const live = childCardView(item, view([kid("k", "a", "done", {}, "Stored.")]));
    assert.deepEqual([live.name, live.status, live.summary], ["K", "done", "Stored."]);
  });
});

describe("child captain nesting", () => {
  const board = view([kid("k2", "a", "active", { created_at: 3 }), kid("k1", "a", "done", { created_at: 2 }), kid("k3", "a", "closed"), captain("a"), captain("b"), kid("o", "gone")]);
  const rows = board.captains.map(({ id }) => ({ id }));
  const ids = (list: { id: string }[]) => list.map((row) => row.id);

  it("nests children, hides closed ones, and lifts orphans", () => {
    const out = nestCaptains(rows, board).map((f) => [f.captain.id, ids(f.children), ids(f.closed)]);
    assert.deepEqual(out, [["a", ["k1", "k2"], ["k3"]], ["b", [], []], ["o", [], []]]);
    assert.deepEqual(nestCaptains([{ id: "x" }], view([captain("x")])), [{ captain: { id: "x" }, children: [], closed: [] }]);
  });

  it("follows a closed child the backend reopened", () => {
    const list = [{ id: "a" }, { id: "k" }];
    const before = view([captain("a"), kid("k", "a", "closed")]);
    const after = view([captain("a"), readCaptain(kid("k", "a", "active"))]);
    assert.equal(childClosed(before, "k"), true);
    assert.equal(childClosed(after, "k"), false);
    assert.equal(childClosed(after, "a"), false);
    assert.deepEqual(ids(nestCaptains(list, before)[0].closed), ["k"]);
    const [family] = nestCaptains(list, after);
    assert.deepEqual([ids(family.children), ids(family.closed)], [["k"], []]);
    assert.equal(movedCaptains(before, after).length, 1);
  });

  it("gives the rail one entry with the loudest open badge", () => {
    const badges: Record<string, CaptainBadge> = { a: "working", k1: "unread", k3: "needs you" };
    const rail = railCaptains(rows, board, (id) => badges[id] ?? "");
    assert.deepEqual(rail.map((row) => [row.id, row.badge]), [["a", "unread"], ["b", ""], ["o", ""]]);
    assert.deepEqual(rail[0].family, ["k1", "k2", "k3"]);
  });

  it("blocks moving a family", () => {
    assert.match(moveBlocked(board, "k1"), /same project as A/);
    assert.match(moveBlocked(board, "a"), /child captains/);
    assert.equal(moveBlocked(board, "b"), "");
  });
});

describe("child captain rows", () => {
  const row = kid("k", "a", "active", { created_at: Date.UTC(2026, 0, 2), last_model: "m", last_effort: "high", last_permission: "ask" });
  it("builds a fallback row", () => {
    assert.deepEqual(childRow(row), { id: "k", title: "K", kind: "captain", created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", model: "m", effort: "high", permission: "ask" });
  });

  it("drops messages from a stored row", () => {
    const out = childRow(row, { id: "k", title: "Stored", kind: "chat", created_at: "c", updated_at: "u", model: null, context_window: 9, parent_id: null, messages: [user("x")], compaction: null });
    assert.deepEqual(out, { id: "k", title: "Stored", kind: "captain", created_at: "c", updated_at: "u", model: "m", effort: "high", permission: "ask", context_window: 9 });
  });

  it("skips listed children and those being deleted", () => {
    const board = view([captain("a"), row, kid("j", "a")]);
    assert.deepEqual(missingChildren(board, (r) => r.id === "j").map((r) => r.id), ["k"]);
    const release = holdChildRows(["k"]);
    assert.deepEqual(missingChildren(board, (r) => r.id === "j"), []);
    release();
    assert.equal(missingChildren(board, () => false).length, 2);
  });
});

describe("child captain deletion", () => {
  const teams: Record<string, string[]> = { a: ["m1", "a"], k1: ["m2", "k1"], k2: ["k2"] };
  const steps = familyRemoval("a", ["k1", "k2", "k1"], (id) => teams[id]);
  function recorder(options: { remote?: boolean; failOn?: string } = {}) {
    const log: string[] = [];
    const calls: RemovalCalls = {
      stop: async (id) => void log.push(`stop ${id}`),
      removeRemote: async (id) => (log.push(`remote ${id}`), options.remote ?? true),
      removeChat: async (id) => (log.push(`delete ${id}`), id !== options.failOn),
      forgetChat: async (id) => void log.push(`forget ${id}`),
      removeRecord: async (id) => void log.push(`record ${id}`),
    };
    return { log, calls };
  }

  it("includes closed children and orders them before the parent", () => {
    assert.deepEqual(childrenOf(view([kid("k1", "a", "closed"), kid("x", "b")]), "a").map((r) => r.id), ["k1"]);
    assert.deepEqual(steps, [{ id: "k1", team: ["m2"] }, { id: "k2", team: [] }, { id: "a", team: ["m1"] }]);
  });

  it("looks again for children before deleting", async () => {
    let board = view([captain("a")]);
    const log: string[] = [];
    const source = { view: () => board, stop: async () => void log.push("stop"), refresh: async () => void (log.push("refresh"), (board = view([captain("a"), kid("k1", "a")]))) };
    assert.deepEqual((await freshChildren("a", source)).map((r) => r.id), ["k1"]);
    assert.deepEqual(log, ["refresh"]);
    log.length = 0;
    board = view([captain("a", { busy: true })]);
    await freshChildren("a", source);
    assert.deepEqual(log, ["stop", "refresh"]);
  });

  it("falls back to known children when the refresh fails or stalls", async () => {
    const broken = async () => {
      throw new Error("offline");
    };
    const source = { view: () => view([captain("a")]), stop: async () => undefined, refresh: broken };
    assert.deepEqual(await freshChildren("a", source), []);
    assert.deepEqual(await freshChildren("a", { ...source, refresh: () => new Promise(() => undefined), waitMs: 5 }), []);
    assert.equal((await freshChildren("a", { ...source, view: () => view([captain("a"), kid("k1", "a")]) })).length, 1);
  });

  it("removes a local family child first", async () => {
    const { log, calls } = recorder();
    assert.equal(await removeFamily(steps, calls, { remote: false }), true);
    assert.deepEqual(log, ["stop a", "stop k1", "stop m2", "delete m2", "delete k1", "record k1", "stop k2", "delete k2", "record k2", "stop m1", "delete m1", "delete a", "record a"]);
  });

  it("keeps the parent when a child can't be removed", async () => {
    const { log, calls } = recorder({ failOn: "k1" });
    assert.equal(await removeFamily(steps, calls, { remote: false }), false);
    assert.equal(log.includes("delete a"), false);
  });

  it("deletes a server family once", async () => {
    const { log, calls } = recorder();
    assert.equal(await removeFamily(steps, calls, { remote: true }), true);
    assert.deepEqual(log, ["stop k1", "stop k2", "stop a", "remote a", "forget m2", "forget k1", "forget k2", "forget m1", "forget a"]);
  });

  it("mentions children in the confirmation", () => {
    assert.doesNotMatch(removalText(0), /child/);
    assert.match(removalText(1), /child captain/);
    assert.match(removalText(3), /3 child captains/);
  });
});
