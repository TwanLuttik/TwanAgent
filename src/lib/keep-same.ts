export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let count = 0;
  for (const key in left) {
    if (left[key] === undefined) continue;
    count++;
    if (!sameData(left[key], right[key])) return false;
  }
  for (const key in right) if (right[key] !== undefined) count--;
  return count === 0;
}

/**
 * Only for plain data, such as a backend reply. A refresh that found nothing new
 * returns the object already held, so state and memos built on it stay put.
 */
export function keepSame<T>(prev: T, next: T): T {
  return sameData(prev, next) ? prev : next;
}

/** `keepSame` as a state update. */
export function keepSameAs<T>(next: T): (prev: T) => T {
  return (prev) => keepSame(prev, next);
}
