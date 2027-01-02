import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applySpokenFormatting, cleanDictation, contextTerms, recognitionHints, removeFillers } from "../src/dictation/cleanup.ts";
import { Dictation } from "../src/dictation/controller.ts";
import type { ListenEvents, Permission, SpeechEngine } from "../src/dictation/engine.ts";
import { chooseLocale, languageList, matchLocale, parsePrefs, pickLocale, quickLocales, shortName } from "../src/dictation/languages.ts";
import { iosDb, LevelMeter } from "../src/dictation/level.ts";
import { clockLabel, insertTranscript, previewTail, Transcript } from "../src/dictation/text.ts";

const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function rig(opts: { access?: Permission; max?: number } = {}) {
  const drafts = new Map<string, string>();
  const sent: string[] = [];
  const runs: { ev: ListenEvents; locale: string; stopped: boolean; cancelled: boolean }[] = [];
  const world = { open: "a" };
  const engine: SpeechEngine = {
    permission: async () => opts.access ?? { granted: true, asked: false },
    locales: async () => ["en-US", "nl-NL"],
    listen(o, ev) {
      const r = { ev, locale: o.locale, stopped: false, cancelled: false };
      runs.push(r);
      return { stop: () => void (r.stopped = true), cancel: () => void (r.cancelled = true) };
    },
  };
  const make = (owner: string) =>
    new Dictation(owner, engine, {
      setup: async () => ({ locale: "en-US", hints: [], clean: (t, language) => cleanDictation(t, { language, techWords: true, spokenFormatting: true }) }),
      draft: (o) => drafts.get(o) ?? "",
      setDraft: (o, t) => void drafts.set(o, t),
      canSend: (o) => world.open === o,
      send: (t) => void sent.push(`${owner}:${t}`),
      level: () => {},
    }, { hold: 30, max: opts.max ?? 5000, start: 200, finish: 60, quick: 20 });
  const d = make("a");
  const last = () => runs[runs.length - 1];
  const say = (t: string) => last().ev.heard({ settled: "", pending: t });
  const begin = async (at?: { start: number; end: number }) => {
    await d.start(at);
    last().ev.started(true);
  };
  return { d, make, drafts, sent, runs, world, last, say, begin };
}

test("finishing puts the words at the cursor", async () => {
  const r = rig();
  r.drafts.set("a", "Please now");
  await r.begin({ start: 6, end: 6 });
  r.say("push to github");
  assert.equal(r.d.getState().preview.pending, "push to github");
  r.d.finish();
  assert.equal(r.d.getState().phase, "finishing");
  assert.ok(r.last().stopped);
  r.last().ev.ended();
  assert.equal(r.drafts.get("a"), "Please push to GitHub now");
  assert.equal(r.d.getState().phase, "idle");
  assert.deepEqual(r.sent, []);
});

test("finish and send sends only a real, confirmed transcript", async () => {
  const r = rig();
  await r.begin();
  r.say("hello");
  r.d.finish(true);
  r.last().ev.ended();
  assert.deepEqual(r.sent, ["a:hello "]);
  assert.equal(r.drafts.get("a"), "");

  r.drafts.set("a", "existing");
  await r.begin();
  r.d.finish(true);
  r.last().ev.ended("silence");
  assert.equal(r.d.getState().problem?.error, "silence");
  assert.equal(r.drafts.get("a"), "existing");

  await r.begin();
  r.say("words");
  r.d.finish(true);
  r.last().ev.ended("network");
  assert.equal(r.d.getState().problem?.kept, true);
  assert.match(r.drafts.get("a")!, /existing words/);

  await r.begin();
  r.say("late");
  r.d.finish(true);
  await wait(100);
  assert.ok(r.last().cancelled);
  assert.match(r.drafts.get("a")!, /late/);
  assert.equal(r.sent.length, 1);
});

test("words never reach another captain", async () => {
  const r = rig();
  await r.begin();
  r.say("for a");
  r.d.finish(true);
  r.world.open = "b";
  r.last().ev.ended();
  assert.deepEqual(r.sent, []);
  assert.equal(r.drafts.get("a"), "for a ");

  await r.begin();
  const old = r.last();
  r.say("more");
  const b = r.make("b");
  await b.start();
  assert.ok(old.cancelled);
  old.ev.heard({ settled: "stray", pending: "" });
  old.ev.ended();
  assert.equal(r.drafts.get("a"), "for a more ");
  assert.equal(r.drafts.get("b"), undefined);
  b.cancel();
});

test("cancel drops, interruption keeps", async () => {
  const r = rig();
  await r.begin();
  r.say("nope");
  r.d.cancel();
  assert.ok(r.last().cancelled);
  assert.equal(r.drafts.get("a"), undefined);
  await r.begin();
  r.say("keep");
  r.d.background();
  assert.equal(r.drafts.get("a"), "keep ");
  assert.equal(r.d.getState().problem?.error, "interrupted");
  await r.begin();
  r.say("call");
  r.last().ev.ended("interrupted");
  assert.equal(r.drafts.get("a"), "keep call ");
});

test("tap toggles and hold talks", async () => {
  const r = rig();
  r.d.press();
  r.d.release();
  await wait();
  r.last().ev.started(true);
  assert.equal(r.d.getState().phase, "listening");
  r.d.press();
  r.d.release();
  assert.equal(r.d.getState().phase, "finishing");
  r.last().ev.ended();

  r.d.press();
  await wait();
  r.last().ev.started(true);
  await wait(50);
  assert.equal(r.d.getState().holding, true);
  r.d.release();
  assert.equal(r.d.getState().phase, "finishing");
  r.last().ev.ended();
});

test("denied access, the time cap, and a recognizer that stops early", async () => {
  const no = rig({ access: { granted: false, error: "denied" } });
  await no.d.start();
  assert.equal(no.d.getState().problem?.error, "denied");
  assert.equal(no.runs.length, 0);

  const r = rig({ max: 80 });
  await r.begin();
  r.say("one");
  r.last().ev.ended();
  assert.equal(r.runs.length, 2);
  r.last().ev.started(true);
  r.say("two");
  assert.deepEqual(r.d.getState().preview, { settled: "one", pending: "two" });
  await wait(110);
  assert.equal(r.d.getState().phase, "finishing");
  r.last().ev.ended();
  assert.equal(r.drafts.get("a"), "one two ");

  await r.begin();
  r.last().ev.ended("silence");
  assert.equal(r.d.getState().problem?.error, "silence");
});

test("switching language keeps earlier words", async () => {
  const r = rig();
  await r.begin();
  r.say("hello");
  r.d.switchTo("nl-NL");
  assert.ok(r.runs[0].cancelled);
  assert.equal(r.last().locale, "nl-NL");
  r.last().ev.started(true);
  r.say("hallo");
  r.d.finish();
  r.last().ev.ended();
  assert.equal(r.drafts.get("a"), "hello hallo ");
});

test("cleanup", () => {
  const o = { language: "en-US", techWords: true, spokenFormatting: true, removeFillers: true };
  assert.equal(cleanDictation("Um, open the type script file index dot ts", o), "Open the TypeScript file index.ts");
  assert.equal(cleanDictation("ask juno about use dictation", { ...o, names: ["Juno"], project: contextTerms("", "see useDictation") }), "ask Juno about useDictation");
  assert.equal(cleanDictation("een ui", { ...o, language: "nl-NL" }), "een ui");
  assert.equal(applySpokenFormatting("First. New line. second"), "First.\nSecond");
  assert.equal(applySpokenFormatting("add a new line here"), "add a new line here");
  assert.equal(applySpokenFormatting("Hallo, nieuwe alinea, daar"), "Hallo\n\nDaar");
  assert.equal(removeFillers("I think, uh, it works", "en"), "I think it works");
  assert.equal(removeFillers("uh oh summer", "en"), "oh summer");
  assert.equal(removeFillers("Ähm das geht", "de"), "Das geht");
  assert.equal(removeFillers("Ehm, dat werkt", "nl"), "Dat werkt");
  assert.deepEqual(recognitionHints(["Juno", "juno", " "]).slice(0, 2), ["Juno", "TwanAgent"]);
});

test("ported patterns avoid regex features Hermes may lack", () => {
  for (const f of ["cleanup", "text", "languages"]) {
    const src = readFileSync(new URL(`../src/dictation/${f}.ts`, import.meta.url), "utf8");
    assert.ok(!/\(\?<[=!]|\\p\{/.test(src), f);
  }
});

test("text helpers", () => {
  assert.equal(clockLabel(65000), "1:05");
  assert.deepEqual(insertTranscript("", 0, 0, "hi"), { text: "hi ", cursor: 3 });
  assert.equal(insertTranscript("a.", 1, 1, "b").text, "a b.");
  assert.ok(previewTail({ settled: "word ".repeat(80), pending: "end" }).settled.startsWith("…"));
  const t = new Transcript(true);
  t.add("one two three", true);
  t.add(" one two three", true);
  t.add(" four", false);
  t.add("", true);
  assert.equal(t.settled, "one two three four");
});

test("languages", () => {
  const all = ["en-AU", "en-GB", "en-US", "nl-BE", "nl-NL"];
  assert.equal(matchLocale("en-NL", all), "en-US");
  assert.equal(matchLocale("nl", all), "nl-NL");
  assert.equal(pickLocale("", ["nl-NL"], all), "nl-NL");
  assert.equal(pickLocale("en-GB", ["nl-NL"], all), "en-GB");
  assert.equal(pickLocale("", ["fy-NL"], all), "en-US");
  assert.deepEqual(quickLocales("nl-NL", [], ["nl-NL"], all), ["en-US", "nl-NL"]);
  assert.equal(shortName("en-GB", ["en-US"]), "EN-GB");
  assert.equal(languageList(all, ["nl-NL"]).rest.length, 4);
  const p = chooseLocale(parsePrefs("{bad"), "en-US", "nl-NL");
  assert.deepEqual(parsePrefs(JSON.stringify(p)), { locale: "en-US", recent: ["en-US", "nl-NL"], removeFillers: true });
});

test("levels", () => {
  const m = new LevelMeter();
  assert.equal(iosDb(-2), -60);
  for (let i = 0; i < 50; i++) assert.equal(m.push(-55), 0);
  assert.ok(m.push(-15) > 0.7);
  assert.equal(m.push(NaN), 0);
});
