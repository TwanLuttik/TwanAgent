import { getLocales } from "expo-localization";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { demoDictation } from "../demo";
import { cleanDictation, contextTerms, recognitionHints } from "../dictation/cleanup";
import { Dictation } from "../dictation/controller";
import type { SpeechEngine } from "../dictation/engine";
import { chooseLocale, parsePrefs, pickLocale, quickLocales, type DictationPrefs } from "../dictation/languages";
import { nativeEngine } from "../dictation/native-engine";
import type { DictationPreview } from "../lib/stack";
import { haptic, prefs as store } from "../platform/native";
import { draftOf, setDraft } from "./useDraft";

const KEY = "dictation";
let saved: Promise<DictationPrefs> | null = null;
let shared = parsePrefs(null);
const watchers = new Set<() => void>();
const share = (p: DictationPrefs) => {
  shared = p;
  watchers.forEach((f) => f());
  return p;
};
const loadPrefs = () => (saved ??= store.load(KEY).then(parsePrefs).then(share));
function savePrefs(p: DictationPrefs) {
  saved = Promise.resolve(share(p));
  store.save(KEY, JSON.stringify(p));
}
const watch = (f: () => void) => {
  watchers.add(f);
  return () => void watchers.delete(f);
};
const sharedPrefs = () => shared;

function deviceLocales(): string[] {
  try {
    return getLocales().map((l) => l.languageTag);
  } catch {
    return ["en-US"];
  }
}

/** What the composer knows about its chat. */
export type DictationScope = {
  /** False once another screen covers this one. */
  active: boolean;
  canSend: () => boolean;
  context: () => { names: string[]; project: string; text: string };
  preview?: DictationPreview;
};

const CUES = { start: haptic.medium, done: haptic.light, cancel: haptic.tap, problem: haptic.warn };

export function useDictation(owner: string, scope: DictationScope | undefined, onSend: (t: string) => void, onPlaced: (cursor: number) => void) {
  const level = useSharedValue(0);
  const latest = useRef({ scope, onSend, onPlaced });
  latest.current = { scope, onSend, onPlaced };
  const mode = scope?.preview;
  const [prefs, setPrefs] = useState<DictationPrefs>(() => parsePrefs(null));
  const prefsNow = useRef(prefs);
  const [locales, setLocales] = useState<string[]>([]);
  const device = useMemo(() => (mode ? ["en-US", "nl-NL"] : deviceLocales()), [mode]);

  const { engine, d } = useMemo(() => {
    const engine: SpeechEngine = mode && demoDictation ? demoDictation(mode) : nativeEngine;
    const d = new Dictation(
      owner,
      engine,
      {
        setup: async () => {
          const [p, list] = await Promise.all([mode ? prefsNow.current : loadPrefs(), engine.locales()]);
          prefsNow.current = p;
          setPrefs(p);
          setLocales(list);
          const c = latest.current.scope?.context() ?? { names: [], project: "", text: "" };
          const terms = contextTerms(c.project, `${c.text}\n${draftOf(owner)}`);
          return {
            locale: pickLocale(p.locale, device, list),
            hints: recognitionHints(c.names, terms),
            clean: (text, locale) => cleanDictation(text, { language: locale, names: c.names, project: terms, techWords: true, spokenFormatting: true, removeFillers: prefsNow.current.removeFillers }),
          };
        },
        draft: draftOf,
        setDraft,
        canSend: (o) => o === owner && AppState.currentState === "active" && !!latest.current.scope?.canSend(),
        send: (t) => latest.current.onSend(t),
        placed: (c) => latest.current.onPlaced(c),
        level: (v) => {
          level.value = v;
        },
        cue: (c) => {
          if (!mode) CUES[c]();
        },
      },
      mode === "finishing" ? { finish: 600000 } : {},
    );
    return { engine, d };
  }, [owner, mode, device, level]);

  const state = useSyncExternalStore(d.subscribe, d.getState);
  const active = scope?.active ?? true;

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") d.background();
    });
    return () => {
      sub.remove();
      d.interrupt();
    };
  }, [d]);
  useEffect(() => {
    if (!active) d.interrupt();
  }, [active, d]);

  useEffect(() => {
    if (!mode || !demoDictation) return;
    void d.start();
    if (mode !== "finishing") return;
    const t = setTimeout(() => d.finish(), 900);
    return () => clearTimeout(t);
  }, [d, mode]);

  // A passing remark fades by itself. Anything with a way out stays.
  const passing = state.problem && !state.problem.kept && state.problem.error === "silence";
  useEffect(() => {
    if (!passing) return;
    const t = setTimeout(() => d.dismiss(), 4000);
    return () => clearTimeout(t);
  }, [passing, d]);

  const keep = (p: DictationPrefs) => {
    prefsNow.current = p;
    setPrefs(p);
    if (!mode) savePrefs(p);
  };
  // Changes made in the app's settings reach an open composer too.
  useEffect(() => {
    if (mode) return;
    return watch(() => {
      prefsNow.current = shared;
      setPrefs(shared);
    });
  }, [mode]);

  const locale = (state.phase !== "idle" && state.locale) || pickLocale(prefs.locale, device, locales);

  return {
    d,
    state,
    level,
    locale,
    locales,
    quick: quickLocales(locale, prefs.recent, device, locales),
    removeFillers: prefs.removeFillers,
    prepare: () => {
      void Promise.all([mode ? prefsNow.current : loadPrefs(), engine.locales()]).then(([p, list]) => {
        prefsNow.current = p;
        setPrefs(p);
        setLocales(list);
      });
    },
    choose: (next: string) => {
      haptic.tap();
      keep(chooseLocale(prefsNow.current, next, locale));
      d.switchTo(next);
      d.dismiss();
    },
    setRemoveFillers: (on: boolean) => keep({ ...prefsNow.current, removeFillers: on }),
  };
}

export type DictationControls = ReturnType<typeof useDictation>;
export type LanguageControls = Pick<DictationControls, "locale" | "locales" | "quick" | "removeFillers" | "choose" | "setRemoveFillers">;

/** The same preferences the composer uses, for the settings screen. */
export function useDictationPrefs(): LanguageControls {
  const prefs = useSyncExternalStore(watch, sharedPrefs);
  const [locales, setLocales] = useState<string[]>([]);
  const device = useMemo(deviceLocales, []);
  useEffect(() => {
    let gone = false;
    void loadPrefs();
    nativeEngine.locales().then((l) => !gone && setLocales(l), () => {});
    return () => {
      gone = true;
    };
  }, []);
  const locale = pickLocale(prefs.locale, device, locales);
  return {
    locale,
    locales,
    quick: quickLocales(locale, prefs.recent, device, locales),
    removeFillers: prefs.removeFillers,
    choose: (next) => {
      haptic.tap();
      savePrefs(chooseLocale(shared, next, locale));
    },
    setRemoveFillers: (on) => savePrefs({ ...shared, removeFillers: on }),
  };
}
