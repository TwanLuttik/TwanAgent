import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDictationHotkey } from "../hotkeys.ts";
import { activeSpeechModel, clockLabel, DEFAULT_VOICE_PREFS, parseVoicePrefs, speechModel, type SpeechModelInfo } from "../speech.ts";
import { downsample, hasSound, joinChunks, micErrorText, micQuality, SilenceWatch } from "../voice-audio.ts";

const tone = (amp: number, n = 16_000) => Float32Array.from({ length: n }, (_, i) => Math.sin(i / 5) * amp);

describe("voice audio", () => {
  it("joins and downsamples to 16 kHz", () => {
    const joined = joinChunks([new Float32Array(24_000).fill(0.5), new Float32Array(24_000).fill(0.5)]);
    const out = downsample(joined, 48_000);
    assert.equal(out.length, 16_000);
    assert.ok(Math.abs(out[100]! - 0.5) < 1e-6);
    assert.equal(downsample(new Float32Array(44_100), 44_100).length, 16_000);
    assert.equal(downsample(out, 16_000), out);
  });

  it("rates a recording", () => {
    assert.equal(hasSound(new Float32Array(16_000), 16_000), false);
    assert.equal(hasSound(tone(0.1), 16_000), true);
    assert.equal(micQuality(new Float32Array(16_000), 16_000), "silent");
    assert.equal(micQuality(tone(0.01), 16_000), "quiet");
    assert.equal(micQuality(tone(0.15), 16_000), "good");
    assert.equal(micQuality(tone(1.2).map((v) => Math.max(-1, Math.min(1, v))), 16_000), "loud");
  });

  it("ends after a pause, but only once someone spoke", () => {
    const watch = new SilenceWatch(2000);
    const feed = (rms: number, ms: number) => {
      let done = false;
      for (let t = 0; t < ms; t += 20) done = watch.push(rms, 20) || done;
      return done;
    };
    assert.equal(feed(0.002, 5000), false);
    assert.equal(feed(0.08, 1000), false);
    assert.equal(feed(0.002, 1500), false);
    assert.equal(feed(0.002, 600), true);
    const off = new SilenceWatch(0);
    off.push(0.002, 20);
    off.push(0.08, 1000);
    assert.equal(off.push(0.002, 10_000), false);
  });

  it("explains microphone errors", () => {
    assert.match(micErrorText({ name: "NotFoundError" }), /No microphone/);
    assert.match(micErrorText({ name: "NotAllowedError" }), /Allow/);
  });
});

describe("voice settings", () => {
  it("reads saved prefs defensively", () => {
    assert.deepEqual(parseVoicePrefs("nope"), DEFAULT_VOICE_PREFS);
    assert.deepEqual(parseVoicePrefs(null), DEFAULT_VOICE_PREFS);
    const prefs = parseVoicePrefs(JSON.stringify({ autoStop: 3, autoSend: true, shortcut: "x" }));
    assert.deepEqual(prefs, { ...DEFAULT_VOICE_PREFS, autoStop: 3, autoSend: true });
    assert.equal(parseVoicePrefs('{"autoStop":99}').autoStop, 0);
  });

  it("falls back to an installed model", () => {
    const row = (id: string, status: SpeechModelInfo["status"]) => ({ ...speechModel(id), status });
    assert.equal(activeSpeechModel("tiny.en", [row("tiny.en", "missing")]), null);
    assert.equal(activeSpeechModel("tiny.en", [row("base.en", "ready")])?.id, "base.en");
    assert.equal(activeSpeechModel("tiny.en", [row("tiny.en", "ready"), row("base.en", "ready")])?.id, "tiny.en");
  });

  it("formats time and matches the shortcut", () => {
    assert.equal(clockLabel(65_400), "1:05");
    const ev = { key: "D", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    assert.ok(isDictationHotkey(ev, true));
    assert.ok(!isDictationHotkey({ ...ev, shiftKey: false }, true));
  });
});
