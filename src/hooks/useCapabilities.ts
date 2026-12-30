import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { cloudSendWaiting } from "../lib/hosted";
import { detectMcp, withMcpAuth, type DetectedMcpServer } from "../lib/mcp";
import { detectSkills, parseSkillOrigin, type DetectedSkill, type SkillFileInput } from "../lib/skill";
import { subscribeFileRefresh } from "../lib/file-structure";
import { keepSame } from "../lib/keep-same";
import type { RemoteWorkspace } from "../lib/permission";
import type { McpCatalogRow, SkillFile } from "../lib/tauri";
import * as api from "../lib/tauri";

type Update<T> = Dispatch<SetStateAction<T>>;

/** Every file edit reloads these lists. An unchanged list must not render MainView. */
function keeping<T>(set: Update<T>): Update<T> {
  return (update) =>
    set((prev) => keepSame(prev, typeof update === "function" ? (update as (prev: T) => T)(prev) : update));
}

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
    const load = () => {
      if (cloudSendWaiting(Boolean(workspace), remoteKnown, remoteWorkspace, linkReady)) return;
      if (remoteWorkspace && workspace) {
        void loadHosted(workspace, () => cancelled, putServers, putSkills);
        return;
      }
      void loadLocal(workspace, () => cancelled, putServers, putSkills);
    };
    load();
    const stopRefresh = subscribeFileRefresh(load);
    return () => {
      cancelled = true;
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
) {
  try {
    const rows = await api.mcpCatalog(workspace);
    if (!isCancelled()) setMcpServers(rows.map(catalogToServer));
  } catch {
    if (!isCancelled()) setMcpServers([]);
  }
  try {
    const inputs = await localSkillInputs(workspace);
    if (isCancelled()) return;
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
    if (isCancelled()) return;
    if (!statesKnown) {
      setSkills(base);
      return;
    }
    const enabled = new Map(states.map((row) => [row.name, row.enabled]));
    setSkills(base.map((row) => ({ ...row, enabled: enabled.get(row.name) ?? true })));
  } catch {
    if (!isCancelled()) setSkills([]);
  }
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
    if (file.home) return await api.readUserSkill(file.read_path);
    if (!workspace) return "";
    return await api.readFile(workspace, file.path);
  } catch {
    return "";
  }
}
