import { useLayoutEffect, useRef, useState } from "react";

/** One function for the life of the component that calls the latest `fn`. For event handlers only. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableCallback<F extends (...args: any[]) => any>(fn: F): F {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  const [stable] = useState(() => ((...args: Parameters<F>) => latest.current(...args)) as F);
  return stable;
}
