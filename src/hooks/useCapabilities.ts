import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { cloudSendWaiting } from "../lib/hosted";
import { detectMcp, withMcpAuth, type DetectedMcpServer } from "../lib/mcp";
import { detectSkills, parseSkillOrigin, type DetectedSkill, type SkillFileInput } from "../lib/skill";
import { onCapabilitiesChanged, subscribeCalmFileRefresh, subscribeFileRefresh } from "../lib/file-structure";
import { keepSame } from "../lib/keep-same";
import { afterQuiet } from "../lib/after-input";
import type { RemoteWorkspace } from "../lib/permission";
import type { McpCatalogRow, SkillFile } from "../lib/tauri";
import * as api from "../lib/tauri";

type Update<T> = Dispatch<SetStateAction<T>>;

/** Every file edit reloads these lists. An unchanged list must not render MainView. */
function keeping<T>(set: Update<T>): Update<T> {
  return (update) =>
    set((prev) => keepSame(prev, typeof update === "function" ? (update as (prev: T) => T)(prev) : update));
}

/** How long a project's lists are reused when switching back to it. */
const FRESH_MS = 20_000;

type Known = { servers?: DetectedMcpServer[]; skills?: DetectedSkill[]; at: number };
const known = new Map<string, Known>();
const homeSkills = new Map<string, { text: Promise<string>; at: number }>();

function forgetCapabilities() {
  for (const entry of known.values()) entry.at = 0;
  homeSkills.clear();
}
// Toggles and edits announce themselves here, including while no project is open.
subscribeFileRefresh(forgetCapabilities);
onCapabilitiesChanged(forgetCapabilities);

/** MCP servers and skills for the open project. A cloud project reads the paired machine. */
export function useCapabilities({
  workspace,
  remoteWorkspace,
  remoteKnown,
  linkReady,
  setMcpServers,
  setSkills,
}: {
  workspace: string;
  remoteWorkspace: RemoteWorkspace | null;
  remoteKnown: boolean;
  linkReady: boolean;
  setMcpServers: Update<DetectedMcpServer[]>;
  setSkills: Update<DetectedSkill[]>;
}) {
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
  const [skillBusy, setSkillBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const putServers = keeping(setMcpServers);
    const putSkills = keeping(setSkills);
    const entry = known.get(workspace) ?? { at: 0 };
    known.set(workspace, entry);
    // Show this project's own lists now rather than the previous project's.
    if (entry.servers) putServers(entry.servers);
    if (entry.skills) putSkills(entry.skills);
    const keepServers: Update<DetectedMcpServer[]> = (next) => {
      if (typeof next !== "function") entry.servers = next;
      putServers(next);
    };
    const keepSkills: Update<DetectedSkill[]> = (next) => {
      if (typeof next !== "function") entry.skills = next;
      putSkills(next);
    };
    const load = () => {
      if (cloudSendWaiting(Boolean(workspace), remoteKnown, remoteWorkspace, linkReady)) return;
      if (remoteWorkspace && workspace) {
        entry.at = 0;
        void loadHosted(workspace, () => cancelled, keepServers, keepSkills);
        return;
      }
      const started = Date.now();
      entry.at = -started;
      void loadLocal(workspace, () => cancelled, keepServers, keepSkills).then((ok) => {
        if (ok && !cancelled && entry.at === -started) entry.at = started;
      });
    };
    let stopLater = () => {};
    if (remoteWorkspace || !entry.servers || !entry.skills) load();
    else if (!(entry.at > 0 && Date.now() - entry.at < FRESH_MS)) stopLater = afterQuiet(load);
    let owed = false;
    const stopOwing = subscribeFileRefresh(() => {
      owed = true;
    });
    const stopRefresh = subscribeCalmFileRefresh(() => {
      stopLater();
      owed = false;
      // A load that began while this one waited may have missed the change.
      forgetCapabilities();
      load();
    });
    return () => {
      cancelled = true;
      stopOwing();
      if (owed) forgetCapabilities();
      stopLater();
      stopRefresh();
    };
  }, [workspace, remoteWorkspace, remoteKnown, linkReady, setMcpServers, setSkills]);

  return { mcpBusy, setMcpBusy, skillBusy, setSkillBusy };
}

async function loadHosted(
  workspace: string,
  isCancelled: () => boolean,
  setMcpServers: Update<DetectedMcpServer[]>,
  setSkills: Update<DetectedSkill[]>,
) {
  try {
    const remote = await api.workspaceCapabilities(workspace);
    if (isCancelled()) return;
    if (!remote) {
      setMcpServers([]);
      setSkills([]);
      return;
    }
    const home = new Map<string, string>();
    for (const entry of remote.mcp) {
      const split = entry.indexOf("\n");
      if (split <= 0) continue;
      home.set(entry.slice(0, split), entry.slice(split + 1));
    }
    const rows = await detectMcp({
      readHome: async (path) => home.get(path) ?? null,
      readWorkspace: async (path) => {
        try {
          return await api.readFile(workspace, path);
        } catch {
          return null;
        }
      },
    });
    if (isCancelled()) return;
    setMcpServers(withMcpAuth(rows, remote.auth));
    setSkills(
      detectSkills(
        remote.skills.map((file) => ({
          source: file.path,
          origin: parseSkillOrigin(file.origin, file.path),
          contents: file.contents,
        })),
        home.get(".grok/config.toml") ?? null,
      ),
    );
  } catch {
    if (!isCancelled()) {
      setMcpServers([]);
      setSkills([]);
    }
  }
}

async function loadLocal(
  workspace: string,
  isCancelled: () => boolean,
  setMcpServers: Update<DetectedMcpServer[]>,
  setSkills: Update<DetectedSkill[]>,
): Promise<boolean> {
  let ok = true;
  // Both lists load side by side.
  const servers = api.mcpCatalog(workspace).then(
    (rows) => {
      if (!isCancelled()) setMcpServers(rows.map(catalogToServer));
    },
    () => {
      ok = false;
      if (!isCancelled()) setMcpServers([]);
    },
  );
  try {
    const inputs = await localSkillInputs(workspace);
    if (isCancelled()) return false;
    const base = detectSkills(inputs, null);
    let statesKnown = true;
    let states: { name: string; enabled: boolean }[] = [];
    try {
      states = await api.skillStates(
        workspace,
        base.map((row) => row.name),
      );
    } catch {
      statesKnown = false;
    }
    if (isCancelled()) return false;
    if (!statesKnown) {
      setSkills(base);
      return false;
    }
    const enabled = new Map(states.map((row) => [row.name, row.enabled]));
    setSkills(base.map((row) => ({ ...row, enabled: enabled.get(row.name) ?? true })));
  } catch {
    ok = false;
    if (!isCancelled()) setSkills([]);
  }
  await servers;
  return ok;
}

function catalogToServer(row: McpCatalogRow): DetectedMcpServer {
  const source = row.url || row.command || row.transport;
  return {
    name: row.name,
    source,
    sources: [source],
    transport: row.transport,
    enabled: row.enabled,
    authed: row.authed,
  };
}

async function localSkillInputs(workspace: string): Promise<SkillFileInput[]> {
  const files = await api.listSkillFiles(workspace || null);
  return Promise.all(
    files.map(async (file) => ({
      source: file.path,
      origin: parseSkillOrigin(file.origin, file.path),
      contents: await skillText(workspace, file),
    })),
  );
}

async function skillText(workspace: string, file: SkillFile): Promise<string> {
  try {
    if (file.home) {
      // Every project lists the same skills from the home folder.
      let held = homeSkills.get(file.read_path);
      if (!held || Date.now() - held.at > FRESH_MS) {
        held = { text: api.readUserSkill(file.read_path), at: Date.now() };
        homeSkills.set(file.read_path, held);
        held.text.catch(() => homeSkills.delete(file.read_path));
      }
      return await held.text;
    }
    if (!workspace) return "";
    return await api.readFile(workspace, file.path);
  } catch {
    return "";
  }
}
