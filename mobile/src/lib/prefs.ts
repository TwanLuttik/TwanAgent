// Preferences kept on this phone.

export type AppPrefs = {
  haptics: boolean;
  /** Holds captain avatars still. */
  stillAvatars: boolean;
  /** Model for captains created here. "" uses the host's default. */
  model: string;
  /** Its name when chosen, shown before any host lists it. */
  modelName: string;
};

export const DEFAULT_PREFS: AppPrefs = { haptics: true, stillAvatars: false, model: "", modelName: "" };

export function parseAppPrefs(raw: string | null | undefined): AppPrefs {
  let o: Record<string, unknown> = {};
  try {
    const v: unknown = raw ? JSON.parse(raw) : {};
    if (v && typeof v === "object") o = v as Record<string, unknown>;
  } catch {}
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : "");
  const model = text(o.model);
  return {
    haptics: typeof o.haptics === "boolean" ? o.haptics : DEFAULT_PREFS.haptics,
    stillAvatars: o.stillAvatars === true,
    model,
    modelName: model ? text(o.modelName) : "",
  };
}

/** A small observable value that loads once and saves on every change. */
export class PrefStore<T extends object> {
  private value: T;
  private subs = new Set<() => void>();
  private early: Partial<T> | null = {};
  private save: (text: string) => void;
  readonly ready: Promise<void>;

  constructor(initial: T, load: () => Promise<string | null>, parse: (raw: string | null) => T, save: (text: string) => void) {
    this.value = initial;
    this.save = save;
    this.ready = load().catch(() => null).then((raw) => {
      const early = this.early ?? {};
      this.early = null;
      this.value = { ...parse(raw), ...early };
      if (Object.keys(early).length) this.save(JSON.stringify(this.value));
      this.tell();
    });
  }

  get = () => this.value;
  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };

  set(patch: Partial<T>) {
    this.value = { ...this.value, ...patch };
    // A change made before loading finished must not wipe the rest.
    if (this.early) this.early = { ...this.early, ...patch };
    else this.save(JSON.stringify(this.value));
    this.tell();
  }

  private tell() {
    for (const fn of this.subs) fn();
  }
}
