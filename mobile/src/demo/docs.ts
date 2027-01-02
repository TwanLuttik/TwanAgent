// Markdown files in the demo workspace.
import { IDLE } from "../client/chat-state.ts";
import { RpcError } from "../protocol/connection.ts";
import type { Card, Doc, DocData, Member, Message } from "../protocol/types.ts";
import { demoId, demoRun, plainFeed, type DemoCaptain } from "./fixtures.ts";

export type DemoDocs = "normal" | "cards";

const F = "```";
const GUIDE = `---
title: Offline sync
status: In review
owner: Mobile team
---

<!-- Drafted for the design review. -->

# Offline sync

Edits made without a connection are kept on the device and sent once it's back online. This page covers **what is stored**, *how conflicts resolve*, and the [rollout plan][rollout].

> [!NOTE]
> Sync is behind the \`offline_sync\` flag until the beta ends.

## Before launch

- [x] Store pending edits in SQLite
- [x] Replay the queue after reconnecting
- [ ] Show a conflict badge on shared notes
- [ ] Measure battery use over a full day

## How it works

1. Every edit lands in the local queue first.
2. The queue drains in order, oldest edit first.
   - Failed edits retry with backoff.
   - After five tries the edit is parked.
3. The server answers with the merged record.

| Record | Strategy | Keeps history | Max size | Retries |
|:--|:--|:--|--:|--:|
| Note | Field merge | Yes | 512 KB | 5 |
| Folder | Last write wins | No | 4 KB | 5 |
| Attachment | Upload once | No | 25 MB | 3 |

${F}ts
export async function drain(queue: Queue, api: Api) {
  for (const edit of await queue.pending()) await api.push(edit, { base: edit.version, idempotencyKey: edit.id });
}
${F}

![Diagram of the sync queue](images/queue.png)

Press <kbd>⌘</kbd> <kbd>R</kbd> to force a sync. Known gaps are listed in docs/sync/limits.md, and the full history is in [the changelog](../../CHANGELOG.md).

> Local data is the source of truth until the server confirms it.

Jump back to [the checklist](#before-launch).

[rollout]: rollout.md#phases
`;

const ROLLOUT = `# Rollout plan

We ship offline sync in three phases. See [the design](design.md) for background.

## Phases

| Phase | Audience | Share |
|---|---|--:|
| Internal | Staff | 1% |
| Beta | Opt-in testers | 10% |
| General | Everyone | 100% |

> [!WARNING]
> Pause the rollout if parked edits pass **0.5%** of all writes.

### Rollback

Turn off \`offline_sync\`. Queued edits stay on the device and drain when it returns.
`;

const LIMITS = `# Known limits

- Attachments over 25 MB wait for Wi-Fi.
- Shared notes edited by three or more people at once can show duplicates.
- The queue holds at most 10,000 edits.

Back to [the design](design.md).
`;

const BRIEF = `# What testers told us

Testers on trains and planes lost edits twice last month.

1. Never lose a note.
2. Make it obvious when something hasn't synced.
3. Don't drain the battery.
`;

const NOTES = `# Review notes

- The retry budget looks generous. Consider three tries.
- \`drain()\` should stop when the app goes to the background.
`;

const SEARCH = `# Search API

Find records across a workspace with one request.

## Query

${F}sh
curl "https://api.example.com/search?q=invoice"
${F}

| Parameter | Type | Meaning |
|---|---|---|
| \`q\` | string | What to look for |
| \`limit\` | number | Results per page, up to 100 |

See [query syntax](query.md) for filters.
`;

function changelog(): string {
  const out = ["# Changelog\n"];
  let size = 0;
  for (let v = 1400; size < 262000 && v > 0; v--) {
    const part = `## 4.${Math.floor(v / 10)}.${v % 10}\n\n- Faster startup on large workspaces, about ${5 + (v % 20)}% on average.\n- Fixed a crash when pasting tables into a shared note.\n- Search now matches words inside \`code\` spans and file names.\n- Improved contrast of secondary labels in dark mode.\n\n`;
    out.push(part);
    size += part.length;
  }
  return out.join("");
}

type File = { path?: string; name?: string; text: () => string; ago: number; bytes?: number; fail?: "not_found" | "unavailable" | "hang" };
const FILES: Record<string, File> = {
  d1: { path: "docs/sync/design.md", text: () => GUIDE, ago: 12 },
  d2: { path: "docs/sync/rollout.md", text: () => ROLLOUT, ago: 40 },
  d3: { path: "docs/sync/limits.md", text: () => LIMITS, ago: 180 },
  d4: { name: "tester-feedback.md", text: () => BRIEF, ago: 90 },
  d5: { path: "CHANGELOG.md", text: changelog, ago: 1500, bytes: 1_480_000 },
  d6: { name: "review-notes.md", text: () => NOTES, ago: 20 },
  d7: { path: "docs/sync/faq.md", text: () => "", ago: 300 },
  d8: { path: "docs/sync/old-plan.md", text: () => "", ago: 0, fail: "not_found" },
  d9: { path: "docs/search/index.md", text: () => SEARCH, ago: 100 },
  d10: { path: "docs/search/query.md", text: () => "# Query syntax\n\nCombine terms with `AND` and `OR`.\n\n- `type:invoice` filters by kind\n- `\"exact phrase\"` matches in order\n\nBack to [the overview](index.md).\n", ago: 100 },
  dslow: { path: "docs/sync/design.md", text: () => "", ago: 0, fail: "hang" },
};

const nameOf = (f: File) => f.name ?? f.path!.split("/").pop()!;
export const demoDocRef = (id: string, ref: string, member_id?: string): Doc => {
  const f = FILES[id];
  return { id, ref, name: nameOf(f), ...(f.path ? { path: f.path } : {}), ...(member_id ? { member_id } : {}) };
};

const INSIDE: Record<string, [string, string][]> = {
  d1: [["d2", "rollout.md#phases"], ["d3", "docs/sync/limits.md"], ["d5", "../../CHANGELOG.md"]],
  d2: [["d1", "design.md"]],
  d3: [["d1", "design.md"]],
  d9: [["d10", "query.md"]],
  d10: [["d9", "index.md"]],
};

export const demoDocHangs = (id: string) => FILES[id]?.fail === "hang";

let born = 0;
export function demoDoc(id: string, memberId?: string): DocData {
  const f = FILES[id];
  if (!f || f.fail === "not_found") throw new RpcError("not_found", "No such file.");
  if (f.fail) throw new RpcError("unavailable", "The file couldn't be read.");
  born ||= Date.now();
  const text = f.text();
  const docs = (INSIDE[id] ?? []).map(([d, ref]) => demoDocRef(d, ref, memberId));
  return { id, name: nameOf(f), ...(f.path ? { path: f.path } : {}), text, bytes: f.bytes ?? text.length, modified_at: born - f.ago * 60000, ...(f.bytes ? { truncated: true as const } : {}), ...(docs.length ? { docs } : {}) };
}

/** Lets the changed files of other demo captains open too. */
export function withDemoDocs(all: DemoCaptain[], mode: DemoDocs = "normal"): DemoCaptain[] {
  for (const c of all)
    for (const m of c.messages) {
      if (m.feed?.kind !== "team") continue;
      const docs = m.feed.runs.flatMap((r) => r.work.paths).flatMap((p) => Object.keys(FILES).filter((id) => FILES[id].path === p && !FILES[id].fail).map((id) => demoDocRef(id, p)));
      if (docs.length) m.docs = docs;
    }
  return [...all, docsCaptain(Date.now(), mode)];
}

/** A captain whose chat is full of documents. */
export function docsCaptain(now: number, mode: DemoDocs = "normal"): DemoCaptain {
  const ago = (m: number) => now - m * 60000;
  const msg = (role: Message["role"], text: string, m: number, extra: Partial<Message> = {}): Message => ({ id: demoId(), role, author: role === "user" ? "You" : "Mira", text, at: ago(m), feed: plainFeed(role), ...extra });
  const card = (kind: string, title: string, data: object): Card => ({ kind, title, data: { kind, title, ...data } });
  const cardMsg = (m: number, c: Card, docs: Doc[]) => msg("captain", "", m, { card: c, feed: { kind: "card" }, docs });
  const scout: Member = { id: "scout", name: "Researcher", role: "scout", status: "done", goal: "Read tester-feedback.md and draft the design in `docs/sync/design.md`.", activity: "Drafted the design", started_at: ago(25), ended_at: ago(16) };
  const design = demoDocRef("d1", "docs/sync/design.md");
  const notes = demoDocRef("d6", "scratch://review-notes.md", "scout");

  const ask = msg("user", "Turn this feedback into a sync design.", 26, { images: [{ id: "att1", name: "tester-feedback.md", width: 0, height: 0, file: true, doc_id: "d4" }] });
  const run = demoRun(scout, {
    outcome: "done",
    report: "The design is drafted in `docs/sync/design.md`. I left open questions in [my review notes](scratch://review-notes.md).",
    notes: [{ from: "Mira", text: "Keep the phases in docs/sync/rollout.md." }],
    work: { steps: 18, files: 3, additions: 214, deletions: 9, paths: ["docs/sync/design.md", "docs/sync/rollout.md", "src/sync/flags.ts"], checks: [] },
  });
  const team = msg("member", run.report, 25, { author: scout.name, feed: { kind: "team", runs: [run] }, docs: [demoDocRef("d4", "tester-feedback.md"), design, notes, demoDocRef("d2", "docs/sync/rollout.md")] });
  const findings = cardMsg(18, card("findings", "Gaps in the docs", {
    action: "Fix",
    after: "open",
    findings: [
      { title: "Rollback skips parked edits", severity: "high", detail: "The plan doesn't say what happens to them.", path: "docs/sync/rollout.md:14" },
      { title: "FAQ page is still empty", severity: "medium", path: "docs/sync/faq.md" },
      { title: "Retry limit differs in code", severity: "low", path: "src/sync/queue.ts:52" },
    ],
  }), [demoDocRef("d2", "docs/sync/rollout.md:14"), demoDocRef("d7", "docs/sync/faq.md")]);
  const reply = msg("captain", "The [offline sync design](docs/sync/design.md) is ready for review. Edge cases are in docs/sync/limits.md, and the queue itself lives in `src/sync/queue.ts`.", 12, { docs: [design, demoDocRef("d3", "docs/sync/limits.md")] });
  const files = cardMsg(12, card("files", "Worth reading", { files: [{ path: "docs/sync/design.md", note: "Start here" }, { path: "src/sync/queue.ts" }] }), [design]);
  const child = msg("captain", "", 16, { author: "Conflict UI", feed: { kind: "child", id: "", task: "Design the conflict badge.", summary: "The conflict badge is sketched. I added it to [the launch checklist](docs/sync/design.md#before-launch).", phase: "done" }, docs: [demoDocRef("d1", "docs/sync/design.md#before-launch")] });

  const messages = mode === "cards" ? [ask, team, reply, files, child, findings] : [findings, child, ask, team, reply, files];
  return {
    host: "desk",
    captain: { id: "mira", name: "Mira", project: "Atlas", avatar: "", color: "#c06cf0", seed: 77, status: "idle", status_text: "", preview: "The offline sync design is ready for review.", updated_at: ago(12), unread: false, approvals: 0, members_active: 0 },
    messages,
    base: 0,
    live: IDLE,
    members: [scout],
    plan: null,
    approvals: [],
    choice: null,
    logs: { scout: [{ id: "s1", role: "member", author: scout.name, text: "Wrote `docs/sync/design.md` and left [review notes](scratch://review-notes.md).", at: ago(16), tools: [{ name: "write_file", label: "Wrote design.md", status: "done" }], docs: [design, notes] }] },
  };
}
