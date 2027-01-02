import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { SetupDone } from "../hooks/useServerSetup";
import { useHostWatch } from "../hooks/useHostWatch";
import { useServersGuard } from "../hooks/useServersGuard";
import { cn } from "../lib/cn";
import { applyLiveSample, mergeHostPull } from "../lib/host-stats";
import { createFeedTracker } from "../lib/host-watch";
import { detectMcp, withMcpAuth, type DetectedMcpServer } from "../lib/mcp";
import { unreleasedWarning } from "../lib/mobile-access";
import { guardLeaving } from "../lib/overlay";
import { hostLabel, selectedAfterReload } from "../lib/server-add";
import { statusErrorOnDialog } from "../lib/server-error";
import {
  forgetServerReach,
  rememberServerReach,
  rememberServerStatus,
  serverReachSnapshot,
  shownInstall,
  subscribeServerReach,
} from "../lib/server-reach";
import * as api from "../lib/tauri";
import type { AgentServer, RemoteProject, ServerCli, ServerHost, ServerInstallStatus, ServerProject, ServerProviderKeys, ServerStorage, SshDefaults } from "../lib/tauri";
import { useApp } from "../state/app-state";
import { Notice, PROVIDERS, surface, ThisComputer, type CopyProgress, type LocalKeys, type ProviderId } from "./servers/ServerChrome";
import { ServerDetail } from "./servers/ServerDetail";
import { NoServers, reachOf, ServerRow, type InstallView } from "./servers/ServerRow";
import { ServerSetupFlow } from "./servers/ServerSetupFlow";
import { LeavePrompt } from "./servers/ServersHeader";
import { UnreleasedPrompt } from "./servers/UnreleasedPrompt";
import { Symbol } from "./Symbol";
import { Button, InHeader, ScreenDialogBody } from "./ui";
import { useInnerEscape } from "./ui/dialog";

type Screen = { step: "list" } | { step: "detail" } | { step: "connect"; moving: AgentServer | null };

const NO_LOCAL_KEYS: LocalKeys = { xai: null, anthropic: null, minimax: null, openai: null, deepseek: null };

function providerLabel(id: ProviderId): string {
  return PROVIDERS.find((provider) => provider.id === id)?.label ?? id;
}

/** "Grok", "Grok and Claude", or "Grok, Claude, and MiniMax". */
function joinLabels(ids: ProviderId[]): string {
  const labels = ids.map(providerLabel);
  if (labels.length <= 1) return labels[0] ?? "";
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function keySyncNotice(copied: ProviderId[], keys: ServerProviderKeys): string {
  const replaced = copied.filter((id) => keys.replaced?.[id]);
  const fresh = copied.filter((id) => !keys.replaced?.[id]);
  const parts: string[] = [];
  if (fresh.length === 1) parts.push(`Synced the ${providerLabel(fresh[0])} key to the server.`);
  else if (fresh.length > 1) parts.push(`Synced the ${joinLabels(fresh)} keys to the server.`);
  if (replaced.length === 1) parts.push(`Replaced the ${providerLabel(replaced[0])} key already on the server.`);
  else if (replaced.length > 1) parts.push(`Replaced the ${joinLabels(replaced)} keys already on the server.`);
  return parts.join(" ");
}

function drop<T>(set: Dispatch<SetStateAction<Record<string, T>>>, id: string) {
  set((prev) => {
    const next = { ...prev };
    delete next[id];
    return next;
  });
}

/**
 * TwanAgent servers, as a page of Settings. A row appears only after the server program
 * is installed and a token is saved.
 */
export function ServersPane({
  onClose,
  open,
  onOpenProject,
}: {
  onClose?: () => void;
  /** False while the dialog around this page is closing. */
  open: boolean;
  /** Local mount path returned after the remote folder is registered. */
  onOpenProject: (path: string, name: string) => void;
}) {
  const { setFlash } = useApp();
  const [screen, setScreen] = useState<Screen>({ step: "list" });
  const { step } = screen;
  const moving = screen.step === "connect" ? screen.moving : null;
  const stepRef = useRef(step);
  stepRef.current = step;
  const [saved, setSaved] = useState<AgentServer[]>([]);
  const [projects, setProjects] = useState<RemoteProject[]>([]);
  const [liveProjects, setLiveProjects] = useState<Record<string, ServerProject[]>>({});
  const [projectsLoading, setProjectsLoading] = useState<Record<string, boolean>>({});
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [storageById, setStorageById] = useState<Record<string, ServerStorage>>({});
  const [hostById, setHostById] = useState<Record<string, ServerHost | null>>({});
  const [hostPending, setHostPending] = useState<Record<string, boolean>>({});
  const [feeds] = useState(createFeedTracker);
  const [gitById, setGitById] = useState<Record<string, boolean | "checking">>({});
  const [windowsById, setWindowsById] = useState<Record<string, boolean>>({});
  const [keysById, setKeysById] = useState<Record<string, ServerProviderKeys>>({});
  const [clisById, setClisById] = useState<Record<string, ServerCli[]>>({});
  const [updatingCli, setUpdatingCli] = useState("");
  const [localKeys, setLocalKeys] = useState<LocalKeys>(NO_LOCAL_KEYS);
  const [defaults, setDefaults] = useState<SshDefaults>({ user: "", key_path: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unreleased, setUnreleased] = useState<{ id: string; mode: "keep" | "wipe" | "rotate"; text: string } | null>(null);
  const [installs, setInstalls] = useState<Record<string, InstallView>>({});
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const installsRef = useRef(installs);
  installsRef.current = installs;
  // Bumped when a server moves, so a late answer from its old address is ignored.
  const moves = useRef<Record<string, number>>({});
  const [copyById, setCopyById] = useState<Record<string, CopyProgress>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const [listReady, setListReady] = useState(false);
  const reach = useSyncExternalStore(subscribeServerReach, serverReachSnapshot, serverReachSnapshot);
  const [mcpName, setMcpName] = useState("");
  const [localMcp, setLocalMcp] = useState<DetectedMcpServer[]>([]);
  const guard = useServersGuard({ open, onClose });
  const body = useRef<HTMLDivElement>(null);

  function go(next: Screen, id?: string) {
    // A list that lands before the next render must already see this step.
    stepRef.current = next.step;
    if (id) {
      selectedRef.current = id;
      setSelectedId(id);
    }
    setError(null);
    setScreen(next);
  }

  function reload() {
    // The saved list is local. Show it before any host is asked whether it is up.
    void api
      .listAgentServers()
      .then((rows) => {
        setListReady(true);
        setSaved(rows);
        setSelectedId((current) => selectedAfterReload(stepRef.current, current, rows));
        // Each host answers on its own. Waiting in a line held the whole screen.
        for (const row of rows) {
          if (serverReachSnapshot()[row.id]?.online) {
            loadProjects(row.id);
            if (row.paired) loadHost(row.id);
          }
          void checkInstall(row.id).then((status) => {
            if (status?.online) {
              loadProjects(row.id);
              if (row.paired && status.installed) loadHost(row.id);
            }
          });
        }
      })
      .catch((err) => {
        setListReady(true);
        setError(String(err));
      });
    loadSavedProjects();
  }

  function loadSavedProjects() {
    void api.listRemoteProjects().then(setProjects).catch(() => setProjects([]));
  }

  /** True while the server still sits at the address this call started from. */
  function sameSpot(id: string) {
    const at = moves.current[id] ?? 0;
    return () => (moves.current[id] ?? 0) === at;
  }

  function loadProjects(id: string) {
    const fresh = sameSpot(id);
    setProjectsLoading((prev) => ({ ...prev, [id]: true }));
    void api
      .serverProjects(id)
      .then((rows) => fresh() && setLiveProjects((prev) => ({ ...prev, [id]: rows })))
      .catch(() => fresh() && setLiveProjects((prev) => ({ ...prev, [id]: prev[id] ?? [] })))
      .finally(() => fresh() && setProjectsLoading((prev) => ({ ...prev, [id]: false })));
  }

  function loadHost(id: string) {
    const fresh = sameSpot(id);
    setHostPending((prev) => (prev[id] === false ? prev : { ...prev, [id]: true }));
    void api
      .serverHost(id)
      .then((row) => fresh() && setHostById((prev) => ({ ...prev, [id]: mergeHostPull(row, prev[id]) })))
      .catch(() => fresh() && setHostById((prev) => (prev[id]?.live?.length ? prev : { ...prev, [id]: null })))
      .finally(() => fresh() && setHostPending((prev) => ({ ...prev, [id]: false })));
  }

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | undefined;
    void api
      .onServerHost((event) => {
        if (gone) return;
        const row = savedRef.current.find((item) => item.machine_id === event.machine_id);
        if (!row) return;
        // The stream restarted, so fill in what was missed meanwhile.
        if (feeds.heard(row.id, event.feed, Date.now())) loadHost(row.id);
        setHostById((prev) => ({ ...prev, [row.id]: applyLiveSample(prev[row.id], event.sample, event.details) }));
        setHostPending((prev) => (prev[row.id] === false ? prev : { ...prev, [row.id]: false }));
      })
      .then((stop) => {
        if (gone) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);

  /** Pull history for every reachable server that no change stream covers. */
  function refreshHosts() {
    for (const row of savedRef.current) {
      const status = installsRef.current[row.id];
      if (!row.paired || feeds.covered(row.id, Date.now())) continue;
      if (status && typeof status !== "string" && status.online && status.installed) loadHost(row.id);
    }
  }

  const hostIds = open ? saved.filter((row) => row.paired).map((row) => row.id) : [];
  const hostVisible = useHostWatch(hostIds, () => {
    feeds.clear();
    refreshHosts();
  });

  useEffect(() => {
    if (!open || !hostVisible) return;
    const timer = window.setInterval(refreshHosts, 30_000);
    return () => window.clearInterval(timer);
  }, [open, hostVisible]);

  function loadStorage(id: string) {
    const fresh = sameSpot(id);
    loadProjects(id);
    setGitById((prev) => ({ ...prev, [id]: "checking" }));
    void api
      .serverGit(id)
      .then((row) => {
        if (!fresh()) return;
        setGitById((prev) => ({ ...prev, [id]: row.installed }));
        setWindowsById((prev) => ({ ...prev, [id]: row.windows === true }));
      })
      .catch(() => fresh() && setGitById((prev) => ({ ...prev, [id]: false })));
    void api
      .serverStorage(id)
      .then((row) => fresh() && setStorageById((prev) => ({ ...prev, [id]: row })))
      .catch(() => undefined);
    loadHost(id);
    void api
      .serverProviderKeys(id)
      .then((row) => fresh() && setKeysById((prev) => ({ ...prev, [id]: row })))
      .catch(() => undefined);
    void api
      .serverClis(id)
      .then((rows) => fresh() && setClisById((prev) => ({ ...prev, [id]: rows })))
      .catch(() => undefined);
  }

  function forgetReads(id: string) {
    moves.current[id] = (moves.current[id] ?? 0) + 1;
    forgetServerReach(id);
    drop(setInstalls, id);
    feeds.forget(id);
    drop(setHostById, id);
    drop(setHostPending, id);
    drop(setLiveProjects, id);
    drop(setProjectsLoading, id);
    drop(setStorageById, id);
    drop(setGitById, id);
    drop(setWindowsById, id);
    drop(setKeysById, id);
    drop(setClisById, id);
    drop(setCopyById, id);
  }

  async function checkInstall(id: string): Promise<ServerInstallStatus | null> {
    const fresh = sameSpot(id);
    setInstalls((prev) => {
      if (prev[id] && prev[id] !== "checking") return prev;
      if (serverReachSnapshot()[id]) return prev;
      return { ...prev, [id]: "checking" };
    });
    try {
      const status = await api.agentServerStatus(id);
      if (!fresh()) return null;
      rememberServerStatus(id, status);
      setInstalls((prev) => ({ ...prev, [id]: status }));
      return status;
    } catch (err) {
      if (!fresh()) return null;
      // The install read failed. That is not the port check, so a live machine stays up.
      const stillUp = serverReachSnapshot()[id]?.online === true;
      setInstalls((prev) => ({
        ...prev,
        [id]: { installed: false, version: "", path: "", online: stillUp },
      }));
      // The list check runs for every saved server. Its failure must not appear under
      // a different machine on the add screen.
      if (statusErrorOnDialog(stepRef.current, selectedRef.current, id)) setError(String(err));
      return null;
    }
  }

  async function installBinary(row: AgentServer) {
    setInstalls((prev) => ({ ...prev, [row.id]: "copying" }));
    setCopyById((prev) => ({ ...prev, [row.id]: { phase: "reading", sent: 0, total: 0 } }));
    setError(null);
    try {
      const status = await api.installAgentBinary(row.id);
      rememberServerStatus(row.id, status);
      setInstalls((prev) => ({ ...prev, [row.id]: status }));
      if (status.installed) loadStorage(row.id);
      // Windows hosts pair as part of the install.
      if (!row.paired && status.paired) {
        markPaired(row.id);
        loadHost(row.id);
      }
    } catch (err) {
      setError(String(err));
      void checkInstall(row.id);
    }
  }

  function leaveSetup() {
    if (moving) openServer(moving.id);
    else go({ step: "list" });
  }

  useEffect(() => {
    let stop: (() => void) | undefined;
    void api.onInstallProgress((event) => {
      setCopyById((prev) => ({ ...prev, [event.id]: { phase: event.phase, sent: event.sent, total: event.total } }));
    }).then((unlisten) => {
      stop = unlisten;
    });
    return () => stop?.();
  }, []);

  useEffect(() => {
    reload();
    void Promise.all([
      api.keyStatus(),
      api.anthropicKeyStatus(),
      api.minimaxKeyStatus(),
      api.openAiKeyStatus(),
      api.deepSeekKeyStatus(),
    ])
      .then(([xai, anthropic, minimax, openai, deepseek]) => setLocalKeys({ xai, anthropic, minimax, openai, deepseek }))
      .catch(() => undefined);
    void api.sshDefaults().then(setDefaults).catch(() => undefined);
    void detectMcp({
      readHome: async (path) => {
        try {
          return await api.readUserMcp(path);
        } catch {
          return null;
        }
      },
    })
      .then(async (rows) => {
        let authed: string[] = [];
        try {
          authed = await api.mcpAuthNames();
        } catch {
          authed = [];
        }
        setLocalMcp(withMcpAuth(rows, authed));
      })
      .catch(() => setLocalMcp([]));
  }, []);

  function openServer(id: string) {
    go({ step: "detail" }, id);
    loadStorage(id);
  }

  function startSetup(server: AgentServer | null) {
    go({ step: "connect", moving: server });
  }

  function finishSetup({ server, how }: SetupDone) {
    const before = savedRef.current.find((row) => row.id === server.id);
    setListReady(true);
    setSaved((rows) =>
      rows.some((row) => row.id === server.id) ? rows.map((row) => (row.id === server.id ? server : row)) : [server, ...rows],
    );
    if (how !== "opened") {
      forgetReads(server.id);
      rememberServerReach(server.id, true);
      void checkInstall(server.id);
    }
    if (how === "moved") {
      loadSavedProjects();
      const same = before && before.host === server.host && before.port === server.port;
      setFlash({ kind: "ok", text: same ? `Saved the login for ${server.name}.` : `${server.name} now connects to ${hostLabel(server)}.` });
    } else if (how === "added") {
      setFlash({ kind: "ok", text: `Added ${server.name}.` });
    }
    openServer(server.id);
  }

  function keysCopied(id: string, copied: ProviderId[], keys: ServerProviderKeys) {
    setKeysById((prev) => ({ ...prev, [id]: keys }));
    setFlash({ kind: "ok", text: keySyncNotice(copied, keys) });
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const markPaired = (id: string) => setSaved((rows) => rows.map((item) => (item.id === id ? { ...item, paired: true } : item)));

  function forget(row: AgentServer, mode: "keep" | "wipe" | "rotate", force = false) {
    return run(async () => {
      try {
        await api.removeAgentServer(row.id, mode, force);
      } catch (err) {
        const text = unreleasedWarning(err);
        setUnreleased(text ? { id: row.id, mode, text } : null);
        if (text) return;
        throw err;
      }
      setUnreleased(null);
      if (mode === "rotate") {
        markPaired(row.id);
        setFlash({
          kind: "ok",
          text: `Rotated the token. ${ThisComputer()} stays signed in. Other computers need to pair again.`,
        });
        return;
      }
      setSaved((rows) => rows.filter((item) => item.id !== row.id));
      forgetReads(row.id);
      setSelectedId(null);
      go({ step: "list" });
    });
  }

  const selected = saved.find((row) => row.id === selectedId) ?? null;
  const view = step === "detail" && !selected ? "list" : step;
  const up = saved.filter((row) => reachOf(shownInstall(installs[row.id], reach[row.id]), reach[row.id]?.online ?? null).online).length;
  // Escape steps back out of a page before it closes the dialog.
  useInnerEscape(body, view !== "list", () => {
    if (view === "detail") go({ step: "list" });
    else guard.dismiss("escape");
  });
  const leaving = useRef({ dismiss: guard.dismiss, deeper: view !== "list" });
  leaving.current = { dismiss: guard.dismiss, deeper: view !== "list" };
  useLayoutEffect(
    () =>
      guardLeaving({
        dismiss: (by) => leaving.current.dismiss(by),
        // Keep focus where it is, in case this click is refused.
        keepsFocus: () => leaving.current.deeper,
      }),
    [],
  );

  return (
    <>
      {view === "list" && saved.length ? (
        <>
          <InHeader at="note">
            <span className="text-[12px] text-muted tabular-nums">{up} of {saved.length} online</span>
          </InHeader>
          <InHeader at="actions">
            <Button size="sm" variant="primary" className="mr-1" onClick={() => startSetup(null)}>
              <Symbol name="plus" className="size-3.5" />
              Add server
            </Button>
          </InHeader>
        </>
      ) : null}
      <div ref={body} className="flex min-h-0 flex-1 flex-col">
      <ScreenDialogBody key={view}>
        <div className={cn("@container mx-auto grid w-full grid-cols-[minmax(0,1fr)] gap-6 pb-4", view === "connect" && "max-w-[600px] pt-3")}>
          {view === "list" ? (
            <>
              {error ? (
                <Notice tone="err" role="alert">
                  {error}
                </Notice>
              ) : null}
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
                {!listReady ? (
                  [0, 1].map((index) => <div key={index} aria-hidden className={cn(surface, "h-[72px] animate-pulse")} />)
                ) : saved.length === 0 ? (
                  <NoServers onAdd={() => startSetup(null)} />
                ) : (
                  saved.map((row) => (
                    <ServerRow
                      key={row.id}
                      row={row}
                      status={shownInstall(installs[row.id], reach[row.id])}
                      reach={reach[row.id]?.online ?? null}
                      projects={(liveProjects[row.id] ?? projects.filter((project) => project.machine_id === row.machine_id)).length}
                      host={hostById[row.id]}
                      hostPending={hostPending[row.id] === true}
                      onOpen={() => openServer(row.id)}
                      onMove={() => startSetup(row)}
                    />
                  ))
                )}
              </div>
            </>
          ) : null}
          {view === "detail" && selected && unreleased?.id === selected.id ? (
            <UnreleasedPrompt text={unreleased.text} busy={busy} onCancel={() => setUnreleased(null)} onConfirm={() => void forget(selected, unreleased.mode, true)} />
          ) : null}
          {view === "detail" && selected ? (
            <ServerDetail
              key={selected.id}
              row={selected}
              status={shownInstall(installs[selected.id], reach[selected.id])}
              reach={reach[selected.id]?.online ?? null}
              projects={liveProjects[selected.id] ?? []}
              projectsLoading={projectsLoading[selected.id] ?? false}
              copy={copyById[selected.id] ?? null}
              openingPath={openingPath}
              error={error}
              onOpenProject={(project) => {
                const machineId = selected.machine_id?.trim() ?? "";
                if (openingPath) return;
                if (!machineId) {
                  setError("This server is not linked to a machine yet.");
                  return;
                }
                setOpeningPath(project.remote_path);
                setError(null);
                void api
                  .createRemoteProject(project.name, machineId, project.remote_path)
                  .then((path) => {
                    if (!path) throw new Error("The server did not return a project to open.");
                    onOpenProject(path, project.name);
                    guard.close();
                  })
                  .catch((err) => {
                    setError(String(err));
                    setOpeningPath(null);
                  });
              }}
              storage={storageById[selected.id] ?? null}
              host={hostById[selected.id]}
              hostPending={hostPending[selected.id] === true}
              git={gitById[selected.id] ?? "checking"}
              windows={windowsById[selected.id] === true}
              onInstallGit={() =>
                void run(async () => {
                  const row = await api.installServerGit(selected.id);
                  setGitById((prev) => ({ ...prev, [selected.id]: row.installed }));
                })
              }
              keys={keysById[selected.id] ?? null}
              localKeys={localKeys}
              clis={clisById[selected.id] ?? null}
              updatingCli={updatingCli}
              onUpdateCli={(provider) => {
                const serverId = selected.id;
                setUpdatingCli(provider);
                setError(null);
                void api
                  .updateServerCli(serverId, provider)
                  .then((next) => {
                    setClisById((prev) => ({
                      ...prev,
                      [serverId]: (prev[serverId] ?? []).map((row) => (row.id === next.id ? next : row)),
                    }));
                  })
                  .catch((err) => setError(String(err)))
                  .finally(() => setUpdatingCli(""));
              }}
              busy={busy}
              guard={guard.report}
              onBack={() => go({ step: "list" })}
              onInstall={() => void installBinary(selected)}
              onPair={() =>
                void run(async () => {
                  await api.pairAgentServer(selected.id);
                  markPaired(selected.id);
                  loadStorage(selected.id);
                })
              }
              onRemove={() => void forget(selected, "keep")}
              onWipe={() => void forget(selected, "wipe")}
              onRotate={() => void forget(selected, "rotate")}
              onMove={() => startSetup(selected)}
              onRecheck={async () => {
                setError(null);
                const status = await checkInstall(selected.id);
                if (status?.online) loadStorage(selected.id);
              }}
              mcpName={mcpName}
              localMcp={localMcp}
              onMcpName={setMcpName}
              mountPaths={projects
                .filter((project) => selected.machine_id && project.machine_id === selected.machine_id)
                .map((project) => project.mount_path)}
              onRename={async (name) => {
                try {
                  const row = await api.renameAgentServer(selected.id, name);
                  setSaved((rows) => rows.map((item) => (item.id === row.id ? row : item)));
                  setError(null);
                } catch (err) {
                  setError(String(err));
                  throw err;
                }
              }}
              onSyncCapabilities={() =>
                void run(async () => {
                  await api.syncServerCapabilities(selected.id, mcpName || undefined);
                  setFlash({ kind: "ok", text: `Synced MCP servers and skills to ${selected.name}.` });
                })
              }
              onCopyKeys={(ids) =>
                void run(async () => {
                  keysCopied(selected.id, ids, await api.copyServerProviderKeys(selected.id, ids, true));
                })
              }
            />
          ) : null}
          {view === "connect" ? (
            <ServerSetupFlow
              moving={moving}
              saved={saved}
              defaults={defaults}
              localKeys={localKeys}
              localMcp={localMcp}
              copies={copyById}
              guard={guard.report}
              onCancel={leaveSetup}
              onDone={finishSetup}
              onKeysCopied={keysCopied}
            />
          ) : null}
        </div>
      </ScreenDialogBody>
      </div>
      {guard.asking ? <LeavePrompt hold={guard.asking} onStay={guard.stay} onLeave={guard.leave} /> : null}
    </>
  );
}
