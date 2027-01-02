// Preferences kept on this phone.

export type AppPrefs = {
  haptics: boolean;
  /** Holds captain avatars still. */
  stillAvatars: boolean;
  /** Model for captains created here. "" uses the host's default. */
  model: string;
  /** Its name when chosen, shown before any host lists it. */
  modelName: string;
  /** Notifications. They show only once iOS allows them too. */
  alerts: boolean;
  alertReplies: boolean;
  alertAttention: boolean;
  alertFailures: boolean;
  /** Keeps following work started here, with the system's progress view. */
  keepWatching: boolean;
  /** Shows active work on the Lock Screen and in the Dynamic Island. */
  liveActivity: boolean;
};

export const DEFAULT_PREFS: AppPrefs = { haptics: true, stillAvatars: false, model: "", modelName: "", alerts: true, alertReplies: true, alertAttention: true, alertFailures: true, keepWatching: false, liveActivity: true };

export function parseAppPrefs(raw: string | null | undefined): AppPrefs {
  let o: Record<string, unknown> = {};
  try {
    const v: unknown = raw ? JSON.parse(raw) : {};
    if (v && typeof v === "object") o = v as Record<string, unknown>;
  } catch {}
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : "");
  const model = text(o.model);
  const flag = (k: "haptics" | "alerts" | "alertReplies" | "alertAttention" | "alertFailures" | "keepWatching" | "liveActivity") => (typeof o[k] === "boolean" ? (o[k] as boolean) : DEFAULT_PREFS[k]);
  return {
    haptics: flag("haptics"),
    alerts: flag("alerts"),
    alertReplies: flag("alertReplies"),
    alertAttention: flag("alertAttention"),
    alertFailures: flag("alertFailures"),
    keepWatching: flag("keepWatching"),
    liveActivity: flag("liveActivity"),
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
  private read: () => Promise<void>;
  private failed = false;
  ready: Promise<void>;

  constructor(initial: T, load: () => Promise<string | null>, parse: (raw: string | null) => T, save: (text: string) => void) {
    this.value = initial;
    this.save = save;
    this.read = () =>
      load().then(
        (raw) => {
          const early = this.early ?? {};
          this.early = null;
          this.failed = false;
          this.value = { ...parse(raw), ...early };
          if (Object.keys(early).length) this.save(JSON.stringify(this.value));
          this.tell();
        },
        () => {
          // Unreadable for now. Defaults must not overwrite what is stored.
          this.failed = true;
        },
      );
    this.ready = this.read();
  }

  /** Whether the stored value was read. */
  get loaded() {
    return this.early === null;
  }

  /** Tries again after a failed read. */
  reload(): Promise<void> {
    if (this.failed) {
      this.failed = false;
      this.ready = this.read();
    }
    return this.ready;
  }

  get = () => this.value;
  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };

  set(patch: Partial<T>) {
    this.value = { ...this.value, ...patch };
    // A change made before loading finished must not wipe the rest.
    if (this.early) {
      this.early = { ...this.early, ...patch };
      void this.reload();
    }
    else this.save(JSON.stringify(this.value));
    this.tell();
  }

  private tell() {
    for (const fn of this.subs) fn();
  }
}
