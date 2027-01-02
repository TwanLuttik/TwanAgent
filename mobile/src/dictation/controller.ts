import { ERRORS, type Listening, type SpeechEngine, type SpeechError } from "./engine.ts";
import { cleanTranscript, insertTranscript, joinSpeech, MAX_DICTATION_MS, previewText, type Preview } from "./text.ts";

export type Phase = "idle" | "starting" | "listening" | "finishing";
export type Problem = { error: SpeechError; text: string; kept: boolean };
export type DictationState = {
  phase: Phase;
  preview: Preview;
  /** When listening began. */
  since: number;
  /** How long it ran, once finishing. */
  ran: number;
  locale: string;
  onDevice: boolean | null;
  holding: boolean;
  sending: boolean;
  problem: Problem | null;
};

export type Setup = { locale: string; hints: string[]; clean: (text: string, locale: string) => string };

export type Host = {
  setup(): Promise<Setup>;
  draft(owner: string): string;
  setDraft(owner: string, text: string): void;
  /** Whether `owner` is the chat on screen and can take a message now. */
  canSend(owner: string): boolean;
  send(text: string): void;
  placed?(cursor: number): void;
  level(level: number): void;
  cue?(cue: "start" | "done" | "cancel" | "problem"): void;
};

export type Timing = { hold: number; max: number; start: number; finish: number; quick: number };
const TIMING: Timing = { hold: 450, max: MAX_DICTATION_MS, start: 10000, finish: 4000, quick: 1500 };

const EMPTY: Preview = { settled: "", pending: "" };
const IDLE: DictationState = { phase: "idle", preview: EMPTY, since: 0, ran: 0, locale: "", onDevice: null, holding: false, sending: false, problem: null };

type Timer = ReturnType<typeof setTimeout>;
type Run = {
  owner: string;
  draft: string;
  start: number;
  end: number;
  setup: Setup | null;
  /** Cleaned text from earlier stretches. */
  kept: string;
  /** Text from earlier engine runs in this language. */
  before: string;
  now: Preview;
  engine: Listening | null;
  turn: number;
  turnAt: number;
  misses: number;
  send: boolean;
  asked: boolean;
  asking: boolean;
  timers: Timer[];
  limit: Timer | null;
};

let current: Dictation | null = null;

/** One composer's dictation. Words only ever reach the chat they were spoken in. */
export class Dictation {
  readonly owner: string;
  private engine: SpeechEngine;
  private host: Host;
  private t: Timing;
  private state = IDLE;
  private subs = new Set<() => void>();
  private run: Run | null = null;
  private pressedAt = 0;
  private holdTimer: Timer | null = null;

  constructor(owner: string, engine: SpeechEngine, host: Host, timing: Partial<Timing> = {}) {
    this.owner = owner;
    this.engine = engine;
    this.host = host;
    this.t = { ...TIMING, ...timing };
  }

  getState = () => this.state;
  subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => void this.subs.delete(f);
  };

  private set(p: Partial<DictationState>) {
    this.state = { ...this.state, ...p };
    this.subs.forEach((f) => f());
  }

  // ------------------------------------------------------------ gestures

  /** Press and release. Holding talks until release, tapping toggles. */
  press(at?: { start: number; end: number }) {
    if (this.state.phase === "listening") return this.finish();
    if (this.state.phase !== "idle") return;
    this.pressedAt = Date.now();
    this.holdTimer = setTimeout(() => {
      if (this.run && !this.run.asked) this.set({ holding: true });
    }, this.t.hold);
    void this.start(at);
  }

  release() {
    const held = this.pressedAt ? Date.now() - this.pressedAt : 0;
    this.letGo();
    const run = this.run;
    if (!run || held < this.t.hold) return;
    // A permission prompt took the finger. Carry on hands-free.
    if (run.asked) return;
    if (this.state.phase === "listening") this.finish();
  }

  toggle(at?: { start: number; end: number }) {
    if (this.state.phase === "idle") void this.start(at);
    else this.finish();
  }

  private letGo() {
    this.pressedAt = 0;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (this.state.holding) this.set({ holding: false });
  }

  // ------------------------------------------------------------ flow

  async start(at?: { start: number; end: number }) {
    if (this.run) return;
    if (current && current !== this) current.interrupt();
    current = this;
    const draft = this.host.draft(this.owner);
    const run: Run = { owner: this.owner, draft, start: at?.start ?? draft.length, end: at?.end ?? draft.length, setup: null, kept: "", before: "", now: EMPTY, engine: null, turn: 0, turnAt: 0, misses: 0, send: false, asked: false, asking: true, timers: [], limit: null };
    this.run = run;
    this.set({ ...IDLE, phase: "starting", locale: this.state.locale });
    try {
      // Marked before asking, in case the finger lifts while the prompt is up.
      run.asked = true;
      const access = await this.engine.permission();
      if (this.run !== run) return;
      run.asking = false;
      if (!access.granted) return this.fail(run, access.error);
      run.asked = access.asked;
      if (access.asked) this.letGo();
      const setup = await this.host.setup();
      if (this.run !== run) return;
      run.setup = setup;
      this.set({ locale: setup.locale });
      this.listen(run);
    } catch {
      if (this.run === run) this.fail(run, "failed");
    }
  }

  private listen(run: Run) {
    const turn = ++run.turn;
    const live = () => this.run === run && run.turn === turn;
    run.now = EMPTY;
    run.turnAt = Date.now();
    this.after(run, this.t.start, () => live() && this.fail(run, "unavailable"));
    const engine = this.engine.listen(
      { locale: run.setup!.locale, hints: run.setup!.hints },
      {
        started: (onDevice) => {
          if (!live()) return;
          this.clear(run);
          run.turnAt = Date.now();
          if (this.state.phase === "starting") {
            run.limit = setTimeout(() => this.finish(), this.t.max);
            this.host.cue?.("start");
            this.set({ phase: "listening", since: Date.now(), onDevice });
          } else this.set({ onDevice });
        },
        level: (v) => {
          if (live() && this.state.phase === "listening") this.host.level(v);
        },
        heard: (p) => {
          if (!live()) return;
          run.now = p;
          this.set({ preview: this.preview(run) });
        },
        ended: (error) => {
          if (live()) this.ended(run, error);
        },
      },
    );
    if (live()) run.engine = engine;
    else engine.cancel();
  }

  private preview(run: Run): Preview {
    return { settled: joinSpeech(joinSpeech(run.kept, run.before), run.now.settled), pending: run.now.pending };
  }

  private ended(run: Run, error?: SpeechError) {
    run.engine = null;
    this.clear(run);
    const heard = cleanTranscript(previewText(run.now));
    const any = !!(heard || run.before || run.kept);
    const quiet = !error || error === "silence";
    if (this.state.phase === "finishing") return quiet ? this.deliver(run) : this.fail(run, error);
    if (!quiet) return this.fail(run, error);
    if (this.state.phase === "starting") return this.fail(run, error ?? "failed");
    // Recognizers sometimes stop by themselves, after a pause or a minute of speech.
    // Keep going until the user is done, unless nothing comes through.
    run.misses = heard ? 0 : Date.now() - run.turnAt < this.t.quick ? run.misses + 2 : run.misses + 1;
    if (run.misses >= 2) return any ? this.deliver(run) : this.fail(run, "silence");
    run.before = joinSpeech(run.before, heard);
    this.listen(run);
  }

  /** Ends listening and puts the words in the draft. `send` sends the draft after. */
  finish(send = false) {
    const run = this.run;
    if (!run) return;
    if (this.state.phase === "starting") return this.cancel();
    if (this.state.phase !== "listening") return;
    this.letGo();
    run.send = send;
    this.host.level(0);
    this.host.cue?.("done");
    this.set({ phase: "finishing", sending: send, ran: Date.now() - this.state.since });
    this.clear(run);
    if (run.limit) clearTimeout(run.limit);
    if (!run.engine) return this.deliver(run);
    // The recognizer never confirmed. Keep the words, but don't send them unconfirmed.
    this.after(run, this.t.finish, () => {
      if (this.run !== run) return;
      const unsure = run.send;
      run.send = false;
      this.deliver(run, unsure ? { error: "failed", text: "Couldn't confirm the last words, so nothing was sent. Check the draft.", kept: true } : null);
    });
    run.engine.stop();
  }

  /** Drops everything heard. */
  cancel() {
    const run = this.run;
    if (!run) return;
    this.end(run);
    this.host.cue?.("cancel");
    this.set({ ...IDLE, locale: this.state.locale });
  }

  /** The app or screen went away. What was said stays in its own chat's draft, unsent. */
  interrupt(why?: SpeechError) {
    const run = this.run;
    if (!run) return;
    run.send = false;
    if (this.state.phase === "starting") {
      this.end(run);
      return this.set({ ...IDLE, locale: this.state.locale });
    }
    this.deliver(run, why ? { error: why, text: "", kept: false } : null, true);
  }

  /** The app left the foreground. Android's permission prompt does that too. */
  background() {
    if (this.run && !this.run.asking) this.interrupt("interrupted");
  }

  /** Carries on in another language, keeping what was said so far. */
  switchTo(locale: string) {
    const run = this.run;
    if (!run || !run.setup || this.state.phase === "finishing") return;
    if (run.setup.locale === locale) return;
    run.kept = this.words(run);
    run.before = "";
    run.now = EMPTY;
    run.misses = 0;
    run.setup = { ...run.setup, locale };
    this.stopEngine(run);
    this.set({ locale, onDevice: null, preview: this.preview(run) });
    this.listen(run);
  }

  dismiss() {
    if (this.state.problem) this.set({ problem: null });
  }

  // ------------------------------------------------------------ outcome

  private words(run: Run): string {
    const raw = cleanTranscript(joinSpeech(run.before, previewText(run.now)));
    let text = raw;
    if (raw && run.setup) {
      try {
        text = run.setup.clean(raw, run.setup.locale);
      } catch {
        text = raw;
      }
    }
    if (!run.kept) return text;
    if (!text) return run.kept;
    return run.kept.endsWith("\n") || text.startsWith("\n") ? run.kept + text : `${run.kept} ${text}`;
  }

  private place(run: Run, text: string) {
    const now = this.host.draft(run.owner);
    const same = now === run.draft;
    const next = insertTranscript(now, same ? run.start : now.length, same ? run.end : now.length, text);
    if (next.text === now) return null;
    this.host.setDraft(run.owner, next.text);
    return next;
  }

  private deliver(run: Run, problem: Problem | null = null, hushed = false) {
    const text = this.words(run);
    const send = run.send && !problem && !hushed;
    this.end(run);
    const idle = { ...IDLE, locale: this.state.locale };
    const next = text ? this.place(run, text) : null;
    if (!next) {
      if (hushed) return this.set(idle);
      this.host.cue?.("problem");
      return this.set({ ...idle, problem: { error: "silence", text: ERRORS.silence, kept: false } });
    }
    if (problem) {
      this.host.cue?.("problem");
      return this.set({ ...idle, problem: { ...problem, kept: true, text: problem.text || `${ERRORS[problem.error]} Your words are in the draft.` } });
    }
    if (send && text.trim() && next.text.trim() && this.host.canSend(run.owner)) {
      this.host.setDraft(run.owner, "");
      this.set(idle);
      this.host.send(next.text);
      return;
    }
    this.set(idle);
    if (!hushed) this.host.placed?.(next.cursor);
  }

  private fail(run: Run, error: SpeechError) {
    const text = this.words(run);
    this.end(run);
    const kept = !!text.trim() && !!this.place(run, text);
    this.host.cue?.("problem");
    this.set({ ...IDLE, locale: this.state.locale, problem: { error, kept, text: kept ? `${ERRORS[error]} Your words are in the draft.` : ERRORS[error] } });
  }

  private after(run: Run, ms: number, f: () => void) {
    run.timers.push(setTimeout(f, ms));
  }
  private clear(run: Run) {
    run.timers.forEach(clearTimeout);
    run.timers = [];
  }
  private stopEngine(run: Run) {
    run.turn++;
    this.clear(run);
    const e = run.engine;
    run.engine = null;
    e?.cancel();
  }
  private end(run: Run) {
    this.stopEngine(run);
    if (run.limit) clearTimeout(run.limit);
    this.run = null;
    if (current === this) current = null;
    this.letGo();
    this.host.level(0);
  }
}
