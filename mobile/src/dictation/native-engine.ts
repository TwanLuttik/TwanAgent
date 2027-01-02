import { requireOptionalNativeModule } from "expo";
import type { ExpoSpeechRecognitionModule } from "expo-speech-recognition";
import { AppState, Platform } from "react-native";
import type { ListenEvents, ListenOptions, Listening, Permission, SpeechEngine, SpeechError } from "./engine";
import { COMMON_LOCALES } from "./languages";
import { androidLevel, iosDb, LevelMeter } from "./level";
import { Transcript } from "./text";

type ExpoSpeechRecognitionModuleType = typeof ExpoSpeechRecognitionModule;
const ios = Platform.OS === "ios";
type Support = { onDevice(locale: string): Promise<boolean>; allowHaptics(): void };
const support = ios ? requireOptionalNativeModule<Support>("SpeechSupport") : null;

let mod: ExpoSpeechRecognitionModuleType | null | undefined;
function native() {
  if (mod === undefined) {
    try {
      // Loaded here so a build without the module still opens.
      mod = requireOptionalNativeModule("ExpoSpeechRecognition") ? (require("expo-speech-recognition").ExpoSpeechRecognitionModule as ExpoSpeechRecognitionModuleType) : null;
    } catch {
      mod = null;
    }
  }
  return mod;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const within = <T>(p: Promise<T>, ms: number, fallback: T) => Promise.race([p.catch(() => fallback), wait(ms).then(() => fallback)]);

/** Resolves once the system prompt is gone. iOS treats starting behind it as an interruption. */
function foreground() {
  if (AppState.currentState === "active") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      sub.remove();
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(done, 1500);
    const sub = AppState.addEventListener("change", (s) => s === "active" && done());
  });
}

let known: Promise<{ locales: string[]; installed: string[] }> | null = null;
function locales() {
  known ??= (async () => {
    const m = native();
    if (!m) return { locales: [], installed: [] };
    const r = await within(m.getSupportedLocales({}), 2500, { locales: [], installedLocales: [] });
    const locales = r.locales ?? [];
    const installed = r.installedLocales ?? [];
    if (!locales.length) known = null;
    return { locales: ios || !locales.length ? locales : [...new Set([...locales, ...COMMON_LOCALES])], installed };
  })();
  return known;
}

/** Languages whose on-device model failed this launch. */
const remote = new Set<string>();

async function onDevice(locale: string) {
  if (remote.has(locale)) return false;
  if (ios) return support ? within(support.onDevice(locale), 1500, false) : true;
  const m = native();
  if (Number(Platform.Version) < 33 || !m?.supportsOnDeviceRecognition()) return false;
  return (await locales()).installed.includes(locale);
}

function explain(code: string, message: string): SpeechError {
  switch (code) {
    case "not-allowed": return "denied";
    case "service-not-allowed": return "unavailable";
    case "language-not-supported": return "language";
    case "network": return "network";
    case "interrupted": return "interrupted";
    case "no-speech": case "speech-timeout": return "silence";
    case "busy": case "too-many-requests": return "busy";
    case "aborted": return "interrupted";
    case "audio-capture":
      // iOS files every unknown recognizer error under this code.
      if (!ios || /input is busy|audio route|impossible audio/i.test(message)) return "microphone";
      return "failed";
    default: return "failed";
  }
}

/** The native recognizer is shared, so a new run waits for the old one to close. */
let closing: Promise<void> = Promise.resolve();
let active: Listening | null = null;

function release() {
  if (!ios) return;
  try {
    // Lets music that was paused carry on.
    native()?.setAudioSessionActiveIOS(false, { notifyOthersOnDeactivation: true });
  } catch {
    // Already inactive.
  }
}

function listen({ locale, hints }: ListenOptions, ev: ListenEvents): Listening {
  active?.cancel();
  const m = native();
  const text = new Transcript(ios);
  const meter = new LevelMeter();
  let over = false;
  let running = false;
  let started = false;
  let stopping = false;
  let local = false;
  let heard = false;
  let error: SpeechError | undefined;
  let subs: { remove(): void }[] = [];
  let guard: ReturnType<typeof setTimeout> | undefined;

  const unhook = () => {
    subs.forEach((s) => s.remove());
    subs = [];
    clearTimeout(guard);
  };
  const end = (e?: SpeechError) => {
    if (over) return;
    over = true;
    unhook();
    if (active === me) active = null;
    if (running) release();
    ev.ended(e);
  };

  const open = () => {
    if (!m || over) return;
    error = undefined;
    running = true;
    subs = [
      m.addListener("start", () => {
        if (started) return;
        started = true;
        try { support?.allowHaptics(); } catch {}
        ev.started(local);
      }),
      m.addListener("volumechange", (e) => ev.level(ios ? meter.push(iosDb(e.value)) : androidLevel(e.value))),
      m.addListener("result", (e) => {
        const said = e.results[0]?.transcript ?? "";
        if (said.trim()) heard = true;
        text.add(said, e.isFinal);
        ev.heard(text.preview);
      }),
      m.addListener("nomatch", () => {
        if (!heard) error = "silence";
      }),
      m.addListener("error", (e) => {
        error = explain(e.error, e.message ?? "");
        // Some start failures never send an end event.
        clearTimeout(guard);
        guard = setTimeout(closed, 800);
      }),
      m.addListener("end", () => closed()),
    ];
    try {
      m.start({
        lang: locale,
        interimResults: true,
        continuous: true,
        maxAlternatives: 1,
        addsPunctuation: true,
        contextualStrings: hints,
        requiresOnDeviceRecognition: local,
        iosTaskHint: "dictation",
        recordingOptions: { persist: false },
        androidAudioFocus: true,
        volumeChangeEventOptions: { enabled: true, intervalMillis: 50 },
      });
    } catch {
      end("failed");
    }
  };

  function closed() {
    if (over) return;
    unhook();
    const broken = error && error !== "silence" && error !== "interrupted" && error !== "microphone" && error !== "busy";
    if (local && broken && !heard && !stopping) {
      // The on-device model is missing or broken. Use the system service instead.
      remote.add(locale);
      local = false;
      open();
      return;
    }
    // Stopping with nothing left to say often surfaces as a vague failure.
    if (stopping && heard && (error === "failed" || error === "silence")) error = undefined;
    if (!ios && stopping && error === "failed") error = "silence";
    // Before the microphone opened, a vague failure is the audio engine refusing to start.
    if (!started && error === "failed") error = "microphone";
    end(error);
  }

  const me: Listening = {
    stop() {
      if (over || stopping) return;
      stopping = true;
      if (!running) return end();
      if (started) m?.stop();
      else {
        // Still opening. Nothing was heard in this run.
        me.cancel();
        ev.ended();
      }
    },
    cancel() {
      if (over) return;
      over = true;
      unhook();
      if (active === me) active = null;
      if (!running || !m) return;
      closing = new Promise<void>((resolve) => {
        const sub = m.addListener("end", () => done());
        const t = setTimeout(() => done(), 700);
        function done() {
          sub.remove();
          clearTimeout(t);
          release();
          resolve();
        }
        try { m.abort(); } catch { done(); }
      });
    },
  };
  active = me;

  void (async () => {
    if (!m) return end("unavailable");
    await closing;
    local = await onDevice(locale).catch(() => false);
    open();
  })();
  return me;
}

async function permission(): Promise<Permission> {
  const m = native();
  if (!m) return { granted: false, error: "unavailable" };
  try {
    if (!ios && !m.isRecognitionAvailable()) return { granted: false, error: "unavailable" };
    let p = await m.getPermissionsAsync();
    const asked = !p.granted && p.canAskAgain;
    if (asked) {
      p = await m.requestPermissionsAsync();
      await foreground();
    }
    if (p.granted) return { granted: true, asked };
    return { granted: false, error: p.restricted ? "restricted" : "denied" };
  } catch {
    return { granted: false, error: "unavailable" };
  }
}

/** The phone's own speech recognition. */
export const nativeEngine: SpeechEngine = {
  permission,
  locales: async () => (await locales()).locales,
  listen,
};
