/** Parsed replies kept across chat switches, measured in source characters. */
export const MARKDOWN_CACHE_CHARS = 600_000;

/** Least recently used entries leave once the kept source text passes `budget`. */
export function createTextCache<T>(budget = MARKDOWN_CACHE_CHARS) {
  const entries = new Map<string, T>();
  let size = 0;
  return {
    get(key: string, make: () => T): T {
      const hit = entries.get(key);
      if (hit !== undefined) {
        entries.delete(key);
        entries.set(key, hit);
        return hit;
      }
      const made = make();
      if (key.length > budget / 4) return made;
      entries.set(key, made);
      size += key.length;
      for (const old of entries.keys()) {
        if (size <= budget) break;
        entries.delete(old);
        size -= old.length;
      }
      return made;
    },
  };
}

type Batch = { paths: Set<string>; done: Promise<Set<string>> };

/**
 * Every reply of an opened chat asks which of its paths exist. Asks made in the
 * same tick share one lookup, and a path already being looked up is not asked twice.
 */
export function createPathBatcher(look: (workspace: string, paths: string[]) => Promise<string[]>) {
  const queued = new Map<string, Batch>();
  const flying = new Map<string, Promise<Set<string>>>();
  return async function existing(workspace: string, paths: readonly string[]): Promise<Set<string>> {
    const waits = new Set<Promise<Set<string>>>();
    for (const path of paths) {
      const id = `${workspace}\0${path}`;
      let wait = flying.get(id);
      if (!wait) {
        let batch = queued.get(workspace);
        if (!batch) {
          const asked = new Set<string>();
          const done = Promise.resolve().then(async () => {
            queued.delete(workspace);
            try {
              return new Set(await look(workspace, [...asked]));
            } finally {
              for (const item of asked) flying.delete(`${workspace}\0${item}`);
            }
          });
          batch = { paths: asked, done };
          queued.set(workspace, batch);
        }
        batch.paths.add(path);
        flying.set(id, batch.done);
        wait = batch.done;
      }
      waits.add(wait);
    }
    const found = new Set<string>();
    for (const set of await Promise.all(waits)) for (const path of paths) if (set.has(path)) found.add(path);
    return found;
  };
}
