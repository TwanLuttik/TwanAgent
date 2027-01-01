import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainCanUseTool, quietTurn, teammateCanUseTool } from "../captain.ts";
import {
  alreadyDone,
  approvalDetail,
  declinedPartway,
  blankMacro,
  blankParam,
  blankStep,
  canResume,
  captainMacros,
  cleanDraft,
  doneSoFar,
  draftProblem,
  formatTokens,
  formatTook,
  groupMacros,
  lastRun,
  liveLine,
  macroApproval,
  macroCall,
  missingParams,
  moveItem,
  needsAction,
  readBoard,
  retypeStep,
  runFocus,
  runHeadline,
  runProgress,
  runView,
  startValues,
  stepAside,
  stepDetail,
  stepNotes,
  templateParts,
  trackFit,
  trackStates,
  varsBefore,
  withRun,
  type Macro,
  type MacroProposal,
  type MacroRun,
  type MacroStepRun,
} from "../captain-macros.ts";
import { buildFeed, withMacroRuns } from "../captain-timeline.ts";
import type { ChatMessage } from "../chat-types.ts";
import { SETTINGS_TABS } from "../settings-nav.ts";

const macro = (patch: Partial<Macro> = {}): Macro => ({ ...blankMacro("/work/app"), id: "m1", name: "Release", steps: [{ ...blankStep(), title: "Test", command: "npm test" }], ...patch });
const step = (title: string, status: MacroStepRun["status"], patch: Partial<MacroStepRun> = {}): MacroStepRun => ({ title, type: "shell", detail: "cmd", status, started_at: 0, duration_ms: 0, attempts: 1, output: "", error: "", tokens: 0, carried: false, ...patch });
const run = (patch: Partial<MacroRun> = {}): MacroRun => ({
  id: "r1", macro_id: "m1", name: "Release", project: "/work/app", revision: 1, status: "running", started_by: "captain", captain_id: "c1", wake: true, goal: "",
  params: {}, vars: {}, steps: [step("Test", "done"), step("Push", "running"), step("Check", "pending")], error: "", started_at: 1000, ended_at: 0, tokens: 0, resumed_from: "", resolution: "", ...patch,
});
const proposal = (patch: Partial<MacroProposal> = {}): MacroProposal => ({ id: "p1", captain_id: "c1", draft: macro({ id: "" }), reason: "", permissions: ["Shell"], status: "pending", macro_id: "", created_at: 1, ...patch });

const STARTED = 'Started macro "Release". It is running now. You will be woken with the outcome.\nMacro run id: r1';
const PROPOSED = 'Proposed macro "Release". The user decides on the card in this chat; nothing is saved until they accept.\nMacro proposal id: p1';
let n = 0;
function tool(name: string, result?: string): ChatMessage[] {
  const id = `t${++n}`;
  const rows: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [{ id, name, arguments: "{}" }] }];
  if (result !== undefined) rows.push({ role: "tool", tool_call_id: id, content: result });
  return rows;
}
const user = (content: string, at?: number): ChatMessage => ({ role: "user", content, author_kind: "user", ...(at ? { finishedAt: new Date(at).toISOString() } : {}) });

describe("macros in the feed", () => {
  it("reads run and proposal ids from tool results", () => {
    assert.deepEqual(macroCall("run_macro", STARTED), { what: "run", id: "r1", name: "Release" });
    assert.deepEqual(macroCall("propose_macro", PROPOSED), { what: "proposal", id: "p1", name: "Release" });
    assert.equal(macroCall("run_macro", "Error: no such macro"), null);
    assert.equal(macroCall("assign", STARTED), null);
  });

  it("draws cards for successful calls and keeps failures as steps", () => {
    const kinds = (rows: ChatMessage[]) => buildFeed([user("go"), ...rows, { role: "assistant", content: "Ok." }]).items.map((i) => i.kind);
    assert.deepEqual(kinds([...tool("run_macro", STARTED), ...tool("propose_macro", PROPOSED)]), ["user", "macro", "macro", "captain"]);
    assert.deepEqual(kinds(tool("run_macro", "Error: blocked")), ["user", "steps", "captain"]);
    assert.equal(buildFeed([user("go"), ...tool("run_macro")]).trailing, null);
  });

  it("places runs the transcript doesn't name", () => {
    const items = buildFeed([user("one", 1000), ...tool("run_macro", STARTED), user("two", 5000)]).items;
    assert.equal(withMacroRuns(items, [run()], "c1"), items);
    const out = withMacroRuns(items, [run({ id: "r3", started_at: 9000 }), run({ id: "r2", started_by: "user", status: "done", started_at: 3000 }), run({ id: "old", status: "done" }), run({ id: "x", captain_id: "c2" })], "c1");
    assert.deepEqual(out.map((i) => (i.kind === "macro" ? i.id : i.text)), ["one", "r1", "r2", "two", "r3"]);
  });

  it("finds the approval of a waiting run", () => {
    const rows = [{ member_id: "", action: 'Run macro "Release"\n1. Test (shell): npm test' }];
    assert.equal(macroApproval(run({ status: "waiting" }), rows), rows[0]);
    assert.equal(macroApproval(run(), rows), undefined);
    assert.equal(macroApproval(run({ status: "waiting", name: "Rel" }), rows), undefined);
  });

  it("shows everything a step awaiting approval will run", () => {
    const body = `set -e\necho ${"x".repeat(300)}\ngit push origin main`;
    const steps = [step("Test", "done"), { ...step("Push", "pending"), detail: "set -e", full: body }, step("Check", "pending")];
    const edit = { ...blankStep("edit"), edits: [{ path: "a.txt", find: "old", replace: "new", replace_all: false }] };
    const waiting = run({ status: "waiting", steps, spec: { steps: [blankStep(), blankStep(), edit] } });
    assert.equal(approvalDetail(waiting, 0), "");
    assert.equal(approvalDetail(waiting, 1), body);
    assert.equal(approvalDetail(waiting, 2), "a.txt\n- old\n+ new");
    const one = { ...waiting, asking_step: true };
    assert.equal(approvalDetail(one, 1), body);
    assert.equal(approvalDetail(one, 2), "");
    assert.equal(runHeadline(one), "Waiting for your approval of Push");
    assert.equal(approvalDetail({ ...waiting, status: "running" }, 1), "");
    assert.ok(declinedPartway(run({ status: "declined" })));
    assert.ok(!declinedPartway(run({ status: "declined", steps: [step("A", "pending")] })));
  });

  it("is a captain tool and keeps a quiet routine visible", () => {
    assert.ok(captainCanUseTool("run_macro") && captainCanUseTool("propose_macro"));
    assert.ok(!teammateCanUseTool("builder", "run_macro"));
    const rows: ChatMessage[] = [{ role: "user", content: "x", author_kind: "routine" }, ...tool("run_macro", STARTED), { role: "assistant", content: "NOTHING_TO_REPORT" }];
    assert.equal(quietTurn(rows, 0), false);
  });
});

describe("macro runs", () => {
  it("describes progress and failure", () => {
    assert.deepEqual(runProgress(run()), { done: 1, total: 3, at: 1 });
    assert.equal(runHeadline(run(), 4000), "Step 2 of 3 · 3.0s");
    const failed = run({ status: "failed", steps: [step("Test", "done"), step("Push", "failed")], ended_at: 2000 });
    assert.equal(runHeadline(failed), "Failed at Push");
    assert.equal(alreadyDone(failed), "Already done: Test.");
    assert.equal(alreadyDone(run({ steps: [step("Test", "failed")] })), "No steps were completed.");
    assert.ok(needsAction(failed) && canResume(failed));
    assert.ok(!needsAction({ ...failed, resolution: "retried" }) && !canResume({ ...failed, resolution: "builder" }));
    assert.ok(!needsAction(run({ status: "stopped" })) && canResume(run({ status: "stopped" })));
    assert.equal(stepAside(step("a", "done", { output: "one\ntwo\n" })), "two");
    assert.equal(stepAside(step("a", "skipped", { output: "Skipped: the working tree is clean." })), "the working tree is clean.");
    assert.equal(formatTook(175_000), "2m 55s");
    assert.equal(formatTokens(3100), "3.1k tokens");
  });

  it("picks how much of a run to show", () => {
    const seen = { toggled: null, watched: true, folded: true };
    const old = { ...seen, watched: false };
    assert.equal(runView(run(), old), "compact");
    assert.equal(runView(run(), { ...seen, toggled: true }), "full");
    assert.equal(runView(run({ status: "waiting" }), { ...seen, toggled: false }), "full");
    assert.equal(runView(run({ status: "done" }), seen), "compact");
    assert.equal(runView(run({ status: "done" }), old), "folded");
    assert.equal(runView(run({ status: "done" }), { ...old, folded: false }), "full");
    assert.equal(runView(run({ status: "done" }), { ...old, folded: false, toggled: false }), "folded");
    assert.equal(runView(run({ status: "failed" }), { ...old, toggled: false }), "compact");
    assert.equal(runView(run({ status: "failed", resolution: "retried" }), old), "folded");
  });

  it("focuses on the current step", () => {
    const at = (patch: Partial<MacroStepRun>) => runFocus(run({ steps: [step("Test", "done"), step("Push", "running", { started_at: 50, ...patch })] }));
    assert.deepEqual(at({ output: "one\ntwo\n----\n" }), { index: 1, status: "running", title: "Push", retry: "", line: "two", tone: "code", since: 50 });
    assert.equal(at({}).line, "cmd");
    assert.equal(at({ type: "ai" }).line, "Asking the model…");
    assert.equal(at({ attempts: 3 }).retry, "Attempt 3");
    const waiting = at({ attempts: 2, output: "x", error: "Exit 1.\nTrying again in 5s." });
    assert.deepEqual([waiting.retry, waiting.line, waiting.tone], ["Retrying", "Exit 1. Trying again in 5s.", "warn"]);
    const gap = runFocus(run({ steps: [step("Test", "done"), step("Push", "pending")] }));
    assert.deepEqual([gap.title, gap.status, gap.since, gap.line], ["Push", "running", 0, "cmd"]);
    assert.equal(runFocus(run({ steps: [step("Test", "done")] })).title, "Finishing up…");
    assert.equal(liveLine("\u001b[32mok\u001b[0m 1\r2 done\r\n"), "2 done");
    assert.equal(liveLine(""), "");
  });

  it("focuses on the outcome of an ended run", () => {
    const done = runFocus(run({ status: "done", steps: [step("Test", "done", { output: "passed" }), step("Push", "skipped")] }));
    assert.deepEqual([done.index, done.title, done.line], [0, "Test", "passed"]);
    assert.equal(runFocus(run({ status: "done", steps: [step("A", "done", { type: "ai", output: "Sum\nmore" })] })).line, "Sum");
    assert.equal(runFocus(run({ status: "done", steps: [step("A", "skipped")] })).status, "skipped");
    const failed = runFocus(run({ status: "failed", steps: [step("A", "failed", { error: "boom" })] }));
    assert.deepEqual([failed.status, failed.line], ["failed", "boom"]);
    assert.equal(doneSoFar(run()), "Already done: Test.");
    assert.equal(doneSoFar(run({ steps: [1, 2, 3, 4].map((i) => step(`${i}`, "done")) })), "4 steps were completed.");
  });

  it("lays out the progress track", () => {
    const steps = [step("A", "done"), step("B", "pending"), step("C", "pending")];
    assert.deepEqual(trackStates(run({ steps })), ["done", "running", "pending"]);
    assert.deepEqual(trackStates(run({ status: "stopped", steps })), ["done", "pending", "pending"]);
    assert.deepEqual([1, 3, 7, 10, 14, 22, 40].map(trackFit), ["never", "always", "always", "md", "lg", "xl", "never"]);
  });

  it("merges live updates without reviving a finished run", () => {
    const board = readBoard([{ macros: [macro()], runs: [run()] }, { macros: [macro()], runs: [run({ id: "r2", started_at: 5000 })] }, null]);
    assert.equal(board.macros.length, 1);
    assert.equal(lastRun(board.runs, "m1")?.id, "r2");
    const ended = withRun(board.runs, run({ status: "done" }));
    assert.equal(withRun(ended, run()).find((r) => r.id === "r1")?.status, "done");
    assert.equal(withRun(ended, run({ id: "r3", started_at: 9000 }))[0].id, "r3");
  });

  it("groups by project and picks out one captain's macros", () => {
    const all = [macro({ id: "a", name: "Zed", created_by: "c1" }), macro({ id: "b", name: "Alpha", project: "/work/app/" }), macro({ id: "c", name: "Docs", project: "/work/docs" })];
    assert.deepEqual(groupMacros(all).map((g) => [g.name, g.macros.map((m) => m.id)]), [["app", ["b", "a"]], ["docs", ["c"]]]);
    assert.equal(groupMacros(all, "docs").length, 1);
    const mine = captainMacros({ macros: all, proposals: [proposal(), proposal({ id: "p2", status: "created" }), proposal({ id: "p3", captain_id: "c2" })] }, "c1");
    assert.deepEqual([mine.macros.map((m) => m.id), mine.proposals.map((p) => p.id)], [["a"], ["p1"]]);
  });

  it("has a settings tab in the System group", () => {
    assert.equal(SETTINGS_TABS.find((t) => t.id === "macros")?.group, "System");
  });
});

describe("macro editor", () => {
  it("checks drafts before saving", () => {
    assert.equal(draftProblem(macro()), null);
    assert.match(draftProblem(blankMacro("/w"))!.text, /name/);
    assert.deepEqual(draftProblem(macro({ steps: [macro().steps[0], blankStep("commit")] })), { text: "Step 2: enter a commit message.", step: 1 });
    assert.match(draftProblem(macro({ params: [{ ...blankParam(), name: "bad name" }] }))!.text, /valid/);
    assert.match(draftProblem(macro({ steps: [{ ...macro().steps[0], skip_if: "true", skip_var: "nope" }] }))!.text, /skip/);
  });

  it("knows which variables a step can read", () => {
    const draft = macro({ params: [{ ...blankParam(), name: "v" }], steps: [blankStep("ai"), blankStep("commit")] });
    assert.deepEqual(varsBefore(draft, 0), ["v"]);
    assert.deepEqual(varsBefore(draft, 1), ["v", "message"]);
    assert.deepEqual(templateParts("a {v} ${HOME}"), [{ text: "a ", variable: false }, { text: "{v}", variable: true }, { text: " ${HOME}", variable: false }]);
  });

  it("cleans drafts and reorders steps", () => {
    const clean = cleanDraft(macro({ name: " R ", params: [{ ...blankParam(), name: "{env}", type: "choice", choices: ["dev", "prod"], default: "gone" }, { ...blankParam(), name: "on", type: "bool" }], steps: [{ ...blankStep("commit"), safe_to_repeat: true, retries: 3 }] }));
    assert.equal(clean.name, "R");
    assert.deepEqual(clean.params.map((p) => [p.name, p.default]), [["env", "dev"], ["on", "false"]]);
    assert.equal(clean.steps[0].retries, 0);
    assert.deepEqual(moveItem([1, 2, 3], 0, 2), [2, 3, 1]);
    assert.deepEqual(moveItem([1, 2], 0, 5), [1, 2]);
    const edit = retypeStep({ ...blankStep(), timeout: 600, safe_to_repeat: true, retries: 2 }, "edit");
    assert.deepEqual([edit.timeout, edit.retries, edit.edits.length], [0, 0, 1]);
  });

  it("prepares run parameters", () => {
    const params = [{ ...blankParam(), name: "v" }, { ...blankParam(), name: "on", type: "bool" as const, default: "true" }];
    const values = startValues(params);
    assert.deepEqual(values, { v: "", on: "true" });
    assert.deepEqual(missingParams(params, values), ["v"]);
    assert.deepEqual(missingParams(params, { ...values, v: "1.0" }), []);
  });

  it("summarizes steps", () => {
    const e = { path: "a", find: "x", replace: "y", replace_all: false };
    assert.equal(stepDetail({ ...blankStep("edit"), edits: [e, { ...e, path: "b" }] }), "2 files: a, b");
    assert.deepEqual(stepNotes({ ...blankStep(), skip_if: "clean", retries: 2, output: "o" }), ["skipped if clean", "up to 3 tries", "→ {o}"]);
  });
});
