import { createContext, useContext, useEffect, useState, useSyncExternalStore, type RefObject } from "react";
import { AppState, Dimensions, type ViewInstance } from "react-native";
import { CAPTAIN_AVATAR_FRAME_MS, CAPTAIN_AVATAR_FRAMES, type CaptainAvatarColor } from "../lib/avatar";
import { bake, SHEET_COLS } from "../lib/avatar-sprite";

type Timer = ReturnType<typeof setInterval> | null;

// Foreground

const shown = (s: string | null | undefined) => s !== "background" && s !== "inactive";
let foreground = shown(AppState.currentState);
const lifeSubs = new Set<() => void>();
AppState.addEventListener("change", (s) => {
  const next = shown(s);
  if (next === foreground) return;
  foreground = next;
  sync();
  lifeSubs.forEach((f) => f());
});
const subscribeLife = (f: () => void) => {
  lifeSubs.add(f);
  return () => void lifeSubs.delete(f);
};
export const useForeground = () => useSyncExternalStore(subscribeLife, () => foreground);

/** True while something opaque covers the avatars below. */
export const AvatarsCovered = createContext(false);
export const useCovered = (covered: boolean) => useContext(AvatarsCovered) || covered;

// Clock. Every moving avatar steps on one timer, as on the desktop.

export const currentFrame = () => Math.floor(Date.now() / CAPTAIN_AVATAR_FRAME_MS) % CAPTAIN_AVATAR_FRAMES;

const players = new Set<(frame: number) => void>();
const watchers = new Set<() => void>();
let clock: Timer = null;
let watch: Timer = null;
const WATCH_MS = 400;

function sync() {
  if (foreground && players.size && !clock) {
    clock = setInterval(() => {
      const f = currentFrame();
      players.forEach((p) => p(f));
    }, CAPTAIN_AVATAR_FRAME_MS);
  } else if (clock && (!foreground || !players.size)) {
    clearInterval(clock);
    clock = null;
  }
  if (foreground && watchers.size && !watch) watch = setInterval(() => watchers.forEach((w) => w()), WATCH_MS);
  else if (watch && (!foreground || !watchers.size)) {
    clearInterval(watch);
    watch = null;
  }
}

/** Calls `paint` now and on every frame while `on`. */
export function useAvatarClock(on: boolean, paint: (frame: number) => void) {
  useEffect(() => {
    if (!on) return;
    paint(currentFrame());
    players.add(paint);
    sync();
    return () => {
      players.delete(paint);
      sync();
    };
  }, [on, paint]);
}

/** Whether the view is inside the window, uncovered, and the app is in front. */
export function useOnScreen(ref: RefObject<ViewInstance | null>, wanted: boolean): boolean {
  const covered = useContext(AvatarsCovered);
  const front = useForeground();
  const [inside, setInside] = useState(false);
  const live = wanted && !covered && front;
  useEffect(() => {
    if (!live) return;
    let gone = false;
    const look = () => {
      const node = ref.current;
      if (!node) return;
      node.measureInWindow((x, y, w, h) => {
        if (gone) return;
        const win = Dimensions.get("window");
        // An empty box means the measure failed; keep playing rather than freeze.
        setInside(!w || !h || (x < win.width && y < win.height && x + w > 0 && y + h > 0));
      });
    };
    look();
    watchers.add(look);
    sync();
    return () => {
      gone = true;
      watchers.delete(look);
      sync();
    };
  }, [live, ref]);
  return live && inside;
}

// Sprites

const keyOf = (color: CaptainAvatarColor, seed: number, cell: number) => `${color.from}|${color.to}|${seed}|${cell}`;

const stills = new Map<string, string>();
export function stillSprite(color: CaptainAvatarColor, seed: number, cell: number): string {
  const key = keyOf(color, seed, cell);
  let uri = stills.get(key);
  if (!uri) {
    const job = bake(color, seed, cell, 1, 1);
    let step = job.next();
    while (!step.done) step = job.next();
    uri = step.value;
    if (stills.size >= 64) stills.delete(stills.keys().next().value!);
    stills.set(key, uri);
  }
  return uri;
}

type Job = { key: string; work: Generator<void, string, void>; waiting: Set<(uri: string) => void> };
const sheets = new Map<string, string>();
const jobs = new Map<string, Job>();
let baking = false;
const SLICE_MS = 8;

function slice() {
  baking = false;
  let job: Job | undefined;
  for (const j of jobs.values()) {
    if (j.waiting.size) {
      job = j;
      break;
    }
  }
  if (!job) return;
  const until = Date.now() + SLICE_MS;
  do {
    const step = job.work.next();
    if (step.done) {
      jobs.delete(job.key);
      if (sheets.size >= 16) sheets.delete(sheets.keys().next().value!);
      sheets.set(job.key, step.value);
      const uri = step.value;
      job.waiting.forEach((f) => f(uri));
      break;
    }
  } while (Date.now() < until);
  schedule();
}

function schedule() {
  if (baking) return;
  baking = true;
  setTimeout(slice, 8);
}

/** The baked loop, or null until it is ready. Baking only runs while `wanted`. */
export function useSpriteSheet(color: CaptainAvatarColor, seed: number, cell: number, wanted: boolean): string | null {
  const key = keyOf(color, seed, cell);
  const [held, setHeld] = useState<{ key: string; uri: string } | null>(null);
  const uri = held?.key === key ? held.uri : (sheets.get(key) ?? null);
  useEffect(() => {
    if (!wanted) return;
    const done = (u: string) => setHeld((h) => (h?.key === key ? h : { key, uri: u }));
    const ready = sheets.get(key);
    if (ready) return done(ready);
    let job = jobs.get(key);
    if (!job) {
      job = { key, work: bake(color, seed, cell, CAPTAIN_AVATAR_FRAMES, SHEET_COLS), waiting: new Set() };
      jobs.set(key, job);
    }
    const mine = job;
    mine.waiting.add(done);
    schedule();
    return () => {
      mine.waiting.delete(done);
      // A half-baked sheet holds megabytes, so let it go when nobody waits.
      if (!mine.waiting.size && jobs.get(key) === mine) jobs.delete(key);
    };
  }, [key, color, seed, cell, wanted]);
  return uri;
}
