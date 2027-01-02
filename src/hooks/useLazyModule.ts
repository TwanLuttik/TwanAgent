import { useEffect, useReducer, useState } from "react";
import type { LazyModule } from "../lib/lazy-module";

/**
 * The module, loading it when `wanted`. Unlike `React.lazy`, a module that was
 * preloaded renders in the same frame, with no fallback and no delayed reveal.
 * A failed load is thrown to the nearest error boundary.
 */
export function useLazyModule<T>(module: LazyModule<T>, wanted = true): T | null {
  const [, arrived] = useReducer((n: number) => n + 1, 0);
  const [failure, setFailure] = useState<{ err: unknown } | null>(null);
  const held = module.get();
  const missing = wanted && held === null;
  useEffect(() => {
    if (!missing) return;
    let gone = false;
    module.load().then(
      () => {
        if (!gone) arrived();
      },
      (err) => {
        if (!gone) setFailure({ err });
      },
    );
    return () => {
      gone = true;
    };
  }, [module, missing]);
  if (failure && missing) throw failure.err;
  return held;
}
