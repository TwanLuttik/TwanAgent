import type { SpeechEngine } from "../dictation/engine.ts";
import { languageCode } from "../dictation/languages.ts";
import type { DictationPreview } from "../lib/stack.ts";

const LINES: Record<string, string[]> = {
  en: ["Nice work on the checkout flow.", "Can you also check the payment webhook on staging and open a pull request on github when the tests pass?"],
  nl: ["Goed bezig met de checkout.", "Kun je ook even naar de webhook op staging kijken en een pull request openen als de tests slagen?"],
};

/** Syllables in phrases, with short breaths between them. */
function voice(t: number) {
  const phrase = (t % 3.2) / 3.2;
  if (phrase > 0.86) return 0.03;
  const syllable = Math.abs(Math.sin(t * 7.3)) * 0.6 + Math.abs(Math.sin(t * 3.1 + 1)) * 0.4;
  const swell = 0.65 + 0.35 * Math.sin(t * 1.7);
  return Math.min(1, 0.12 + syllable * swell * (0.75 + Math.random() * 0.4));
}

/** Simulated speech for demo screenshots. Never opens the microphone. */
export function demoSpeech(mode: DictationPreview): SpeechEngine {
  return {
    permission: async () => (mode === "denied" ? { granted: false, error: "denied" } : { granted: true, asked: false }),
    locales: async () => ["en-US", "en-GB", "nl-NL", "nl-BE", "de-DE", "fr-FR", "es-ES", "it-IT", "pt-BR", "ja-JP", "sv-SE", "da-DK"],
    listen({ locale }, ev) {
      const [first, second] = LINES[languageCode(locale)] ?? LINES.en;
      const words = second.split(" ");
      let shown = mode === "idle" ? 0 : Math.round(words.length * 0.7);
      let t = 0;
      const say = () => ev.heard(mode === "idle" ? { settled: "", pending: "" } : { settled: first, pending: words.slice(0, shown).join(" ") });
      const begin = setTimeout(() => {
        ev.started(true);
        say();
      }, 50);
      const tick = setInterval(() => {
        t += 0.05;
        ev.level(mode === "idle" ? 0 : voice(t));
        if (Math.round(t * 20) % 9 === 0 && shown < words.length) {
          shown++;
          say();
        }
      }, 50);
      let done: ReturnType<typeof setTimeout> | undefined;
      const off = () => {
        clearTimeout(begin);
        clearInterval(tick);
        clearTimeout(done);
      };
      return {
        stop() {
          clearInterval(tick);
          if (mode === "finishing") return;
          done = setTimeout(() => {
            off();
            if (mode !== "idle") ev.heard({ settled: `${first} ${second}`, pending: "" });
            ev.ended();
          }, 700);
        },
        cancel: off,
      };
    },
  };
}
