import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { childStatus } from "../captain-children.ts";
import { readCaptain, type CaptainOverview, type StoredCaptain } from "../captain-settings.ts";
import { shareFeed, shareList, shareMap, shareOverview, shareRows } from "../captain-share.ts";
import { captainMotion, sidebarBoard, sidebarCaptainBadge } from "../captain-sidebar.ts";
import type { Feed } from "../captain-timeline.ts";
import { sameData } from "../keep-same.ts";

const captain = (id: string, extra: Record<string, unknown> = {}) =>
  readCaptain({ id, name: id, activity: 0, seen: 0, busy: false, needs_you: false, ...extra } as StoredCaptain);
const member = (id: string, captain_id: string, status = "Reading") => ({ id, captain_id, name: id, role: "builder", status, started_at: 1 });
const approval = (id: string, captain_id: string) => ({ id, captain_id, member_id: "m", who: "Scout", action: "push", created_at: 1 });
const view = (): CaptainOverview => ({
  loaded: true,
  captains: [captain("a"), captain("b", { child: { parent_captain_id: "a", phase: "active" } }), captain("c", { activity: 2 })],
  approvals: [approval("p", "b")],
  members: [member("m1", "a"), member("m2", "a"), member("m3", "b")],
});
const copy = <T>(value: T): T => structuredClone(value);
const byId = (row: { id: string }) => row.id;

describe("structural sharing", () => {
  it("keeps unchanged rows and the whole list when nothing changed", () => {
    const prev = [{ id: "a", n: 1 }, { id: "b", n: 1 }];
    assert.equal(shareRows(prev, copy(prev), byId), prev);
    assert.equal(shareList(prev, copy(prev)), prev);
    const next = shareRows(prev, [{ id: "b", n: 1 }, { id: "a", n: 2 }], byId);
    assert.equal(next[0], prev[1]);
    assert.deepEqual(next[1], { id: "a", n: 2 });
    assert.deepEqual(shareRows(prev, [copy(prev[0]!)], byId), [prev[0]]);
  });

  it("keeps map values and notices removed keys", () => {
    const prev = new Map([["a", { n: 1 }], ["b", { n: 2 }]]);
    assert.equal(shareMap(prev, copy(prev)), prev);
    const next = shareMap(prev, new Map([["a", { n: 1 }]]));
    assert.notEqual(next, prev);
    assert.equal(next.get("a"), prev.get("a"));
    assert.equal(next.size, 1);
  });

  it("shares overview rows but hands out a new captain list", () => {
    const prev = view();
    const next = shareOverview(prev, copy(prev));
    assert.notEqual(next.captains, prev.captains);
    assert.equal(next.captains[0], prev.captains[0]);
    assert.equal(next.members, prev.members);
    assert.equal(next.approvals, prev.approvals);
  });

  it("shares unchanged runs inside a changed team card", () => {
    const prev = { items: [{ kind: "team", key: "t", runs: [{ key: "1", s: "a" }, { key: "2", s: "a" }] }], trailing: null, replies: [], asking: false } as unknown as Feed;
    assert.equal(shareFeed(prev, copy(prev)), prev);
    const fresh = copy(prev) as unknown as { items: { runs: { s: string }[] }[] };
    fresh.items[0]!.runs[1]!.s = "b";
    const next = shareFeed(prev, fresh as unknown as Feed) as unknown as typeof fresh;
    assert.equal(next.items[0]!.runs[0], (prev as unknown as typeof fresh).items[0]!.runs[0]);
    assert.equal(next.items[0]!.runs[1]!.s, "b");
  });
});

describe("sidebar board", () => {
  it("answers like the full overview", () => {
    const full = view();
    const slim = sidebarBoard(full);
    const flags = { running: false, current: false, asking: false };
    for (const row of full.captains) {
      assert.equal(sidebarCaptainBadge(slim, row.id, flags), sidebarCaptainBadge(full, row.id, flags));
      assert.deepEqual(captainMotion(slim, row.id, false), captainMotion(full, row.id, false));
      assert.equal(childStatus(slim, row), childStatus(full, row));
    }
  });

  it("ignores a member's next step but not its end", () => {
    const full = view();
    const moved = { ...full, members: full.members.map((row) => ({ ...row, status: "Writing" })) };
    assert.ok(sameData(sidebarBoard(full), sidebarBoard(moved)));
    assert.ok(!sameData(sidebarBoard(full), sidebarBoard({ ...full, members: [] })));
  });
});
