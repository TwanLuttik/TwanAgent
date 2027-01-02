import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/client/index.ts";
import { demoClient } from "../src/demo/backend.ts";
import { demoDoc } from "../src/demo/docs.ts";
import { docIndex, fileSize, folderOf, memberDocs } from "../src/lib/docs.ts";
import { reportLead } from "../src/lib/feed.ts";
import { docsIn, inline, markedPlain, parseDocument, parseMarkdown, rawSpans, unmark, type Block, type Span } from "../src/lib/markdown.ts";
import { chunk, columns, findAnchor, sourceChunks } from "../src/lib/reading.ts";
import { entriesFor, follow } from "../src/lib/stack.ts";
import * as norm from "../src/protocol/normalize.ts";
import { FakeGateway, memoryStore, random, until } from "./fake-gateway.ts";

const doc = (ref: string, id = ref, more: Partial<p.Doc> = {}): p.Doc => ({ id, ref, name: "x.md", ...more });
const linked = (spans: Span[]) => spans.filter((s) => s.doc).map((s) => `${s.text}>${s.doc!.id}`);
const spansIn = (blocks: Block[]): Span[] =>
  blocks.flatMap((b) => (b.t === "quote" ? spansIn(b.blocks) : b.t === "table" ? b.rows.flat(2) : "spans" in b ? b.spans : []));

test("docs are read tolerantly", () => {
  const m = norm.message({ id: "1", docs: [{ id: "a", ref: "docs/a.md#top", path: "docs/a.md", member_id: "w" }, { id: "b", ref: "docs/a.md#top" }, { id: "", ref: "x" }, { id: "c" }, 4] });
  assert.deepEqual(m.docs, [{ id: "a", ref: "docs/a.md#top", name: "a.md", path: "docs/a.md", member_id: "w" }]);
  assert.equal("docs" in norm.message({ id: "1", text: "a.md" }), false);
  const imgs = norm.message({ id: "1", images: [{ id: "i", file: true, doc_id: "d" }, { id: "j", doc_id: "d" }] }).images!;
  assert.deepEqual(imgs.map((i) => i.doc_id), ["d", undefined]);
  assert.equal(norm.memberDetail({ member: { id: "w" }, messages: [{ id: "1", docs: [{ id: "a", ref: "a.md", name: "a.md" }] }] }).messages[0].docs?.length, 1);
  assert.deepEqual(norm.docData({ id: "a", name: "a.md", text: "", bytes: 0 }), { id: "a", name: "a.md", text: "", bytes: 0 });
  assert.equal(norm.docData({ id: "a" }), null);
  assert.equal(norm.docData({ id: "a", text: "x", bytes: 9, truncated: true })?.truncated, true);
});

test("bare refs match whole tokens only", () => {
  const idx = docIndex([doc("a.md"), doc("docs/a.md"), doc("docs/a.md:12")])!;
  const hits = (t: string) => idx.find(t).map((h) => h.doc.ref);
  assert.deepEqual(hits("See a.md. Or (docs/a.md), \"a.md\" and docs/a.md:12!"), ["a.md", "docs/a.md", "a.md", "docs/a.md:12"]);
  assert.deepEqual(hits("data.md other/a.md a.mdx a.md.bak my-a.md a.md/x ./a.md"), []);
  assert.deepEqual(hits("_a.md_ ~~a.md~~ ...a.md"), ["a.md", "a.md", "a.md"]);
  assert.deepEqual(linked(rawSpans("x [it](a.md) `a.md` `cat a.md`\n```\na.md\n```", idx)), ["it>a.md", "a.md>a.md"]);
});

test("chat markdown links only vouched refs", () => {
  const idx = docIndex([doc("a.md:12", "1"), doc("b.md#top", "2"), doc("my notes.md", "3"), doc("__init__.md", "4"), doc("c.md", "5")]);
  assert.deepEqual(linked(inline("` a.md:12 ` [b](b.md#top) [n](<my notes.md> \"t\") __init__.md **c.md**", {}, idx)), ["a.md:12>1", "b>2", "n>3", "__init__.md>4", "c.md>5"]);
  assert.deepEqual(linked(inline("`cat c.md` [c.md](other.md) d.md https://e.com/c.md", {}, idx)), []);
  assert.deepEqual(linked(spansIn(parseMarkdown("```\nc.md\n```\n\n| x |\n|---|\n| c.md |\n\n> - c.md", idx))), ["c.md>5", "c.md>5"]);
  assert.deepEqual(parseMarkdown("# a\n\n- [x] b <br> ![i](u)", null), parseMarkdown("# a\n\n- [x] b <br> ![i](u)"));
});

test("flattened previews keep their links", () => {
  const idx = docIndex([doc("b.md", "2")])!;
  assert.deepEqual(linked(unmark(markedPlain("- see [the **plan**](b.md)", idx), idx)), ["the plan>2"]);
  const lead = reportLead(`- Read [the plan](b.md)\n- ${"more words ".repeat(40)}`, idx);
  assert.ok(lead.marked);
  assert.deepEqual(linked(unmark(lead.lead, idx)), ["the plan>2"]);
});

test("every form a host lists is tappable in each view", () => {
  const cases: [string, string][] = [
    ["Saved to scratch://abc-1/notes.md.", "scratch://abc-1/notes.md"],
    ["`scratch://abc-1/notes.md` and", "scratch://abc-1/notes.md"],
    ["[notes](scratch://n.md)", "scratch://n.md"],
    ["$SCRATCH/o.md", "$SCRATCH/o.md"],
    ["See file:///srv/app/f.md now", "file:///srv/app/f.md"],
    ["[f](file://docs/f.md#top)", "file://docs/f.md#top"],
    ["<file:///srv/app/f.md>", "file:///srv/app/f.md"],
    ["(docs/a.md:12:3), then", "docs/a.md:12:3"],
    ["`b.MD#L3-L9`", "b.MD#L3-L9"],
    ["**a.md:4–9**", "a.md:4–9"],
    ["[n](my%20notes.md?x=1)", "my%20notes.md?x=1"],
    ["[n](<my notes.md> 'Title')", "my notes.md"],
    ["[n](a(1).md (Title))", "a(1).md"],
    ["“a.md”,", "a.md"],
    ["_my_notes.md_", "my_notes.md"],
    ["__a.md__", "a.md"],
    ["~~see a.md~~", "a.md"],
    ["~~a.md is old~~", "a.md"],
    ["```a.md``` inline", "a.md"],
    ["1. ```sh\n   ls\n   ```\n2. a.md", "a.md"],
    ["~~~\n```\n~~~\na.md", "a.md"],
    ["```\nx\n``` not shut\n```\na.md", "a.md"],
    ["See [the plan][p]\n\n[p]: docs/p.md", "docs/p.md"],
  ];
  for (const [text, ref] of cases) {
    const idx = docIndex([doc(ref)])!;
    const views = { chat: spansIn(parseMarkdown(text, idx)), file: spansIn(parseDocument(text, idx)), preview: unmark(markedPlain(text, idx), idx), raw: rawSpans(text, idx) };
    for (const [view, spans] of Object.entries(views)) assert.ok(spans.some((s) => s.doc?.ref === ref), `${view}: ${text}`);
  }
  const idx = docIndex([doc("a.md", "1"), doc("a.md:2", "1")])!;
  assert.equal(docsIn("a.md and a.md:2", idx).length, 1);
  assert.deepEqual(linked(inline("[the plan][p]", {}, idx)), []);
  assert.equal(linked(spansIn(parseMarkdown("[the plan][p]\n\n[p]: a.md", idx)))[0], "the plan>1");
  const meta = parseDocument("---\nrelated: a.md\n---\nBody", idx)[0] as Extract<Block, { t: "meta" }>;
  assert.deepEqual(linked(meta.fields[0].spans!), ["a.md>1"]);
});

test("documents support the wider syntax", () => {
  const b = parseDocument("---\ntitle: \"Hi\"\ntags: [a, b]\n---\n<!-- gone\naway -->\n# Hello C#\n\nOne\ntwo <kbd>K</kbd> <b>x</b><br>y &amp; [r][ref] [ref][^n]\n\n[ref]: g.md\n[^n]: Foot\n\n- [ ] a\n- [x] b\n\n![Alt](https://e.com/i.png)\n\n> [!TIP]\n> ok\n\n| a | b |\n|:-|-:|\n| 1 | 2 |", docIndex([doc("g.md", "g")]));
  assert.deepEqual(b[0], { t: "meta", fields: [{ key: "title", value: "Hi" }, { key: "tags", value: "a, b" }], raw: "title: \"Hi\"\ntags: [a, b]" });
  assert.deepEqual(b[1], { t: "h", level: 1, spans: [{ text: "Hello C#" }], id: "hello-c" });
  const para = (b[2] as Extract<Block, { t: "p" }>).spans;
  assert.equal(para.map((s) => s.text).join(""), "One two K x\ny & r ref[1]");
  assert.deepEqual(linked(para), ["r>g", "ref>g"]);
  assert.deepEqual(b.flatMap((x) => (x.t === "li" && x.task !== undefined ? [x.task] : [])), [false, true]);
  assert.deepEqual(b.find((x) => x.t === "image"), { t: "image", alt: "Alt", src: "https://e.com/i.png" });
  assert.equal((b.find((x) => x.t === "quote") as any).alert, "tip");
  assert.deepEqual((b.find((x) => x.t === "table") as any).align, ["left", "right"]);
  assert.equal(parseDocument("---\n\nJust text\n\n---")[0].t, "hr");
  assert.equal(spansIn(parseDocument("Use Vec<String> and a < b"))[0].text, "Use Vec<String> and a < b");
});

test("long documents are cut into pieces", () => {
  const d = demoDoc("d5");
  const chunks = chunk(parseDocument(d.text));
  assert.ok(chunks.length > 50);
  assert.ok(findAnchor(chunks, "4.50.0") === -1 && findAnchor(chunks, "4500") > 0);
  assert.ok(chunk(parseDocument("```\n" + "line\n".repeat(2000) + "```")).length > 5);
  assert.ok(chunk(parseDocument("word ".repeat(10000))).length > 3);
  const src = sourceChunks("a\n".repeat(100));
  assert.equal(src[1].first, 41);
  assert.equal(columns([[[{ text: "a" }], [{ text: "b" }]]], 300).reduce((x, y) => x + y), 300);
  assert.equal(fileSize(1536), "1.5 KB");
  assert.equal(folderOf("docs/x/a.md"), "docs/x");
});

test("the cache stays small and forgets missing files", async () => {
  const c = new p.Docs({ burst: 100, every: 10, atOnce: 3 });
  const make = (text: string) => async () => ({ id: "a", name: "a", text, bytes: 1 });
  const first = await c.get("k", make("1"));
  assert.equal(await c.get("k", make("1")), first);
  await assert.rejects(c.get("k", () => Promise.reject(new p.RpcError("unavailable", "x"))));
  assert.equal(c.peek("k"), first);
  await assert.rejects(c.get("k", () => Promise.reject(new p.RpcError("not_found", "x"))));
  assert.equal(c.peek("k"), undefined);
  for (let i = 0; i < 30; i++) await c.get(`k${i}`, make("1"));
  assert.equal(c.peek("k0"), undefined);
  const late = c.get("late", make("1"));
  c.clear();
  await late;
  assert.equal(c.peek("late"), undefined);
});

test("reads stay inside the host's limits", async () => {
  const make = async () => ({ id: "a", name: "a", text: "1", bytes: 1 });
  const c = new p.Docs({ burst: 2, every: 60000, atOnce: 3 });
  const first = await c.get("k", make);
  await c.get("j", make);
  let asked = 0;
  assert.equal(await c.get("k", () => (asked++, make())), first, "a held copy stands in");
  assert.equal(asked, 0);

  const d = new p.Docs({ burst: 10, every: 10, atOnce: 3 });
  let now = 0;
  let most = 0;
  const slow = async () => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 10));
    now--;
    return make();
  };
  await Promise.all([1, 2, 3, 4, 5, 6].map((i) => d.get(`k${i}`, slow)));
  assert.equal(most, 3);
  const refuse = () => (asked++, Promise.reject(new p.RpcError("rate_limited", "busy")));
  await assert.rejects(d.get("new", refuse), { code: "rate_limited" });
  assert.equal(asked, 2, "one retry, no loop");
  assert.ok(await d.get("k1", refuse));
});

test("captain.doc goes to the captain's host, relayed too", async (t) => {
  const d = await new FakeGateway("d").listen();
  const s = await new FakeGateway("s", "server").listen();
  await s.stop();
  d.others = [{ ...s.host, relay: true }];
  const cap = norm.captain({ id: "remote" });
  d.handler = (c) =>
    c.method === "captains.list" ? { captains: c.host ? [cap] : [] }
    : c.method === "captain.open" ? { captain: cap, messages: [], reset: true, cursor: 1 }
    : c.method === "captain.doc" ? { id: c.params.doc_id, name: "a.md", text: "# A", bytes: 3 } : {};
  const { creds, session } = await p.pair(d.link(), { random, name: "Phone", platform: "ios" });
  const m = new p.Manager({ creds, store: memoryStore(), random, timing: { backoffMin: 20, backoffMax: 60, relayRetry: 80, ping: 60000 }, initial: session });
  t.after(async () => {
    m.stop();
    await d.stop();
  });
  m.start();
  await until(() => m.getState().captains.length === 1);
  m.open("s", "remote");
  const ref = { id: "opaque", name: "a.md", path: "docs/a.md", member_id: "w" };
  assert.equal((await m.doc(ref)).text, "# A");
  const call = d.calls.find((c) => c.method === "captain.doc")!;
  assert.equal(call.host, "s");
  assert.deepEqual(call.params, { captain_id: "remote", doc_id: "opaque", member_id: "w" });
  assert.equal(m.heldDoc(ref)?.text, "# A");
  await m.leave();
  assert.equal(m.heldDoc(ref), undefined);
});

test("opening a document keeps the chat underneath", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  c.start();
  await until(() => c.getState().captains.some((r) => r.captain.id === "mira"));
  const target = c.getState().captains.find((r) => r.captain.id === "mira")!;
  const stack = entriesFor({ k: "captain", target, member: "scout", doc: { doc: { id: "d1", name: "design.md" } } });
  follow(c, stack[2]);
  await until(() => c.getState().chat?.phase === "live" && c.getState().member?.detail);
  const before = c.getState();
  follow(c, stack[3]);
  assert.equal(c.getState().chat, before.chat);
  assert.equal(c.getState().member, before.member);
  const refs = memberDocs("scout", before.member!.detail!.messages, before.chat!.chat!.messages);
  assert.ok(refs.some((r) => r.ref === "tester-feedback.md"));
  assert.ok((await c.doc(refs[0])).text);
});
