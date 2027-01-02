import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainActivityLabel, channelItems, statusFromPost, withLiveTeam } from "../captain.ts";
import {
  CAPTAIN_TEMPLATES,
  EMPTY_OVERVIEW,
  captainBadge,
  captainWorking,
  commandLines,
  emptySettings,
  movedCaptains,
  readSettings,
  readTrigger,
  savingsPreset,
  settingsPatch,
  triggerLabel,
  withRoleModel,
  writeTrigger,
  type StoredCaptain,
} from "../captain-settings.ts";

const ada: StoredCaptain = {
  id: "a",
  name: "Ada",
  home: "/repo",
  avatar: "wave",
  color: "blue",
  seed: 1,
  settings: emptySettings(),
  remote: false,
  created_at: 0,
  busy: false,
  needs_you: false,
  activity: 0,
  seen: 0,
};
const view = (patch: Partial<StoredCaptain>) => ({ ...EMPTY_OVERVIEW, captains: [{ ...ada, ...patch }] });

describe("captain settings", () => {
  it("sends only changed settings", () => {
    const before = readSettings({ job: "Lead", ...({ last_model: "x" } as object) });
    assert.equal("last_model" in before, false);
    assert.deepEqual(settingsPatch(before, { ...before, muted: true }), { muted: true });
    assert.deepEqual(commandLines(" cargo test \n\ncargo test\nls"), ["cargo test", "ls"]);
  });

  it("tracks team settings", () => {
    const pick = { model: "grok-5", effort: "low", context_window: 200000 };
    const plain = readSettings({});
    const roles = withRoleModel(undefined, "scout", pick);
    assert.deepEqual(settingsPatch(plain, { ...plain, role_models: roles, max_members: 4 }), { role_models: { scout: pick }, max_members: 4 });
    assert.deepEqual(settingsPatch(plain, { ...plain, role_models: withRoleModel(roles, "scout", null), max_members: null }), {});
    const set = readSettings({ role_models: roles, max_members: 4 });
    assert.deepEqual(settingsPatch(set, { ...set, role_models: withRoleModel(roles, "scout", null), max_members: null }), { role_models: {}, max_members: null });
    assert.deepEqual(withRoleModel(undefined, "wake", { model: "", effort: "low", context_window: 9 }), { wake: { model: "", effort: "low", context_window: null } });
  });

  it("fills only unset settings with the savings preset", () => {
    const levels = ["xhigh", "high", "medium", "low"];
    const mine = { model: "m1", effort: "high", context_window: null };
    const before = readSettings({ role_models: { scout: mine } });
    const patch = savingsPreset(before, "grok-4.6", "high", levels);
    const only = (effort: string) => ({ model: "", effort, context_window: null });
    assert.deepEqual(patch, { member_fold: true, role_models: { scout: mine, tester: only("medium"), small: only("low") } });
    assert.deepEqual(savingsPreset({ ...before, ...patch }, "grok-4.6", "high", levels), {});
    assert.deepEqual(savingsPreset(readSettings({}), "MiniMax-M3", "high", levels), { member_fold: true });
    assert.deepEqual(savingsPreset(readSettings({}), "grok-4.6", "low", levels), { member_fold: true });
    assert.equal(savingsPreset(readSettings({ keep_small_effort: true }), "grok-4.6", "high", levels).role_models?.small, undefined);
    const on = readSettings({ member_fold: true });
    assert.deepEqual(settingsPatch(on, { ...on, member_fold: false }), { member_fold: false });
    assert.deepEqual(settingsPatch(readSettings({}), { ...readSettings({}), member_fold: false }), {});
  });

  it("round-trips every trigger", () => {
    for (const trigger of ["every 30m", "every 2h", "daily 09:00", "weekdays 08:15", "weekly fri 17:00", "ci_failed", "new_pr"]) {
      assert.equal(writeTrigger(readTrigger(trigger)), trigger);
    }
    for (const template of CAPTAIN_TEMPLATES) {
      if (template.routine) assert.equal(writeTrigger(readTrigger(template.routine.trigger)), template.routine.trigger);
    }
    assert.equal(triggerLabel("every 1h"), "Every hour");
    assert.equal(triggerLabel("weekly mon 09:00"), "Mondays at 09:00");
  });

  it("keeps the review choice in the leaner feature lead job", () => {
    const job = CAPTAIN_TEMPLATES.find((template) => template.id === "lead")!.job;
    assert.match(job, /single pass with light checks.*a review after testing for large or risky features/);
    assert.match(job, /Let me pick which review findings to fix, then send those to a builder\./);
  });

  it("ranks attention over work over news", () => {
    assert.equal(captainBadge(view({}), "a"), "");
    assert.equal(captainBadge(view({ activity: 2, seen: 1 }), "a"), "unread");
    assert.equal(captainBadge(view({ busy: true, activity: 2 }), "a"), "working");
    assert.equal(captainBadge(view({ busy: true, needs_you: true }), "a"), "needs you");
    assert.equal(captainWorking(view({ busy: true }), "a"), true);
    assert.equal(movedCaptains(view({ seen: 0 }), view({ seen: 3 })).length, 0);
    assert.equal(movedCaptains(view({}), view({ busy: true })).length, 1);
  });
});

describe("automatic captain turns", () => {
  const wake = { role: "user" as const, content: "[Automatic]\n\nScout has finished.", author_kind: "wake", author_name: "Scout" };
  const routine = { role: "user" as const, content: "[Scheduled]\n\nRoutine \"Check\": look", author_kind: "routine", author_name: "Check" };

  it("hides instructions and quiet runs", () => {
    assert.deepEqual(
      channelItems([
        wake,
        { role: "assistant", content: "All good." },
        routine,
        { role: "assistant", content: "`NO_UPDATE`" },
        routine,
        { role: "assistant", content: "Tests broke." },
      ]),
      [
        { kind: "captain", text: "All good.", options: [] },
        { kind: "note", name: "Check", text: "Routine: Check" },
        { kind: "captain", text: "Tests broke.", options: [] },
      ],
    );
  });

  it("shows handoffs and their reports", () => {
    const items = channelItems([
      { role: "user", content: "[Handoff]\n\nLook at CI", author_kind: "handoff", author_name: "Bea", author_id: "b" },
      { ...wake, content: "[Automatic]\n\nScout has finished.\n\nBea finished the work you handled".replace("handled", "handed over: Fixed.") },
    ]);
    assert.deepEqual(items, [
      { kind: "handoff", id: "b", name: "Bea", text: "Look at CI" },
      { kind: "handoff", id: "", name: "Bea", text: "Fixed." },
    ]);
  });

  it("says the captain is typing while a reply is on its way", () => {
    assert.equal(captainActivityLabel("Ada", "Thinking"), "Ada is thinking");
    assert.equal(captainActivityLabel("Ada", "Thinking", true), "Ada is typing");
    assert.equal(captainActivityLabel("Ada", "Reading a.ts", true), "Reading a.ts");
  });

  it("reads member status from the start of long reports", () => {
    assert.equal(statusFromPost("Couldn't continue: timeout"), "stopped");
    assert.equal(statusFromPost(`Done. The server stopped and needs approval. ${"x".repeat(300)}`), "done");
    const team = withLiveTeam([], [{ id: "m", name: "Bo", role: "builder", status: "Editing", started_at: 0 }], new Set(["m"]));
    assert.equal(team[0]?.status, "needs you");
    assert.equal(team[0]?.role, "builder");
  });
});
