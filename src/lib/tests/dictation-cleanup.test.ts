import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extendMark, isMark, type Mark } from "../annotation.ts";
import {
  applyReplacements,
  applySpokenFormatting,
  cleanDictation,
  modelHints,
  nameWords,
  parseReplacements,
  projectVocabulary,
  removeFillers,
  rewriteEffort,
  worthRewriting,
} from "../dictation-cleanup.ts";
import { DEFAULT_DICTATION_SHORTCUT, dictationHotkeyLabel, isDictationHotkey, parseShortcut, recordShortcut, releasesShortcut } from "../hotkeys.ts";
import { isRecordingPath, openLiveStream, previewTail, transcriptName, type StreamTransport } from "../speech-stream.ts";
import { encodePush, PcmStream } from "../voice-audio.ts";

describe("dictation cleanup", () => {
  it("splits names into words", () => {
    assert.deepEqual(nameWords("useDictation"), ["use", "dictation"]);
    assert.deepEqual(nameWords("HTTPServer"), ["http", "server"]);
    assert.deepEqual(nameWords("max_retry_count"), ["max", "retry", "count"]);
  });

  it("collects distinctive project names", () => {
    const files = ["src/hooks/useDictation.ts", "src/index.ts", "node_modules/x/SomeThing.js", "src/lib/voice_recorder.rs"].map((path) => ({ path, name: path.split("/").pop()! }));
    const terms = projectVocabulary("TwanAgent", files, "Look at `fetchInvoices` please");
    assert.deepEqual(terms, ["TwanAgent", "fetchInvoices", "useDictation", "voice_recorder"]);
    assert.equal(modelHints(terms)[0], "TwanAgent");
  });

  it("joins split names and fixes spellings", () => {
    const options = { project: ["useDictation", "TwanAgent", "LogIn", "SetUp"], vocabulary: ["kubectl", "Tauri"], techWords: true, language: "en" };
    assert.equal(cleanDictation("Open use dictation in twan agent.", options), "Open useDictation in TwanAgent.");
    assert.equal(cleanDictation("Push the json api to git hub with tauri", options), "Push the JSON API to GitHub with Tauri");
    assert.equal(cleanDictation("Edit index dot ts and github.com", options), "Edit index.ts and github.com");
    assert.equal(cleanDictation("Set up the server", options), "Set up the server");
    assert.equal(cleanDictation("my api", { ...options, vocabulary: ["Api"] }), "my Api");
  });

  it("applies replacements", () => {
    const list = parseReplacements("tory = Tauri\nfoo bar -> $baz\nnonsense\nvery =");
    assert.equal(list.length, 3);
    assert.equal(applyReplacements("Tory and foo bar are very good, story", list), "Tauri and $baz are good, story");
  });

  it("breaks lines when asked", () => {
    assert.equal(applySpokenFormatting("First item. New line. second item"), "First item.\nSecond item");
    assert.equal(applySpokenFormatting("Hello, new paragraph, world"), "Hello\n\nWorld");
    assert.equal(applySpokenFormatting("Add a new line to the file"), "Add a new line to the file");
    assert.equal(applySpokenFormatting("Go to the next line"), "Go to the next line");
  });

  it("removes fillers only where they are fillers", () => {
    assert.equal(removeFillers("Um, can you, uh, fix this?", "en"), "Can you fix this?");
    assert.equal(removeFillers("I think um we should go", "en"), "I think we should go");
    assert.equal(removeFillers("Um carro novo", "pt"), "Um carro novo");
    assert.equal(removeFillers("Bring an umbrella", "en"), "Bring an umbrella");
    assert.equal(removeFillers("Um.", "en"), "");
  });

  it("rewrites only longer text, quickly", () => {
    assert.equal(worthRewriting("Run the tests"), false);
    assert.equal(worthRewriting("so I was thinking we could maybe fix the login page"), true);
    assert.equal(rewriteEffort([{ id: "high" }, { id: "low" }]), "low");
    assert.equal(rewriteEffort([]), "");
  });
});

describe("dictation shortcut", () => {
  const ev = { key: "µ", code: "KeyM", metaKey: false, ctrlKey: true, altKey: true, shiftKey: false };
  it("records and matches a new shortcut", () => {
    const got = recordShortcut(ev, true);
    assert.ok("shortcut" in got);
    assert.equal(dictationHotkeyLabel(true, got.shortcut), "⌃⌥M");
    assert.ok(isDictationHotkey(ev, true, got.shortcut));
    assert.ok(!isDictationHotkey(ev, true));
    assert.ok(releasesShortcut({ key: "m", code: "KeyM" }, got.shortcut));
    assert.ok(releasesShortcut({ key: "Alt", code: "AltLeft" }, got.shortcut));
    assert.deepEqual(parseShortcut(JSON.parse(JSON.stringify(got.shortcut))), got.shortcut);
  });
  it("refuses plain and taken keys", () => {
    const plain = { key: "m", code: "KeyM", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    assert.ok("error" in recordShortcut(plain, true));
    assert.ok("error" in recordShortcut({ ...plain, key: "c", code: "KeyC", metaKey: true }, true));
    assert.ok("shortcut" in recordShortcut({ ...plain, key: "F5", code: "F5" }, false));
    assert.deepEqual(parseShortcut({ key: "m" }), DEFAULT_DICTATION_SHORTCUT);
  });
});

describe("live stream", () => {
  it("downsamples across chunks without losing audio", () => {
    for (const rate of [16_000, 44_100, 48_000]) {
      let total = 0;
      const stream = new PcmStream(rate, (s) => (total += s.length));
      for (let sent = 0; sent < rate; sent += 1024) stream.push(new Float32Array(Math.min(1024, rate - sent)).fill(0.1));
      stream.flush();
      assert.ok(Math.abs(total - 16_000) < 60, `${rate}: ${total}`);
    }
    assert.deepEqual([...encodePush("a", new Float32Array([0.5]))], [1, 97, 0xff, 0x3f]);
  });

  const fake = (fail?: keyof StreamTransport) => {
    const calls: string[] = [];
    const step = <T,>(name: keyof StreamTransport, value: T) => async () => {
      calls.push(name);
      if (name === fail) throw new Error(name);
      return value;
    };
    const transport: StreamTransport = { start: step("start", undefined), push: step("push", undefined), finish: step("finish", { text: "hi", language: "en" }), cancel: step("cancel", undefined) };
    return { calls, transport };
  };

  it("sends audio in order and returns the text", async () => {
    const { calls, transport } = fake();
    const stream = openLiveStream("x", transport);
    stream.push(new Float32Array(10));
    stream.push(new Float32Array(10));
    assert.deepEqual(await stream.finish(), { text: "hi", language: "en" });
    assert.deepEqual(calls, ["start", "push", "finish"]);
  });

  it("falls back when any step fails", async () => {
    for (const step of ["start", "push", "finish"] as const) {
      const stream = openLiveStream("x", fake(step).transport);
      stream.push(new Float32Array(10));
      assert.equal(await stream.finish(), null);
    }
  });

  it("trims previews and names transcripts", () => {
    assert.deepEqual(previewTail({ settled: " a ", pending: "b" }), { settled: "a", pending: "b" });
    assert.ok(previewTail({ settled: "word ".repeat(100), pending: "end" }).settled.startsWith("…"));
    assert.ok(isRecordingPath("/tmp/Call.M4A") && !isRecordingPath("/tmp/a.png"));
    assert.equal(transcriptName("C:\\rec\\call.mp3"), "call transcript.txt");
  });

  it("keeps only real marks", () => {
    const mark: Mark = { tool: "arrow", color: "#f00", width: 4, points: [{ x: 0, y: 0 }] };
    assert.ok(!isMark(mark));
    const long = extendMark(extendMark(mark, { x: 10, y: 0 }), { x: 50, y: 0 });
    assert.equal(long.points.length, 2);
    assert.ok(isMark(long));
  });
});
