/** The last scan for nearby machines, kept after the window that asked for it closes. */
import type { LanHost, RecognizedHost } from "./tauri";

export const SCAN_KEY = "twanagent.machine-scan";
/** Reopening within this time shows the last scan without starting another. */
export const SCAN_FRESH_MS = 5 * 60_000;
/** A scan older than this is not worth showing while a new one runs. */
export const SCAN_KEEP_MS = 7 * 24 * 60 * 60_000;

export type ScanState = {
  found: LanHost[];
  recognized: RecognizedHost[];
  scanning: boolean;
  /** When the last full scan ended. 0 when there is none. */
  at: number;
};

type Deps = {
  discover: () => Promise<LanHost[]>;
  onFound: (fn: (row: LanHost) => void) => Promise<() => void>;
  recognize: (rows: { host: string; port: number }[]) => Promise<RecognizedHost[]>;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
};

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function parseScan(raw: string | null, now: number): { found: LanHost[]; at: number } {
  const none = { found: [], at: 0 };
  try {
    const data = JSON.parse(raw ?? "null") as { at?: unknown; found?: unknown } | null;
    const at = typeof data?.at === "number" ? data.at : 0;
    if (!at || at > now || now - at > SCAN_KEEP_MS || !Array.isArray(data?.found)) return none;
    const found: LanHost[] = [];
    for (const row of data.found as Partial<LanHost>[]) {
      const host = text(row?.host);
      if (!host) continue;
      const subnet = text(row.subnet);
      const os = text(row.os);
      found.push({
        host,
        port: typeof row.port === "number" && row.port > 0 ? row.port : 22,
        label: text(row.label) || host,
        ...(subnet ? { subnet } : {}),
        ...(os ? { os } : {}),
      });
    }
    return found.length ? { found, at } : none;
  } catch {
    return none;
  }
}

/** New rows join the end and known ones are updated in place. */
function merge(current: LanHost[], rows: LanHost[]): LanHost[] {
  const next = new Map(current.map((row) => [row.host, row]));
  for (const row of rows) next.set(row.host, row);
  return [...next.values()];
}

export function createMachineScan({ discover, onFound, recognize, storage, now = Date.now }: Deps) {
  let state: ScanState | null = null;
  const listeners = new Set<() => void>();
  let asked = new Set<string>();
  let askedFor = "";

  function get(): ScanState {
    if (!state) {
      let raw: string | null = null;
      try {
        raw = storage?.getItem(SCAN_KEY) ?? null;
      } catch {
        // Storage is off. The scan still lasts for this session.
      }
      state = { ...parseScan(raw, now()), recognized: [], scanning: false };
    }
    return state;
  }

  function set(patch: Partial<ScanState>) {
    state = { ...get(), ...patch };
    listeners.forEach((fn) => fn());
  }

  function forget() {
    asked = new Set();
    if (get().recognized.length) set({ recognized: [] });
  }

  /** Starts a scan, or joins the one running. Earlier machines stay listed until it ends. */
  function rescan() {
    if (get().scanning) return;
    set({ scanning: true });
    forget();
    let stop: (() => void) | undefined;
    let over = false;
    void onFound((row) => {
      if (!over) set({ found: merge(get().found, [row]) });
    })
      .then((unlisten) => {
        if (over) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    void discover()
      .then((rows) => {
        const found = merge([], Array.isArray(rows) ? rows : []);
        const at = now();
        set({ found, at, scanning: false });
        try {
          storage?.setItem(SCAN_KEY, JSON.stringify({ at, found }));
        } catch {
          // As above.
        }
      })
      .catch(() => set({ scanning: false }))
      .finally(() => {
        over = true;
        stop?.();
      });
  }

  /** Scans unless a recent scan found something. */
  function ensure() {
    const { at, found } = get();
    if (!found.length || now() - at > SCAN_FRESH_MS) rescan();
  }

  /** Looks for saved servers among the machines found. `saved` names the servers and their addresses. */
  function match(saved: string) {
    if (!saved || get().scanning) return;
    if (saved !== askedFor) {
      askedFor = saved;
      forget();
    }
    const round = asked;
    const todo = get()
      .found.map((row) => ({ host: row.host, port: row.port || 22 }))
      .filter((row) => !round.has(row.host));
    if (!todo.length) return;
    for (const row of todo) round.add(row.host);
    void recognize(todo)
      .then((rows) => {
        if (round === asked && rows?.length) set({ recognized: [...get().recognized, ...rows] });
      })
      .catch(() => {
        for (const row of todo) round.delete(row.host);
      });
  }

  return {
    get,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    ensure,
    rescan,
    match,
  };
}

/** `just now`, `5 min ago`, `2 h ago`. */
export function scannedAgo(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}
