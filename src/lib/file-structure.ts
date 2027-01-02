const signatures = new Map<string, string>();
const dirLists = new Map<string, string[]>();
const fileLists = new Map<string, MentionFile[]>();
const listeners = new Set<() => void>();

/** Content edits. Separate from the tree signature, which misses writes to existing files. */
let refreshRevision = 0;
const refreshListeners = new Set<() => void>();

export type MentionFile = { path: string; name: string };

export function subscribeFileStructure(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Bumps when a file was written, renamed, or removed. Does not change the tree signature. */
export function fileRefreshRevision(): number {
  return refreshRevision;
}

export function subscribeFileRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => refreshListeners.delete(listener);
}

export function bumpFileRefresh(): void {
  refreshRevision += 1;
  refreshListeners.forEach((listener) => listener());
}

let fromTurn = false;

/** A running chat wrote a file or ran a command. These come in bursts. */
export function bumpTurnFileRefresh(): void {
  fromTurn = true;
  try {
    bumpFileRefresh();
  } finally {
    fromTurn = false;
  }
}

/** Least time between two background reloads that running chats ask for. */
export const TURN_REFRESH_GAP_MS = 5000;

/**
 * For costly reloads that can lag a little. The first refresh from a running chat
 * reloads at once. Later ones within the gap share one reload at its end, so the
 * last change is always seen. Any other refresh reloads immediately.
 */
export function subscribeCalmFileRefresh(
  reload: () => void,
  gapMs = TURN_REFRESH_GAP_MS,
  clock: { now: () => number; set: (run: () => void, ms: number) => unknown; clear: (id: unknown) => void } = {
    now: () => Date.now(),
    set: (run, ms) => setTimeout(run, ms),
    clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  },
): () => void {
  let last = -Infinity;
  let timer: unknown = null;
  const drop = () => {
    if (timer !== null) clock.clear(timer);
    timer = null;
  };
  const run = () => {
    drop();
    last = clock.now();
    reload();
  };
  const stop = subscribeFileRefresh(() => {
    const wait = last + gapMs - clock.now();
    if (!fromTurn || wait <= 0 || wait > gapMs) run();
    else if (timer === null) timer = clock.set(run, wait);
  });
  return () => {
    drop();
    stop();
  };
}

const capabilityListeners = new Set<() => void>();

/** This window changed a skill, an MCP server, or a file. Cached lists are out of date. */
export function noteCapabilitiesChanged(): void {
  capabilityListeners.forEach((listener) => listener());
}

export function onCapabilitiesChanged(listener: () => void): () => void {
  capabilityListeners.add(listener);
  return () => capabilityListeners.delete(listener);
}

export function fileStructureSignature(workspace: string | null): string {
  if (!workspace) return "";
  return signatures.get(workspace) ?? "";
}

export function fileStructureDirs(workspace: string | null): string[] {
  if (!workspace) return [];
  return dirLists.get(workspace) ?? [];
}

/** Files from the last tree snapshot. Empty until a snapshot publishes them. */
export function fileStructureFiles(workspace: string | null): MentionFile[] {
  if (!workspace) return [];
  return fileLists.get(workspace) ?? [];
}

/**
 * Expanded folders, plus a direct child folder the snapshot found under one
 * the user already has open. A collapsed folder is not walked further.
 */
export function dirsToList(expanded: Record<string, boolean>, known: string[]): string[] {
  const open = new Set<string>([""]);
  for (const [path, on] of Object.entries(expanded)) {
    if (on === true) open.add(path);
  }
  const visible = new Set(open);
  for (const path of known) {
    if (!path || visible.has(path)) continue;
    const slash = path.lastIndexOf("/");
    const parent = slash < 0 ? "" : path.slice(0, slash);
    if (open.has(parent)) visible.add(path);
  }
  return [...visible];
}

/** Store a new tree hash. Returns true when create, rename, delete, or move changed the tree. */
export function publishFileStructure(
  workspace: string,
  signature: string,
  dirs: string[] = [],
  files: MentionFile[] = [],
): boolean {
  dirLists.set(workspace, dirs);
  const hadFiles = fileLists.has(workspace);
  if (files.length || !hadFiles) fileLists.set(workspace, files);
  const prev = signatures.get(workspace);
  if (prev === signature && (hadFiles || files.length === 0)) return false;
  signatures.set(workspace, signature);
  // The first snapshot still has to reach listeners. Mention search reads the file list,
  // and skipping this notice leaves that list empty until the tree changes again.
  listeners.forEach((listener) => listener());
  return prev !== undefined;
}

/** The file tree shows names and kinds. A write that only changes size or time is the same listing. */
export function sameListing(
  a: readonly { name: string; path: string; kind: string }[] | undefined,
  b: readonly { name: string; path: string; kind: string }[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((row, i) => row.path === b[i].path && row.name === b[i].name && row.kind === b[i].kind);
}

export function sameListings<T extends { name: string; path: string; kind: string }>(
  a: Record<string, T[]>,
  b: Record<string, T[]>,
): boolean {
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((key) => sameListing(a[key], b[key]));
}

export function resetFileStructureForTests(): void {
  signatures.clear();
  dirLists.clear();
  fileLists.clear();
  listeners.clear();
  refreshRevision = 0;
  refreshListeners.clear();
}
