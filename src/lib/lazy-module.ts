import { afterQuiet } from "./after-input.ts";

/** Code kept out of the startup bundle. It loads once and is then at hand synchronously. */
export type LazyModule<T> = {
  /** The module when it has arrived. */
  get: () => T | null;
  /** Loads the module. A failed load is forgotten, so the next call tries again. */
  load: () => Promise<T>;
};

export function lazyModule<T>(fetch: () => Promise<T>): LazyModule<T> {
  let held: T | null = null;
  let pending: Promise<T> | null = null;
  return {
    get: () => held,
    load: () => {
      if (held !== null) return Promise.resolve(held);
      pending ??= fetch().then(
        (value) => {
          held = value;
          pending = null;
          return value;
        },
        (err) => {
          pending = null;
          throw err;
        },
      );
      return pending;
    },
  };
}

/**
 * Runs `start` with the module: at once when it is loaded, otherwise when it arrives.
 * The returned function cleans up, or cancels a start still waiting.
 */
export function withModule<T>(module: LazyModule<T>, start: (value: T) => (() => void) | void): () => void {
  const now = module.get();
  if (now !== null) return start(now) || (() => {});
  let gone = false;
  let stop: (() => void) | void;
  module.load().then(
    (value) => {
      if (!gone) stop = start(value);
    },
    (err) => console.error("could not load part of the app", err),
  );
  return () => {
    gone = true;
    if (stop) stop();
  };
}

/** How long after startup background loading begins, and the pause between two modules. */
export const PRELOAD_DELAY_MS = 1500;
const PRELOAD_GAP_MS = 400;

/** Loads modules one at a time once the window has settled, so opening them later is instant. */
export function preloadWhenIdle(modules: readonly LazyModule<unknown>[], delayMs = PRELOAD_DELAY_MS): () => void {
  let gone = false;
  let cancel = () => {};
  const next = (index: number, wait: number) => {
    if (gone || index >= modules.length) return;
    cancel = afterQuiet(() => {
      void modules[index]
        .load()
        .catch(() => undefined)
        .then(() => next(index + 1, PRELOAD_GAP_MS));
    }, wait);
  };
  next(0, delayMs);
  return () => {
    gone = true;
    cancel();
  };
}
