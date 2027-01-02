import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type MachineAuth = "agent" | "private_key" | "password";

export type Machine = {
  id: string;
  name: string;
  user: string;
  host: string;
  port: number;
  auth: MachineAuth | string;
  key_path?: string | null;
  secret_account?: string | null;
  created_at: string;
};

export type RemoteProject = {
  id: string;
  machine_id: string;
  name: string;
  remote_path: string;
  mount_path: string;
  created_at: string;
};

export type HostPrompt = {
  machine_id: string;
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
  changed: boolean;
};

export type TestMachineResult = {
  ok: boolean;
  message: string;
  host_prompt?: HostPrompt | null;
};

export type WorkspaceRemote = {
  machine_id: string;
  machine_name: string;
  host: string;
  user: string;
  port: number;
  remote_path: string;
  project_name: string;
  online: boolean;
  providers?: string[];
  paired?: boolean;
};

export type LanHost = {
  host: string;
  port: number;
  label: string;
  /** The local network it was found on, such as `192.168.1.0/24`. */
  subnet?: string;
  /** The system Tailscale reports for the device. */
  os?: string;
};

export type SshDefaults = { user: string; key_path?: string | null };

export function discoverSsh(): Promise<LanHost[]> {
  return invoke("discover_ssh");
}

export function onSshFound(fn: (host: LanHost) => void): Promise<UnlistenFn> {
  return listen<LanHost>("dev-ssh-found", (ev) => fn(ev.payload));
}

export function sshDefaults(): Promise<SshDefaults> {
  return invoke("ssh_defaults");
}

export function remoteHome(id: string): Promise<string> {
  return invoke("remote_home", { id });
}

export function listMachines(): Promise<Machine[]> {
  return invoke("list_machines");
}

export type MachineCard = {
  name: string;
  awake: boolean;
  cpus: number;
  memory_total: number;
  memory_used: number | null;
  disk_total: number;
  disk_used: number | null;
  cpu_percent: number | null;
  initialize_ms: number | null;
  refresh_ms: number | null;
  startup_ms: number | null;
  startup_entries: number | null;
  computer_name: string;
};

/** Limits plus one live CPU, memory, and disk sample. A stopped machine has no live sample. */
export function machineCard(host: string, port = 22): Promise<MachineCard> {
  return invoke("machine_card", { host, port });
}

export function saveMachine(input: {
  name: string;
  user: string;
  host: string;
  port?: number;
  auth: MachineAuth;
  keyPath?: string;
  secret?: string;
}): Promise<Machine> {
  return invoke("save_machine", {
    name: input.name,
    user: input.user,
    host: input.host,
    port: input.port ?? 22,
    auth: input.auth,
    keyPath: input.keyPath ?? null,
    key_path: input.keyPath ?? null,
    secret: input.secret ?? null,
  });
}

/** `force` goes on when mobile access to the server behind it couldn't be turned off. */
export function deleteMachine(id: string, force = false): Promise<void> {
  return invoke("delete_machine", { id, force });
}

export function listRemoteProjects(): Promise<RemoteProject[]> {
  return invoke("list_remote_projects");
}

export function testMachine(id: string): Promise<TestMachineResult> {
  return invoke("test_machine", { id });
}

export function acceptHost(machineId: string, fingerprint: string, keyType: string): Promise<void> {
  return invoke("accept_host", {
    machineId,
    machine_id: machineId,
    fingerprint,
    keyType,
    key_type: keyType,
  });
}

export type SeededProject = { workspace: string; name: string };

/** Zip this folder, skipping ignored files, and unpack it as `~/projects/<name>` on the server. */
export function seedProjectOnServer(workspace: string, serverId: string): Promise<SeededProject> {
  return invoke("seed_project_on_server", {
    workspace,
    serverId,
    server_id: serverId,
  });
}

export function createRemoteProject(name: string, machineId: string, remotePath: string): Promise<string> {
  return invoke("create_remote_project", {
    name,
    machineId,
    machine_id: machineId,
    remotePath,
    remote_path: remotePath,
  });
}

export function cloneRemoteRepo(url: string, machineId: string, remotePath: string): Promise<string> {
  return invoke("clone_remote_repo", {
    url,
    machineId,
    machine_id: machineId,
    remotePath,
    remote_path: remotePath,
  });
}

export function workspaceRemote(workspace: string): Promise<WorkspaceRemote | null> {
  return invoke("workspace_remote", { workspace });
}

/** Open the SSH session for a cloud project. False when it is local or the server did not answer. */
export function warmWorkspaceLink(workspace: string): Promise<boolean> {
  return invoke("warm_workspace_link", { workspace });
}

export type AgentServer = {
  id: string;
  name: string;
  user: string;
  host: string;
  port: number;
  machine_id?: string | null;
  installed_at: string;
  paired: boolean;
};

export type ServerInstallStatus = {
  installed: boolean;
  version: string;
  path: string;
  online: boolean;
  update?: boolean;
  /** The version this Mac would install. Set only when `update` is true. */
  available?: string;
  /** `~/.twanagent/auth-token` on that machine matches the token saved here. */
  paired?: boolean;
  /** The protocol baked into the binary. 0 when that build does not say. */
  protocol?: number;
  /** The protocol this app speaks. */
  desktop_protocol?: number;
};

export type ServerProviderKeys = {
  xai: boolean;
  anthropic: boolean;
  minimax: boolean;
  openai: boolean;
  deepseek: boolean;
  /** Set on a copy. True when that provider's key replaced a different one already on the server. */
  replaced?: {
    xai: boolean;
    anthropic: boolean;
    minimax: boolean;
    openai?: boolean;
    deepseek?: boolean;
  };
};

export type ServerStorage = {
  bytes: number;
  conversation_bytes: number;
};

/** One stored reading. `cpu_pct` is 0–100. Memory and disk are bytes. */
export type HostSample = {
  at: number;
  cpu_pct: number;
  mem_used: number;
  mem_total: number;
  disk_used: number;
  disk_total: number;
};

/** History the server already kept. `latest` is null when that build does not record it. `live` is samples pushed on the socket, kept only in the window. */
export type ServerHost = {
  latest: HostSample | null;
  history: HostSample[];
  live?: HostSample[];
  /** Every stored row of the last hour. Older servers send none. */
  hour?: HostSample[];
  /** Null or absent when the server is too old to report it. */
  details?: HostDetails | null;
};

export type HostDetails = {
  os: string;
  kernel: string;
  arch: string;
  cpu_brand: string;
  cores: number;
  /** Unix milliseconds. Zero when unknown. */
  booted_at: number;
  /** Load over 1, 5, and 15 minutes. Empty on Windows. */
  load: number[];
  swap_used: number;
  swap_total: number;
};

export type ServerHostPush = {
  machine_id: string;
  sample: HostSample;
  details?: HostDetails | null;
  /** Names one unbroken change stream. Null or absent for servers that push whole readings. */
  feed?: number | null;
};

export function listAgentServers(): Promise<AgentServer[]> {
  return invoke("list_agent_servers");
}

export function agentServerStatus(id: string): Promise<ServerInstallStatus> {
  return invoke("agent_server_status", { id });
}

/** Whether the machine answers. No SSH login, so the keychain is not touched. */
export function agentServerOnline(id: string): Promise<boolean> {
  return invoke("agent_server_online", { id });
}

/** SSH to a machine that was just saved and see if the server program is there. Does not install it. */
export function probeAgentServer(host: string, port = 22): Promise<ServerInstallStatus> {
  return invoke("probe_agent_server", { host, port });
}

export type InstallProgress = {
  id: string;
  phase: "reading" | "downloading" | "copying" | "installing" | string;
  sent: number;
  total: number;
};

export function installAgentBinary(id: string): Promise<ServerInstallStatus> {
  return invoke("install_agent_binary", { id });
}

export function onInstallProgress(fn: (event: InstallProgress) => void): Promise<UnlistenFn> {
  return listen<InstallProgress>("dev-install-progress", (ev) => fn(ev.payload));
}

export function installAgentServer(input: {
  name: string;
  user: string;
  host: string;
  port?: number;
  auth: MachineAuth;
  keyPath?: string;
  secret?: string;
}): Promise<AgentServer> {
  return invoke("install_agent_server", {
    name: input.name,
    user: input.user,
    host: input.host,
    port: input.port ?? 22,
    auth: input.auth,
    keyPath: input.keyPath ?? null,
    key_path: input.keyPath ?? null,
    secret: input.secret ?? null,
  });
}

export type ServerLogin = {
  user: string;
  host: string;
  port: number;
  /** Empty uses the saved login or this computer's SSH key. */
  secret?: string | null;
  key_path?: string | null;
};

export type ServerPresence = "running" | "stopped" | "broken" | "elsewhere" | "leftover" | "missing";
export type ServerEvidence = "identity" | "pairing" | "host_key";

export type ServerMatch = {
  server: AgentServer;
  evidence: ServerEvidence;
  same_address: boolean;
  /** The address saved for this server still answers. */
  saved_online: boolean;
};

export type ServerCheck = {
  verdict: "same" | "different" | "unknown";
  evidence: ServerEvidence | null;
  needs_confirmation: boolean;
  paired: boolean;
};

export type ServerInspection = {
  status: ServerInstallStatus;
  presence: ServerPresence;
  os: string;
  arch: string;
  hostname: string;
  identity: string;
  fingerprint: string;
  elsewhere: string;
  projects: number;
  providers: string[];
  clients: number;
  installable: string;
  install_blocker: string;
  known: ServerMatch | null;
  occupant: AgentServer | null;
  check: ServerCheck | null;
};

export type InspectResult = {
  host_prompt: HostPrompt | null;
  prompt_known: string | null;
  inspection: ServerInspection | null;
};

export type RecognizedHost = { host: string; port: number; server_id: string };

/** Look at an address without saving it. `serverId` is the saved server being moved there. */
export function inspectAgentServer(login: ServerLogin, serverId?: string | null): Promise<InspectResult> {
  return invoke("inspect_agent_server", { login, serverId: serverId ?? null, server_id: serverId ?? null });
}

export type VersionPreview = {
  status: ServerInstallStatus;
  presence: "installed" | "broken" | "missing";
  os: string;
  arch: string;
  installable: string;
  install_blocker: string;
};

export type HostCheck = {
  key: { verdict: "verified" | "mismatch" | "unknown"; source: "orbstack" | "known_hosts" | "this_computer" | "" };
  preview: VersionPreview | null;
  /** The version can be read before trusting, if the user asks. */
  can_ask: boolean;
  note: string;
  /** Reading was tried and failed. `can_ask` then offers another try. */
  failed: boolean;
};

/** Check an untrusted host key and read the installed version. Saves nothing. */
export function checkAgentHost(login: ServerLogin, prompt: HostPrompt, serverId: string | null, ask = false): Promise<HostCheck> {
  const { fingerprint, key_type } = prompt;
  return invoke("check_agent_host", { login, fingerprint, keyType: key_type, key_type, serverId, server_id: serverId, ask });
}

export function trustAgentHost(login: ServerLogin, fingerprint: string, keyType: string): Promise<void> {
  return invoke("trust_agent_host", { login, fingerprint, keyType, key_type: keyType });
}

export function addAgentServer(name: string, login: ServerLogin): Promise<AgentServer> {
  return invoke("add_agent_server", { name, login });
}

/** Move a saved server to another address. Its projects and chats stay attached. */
export function repointAgentServer(id: string, login: ServerLogin, allowMismatch = false): Promise<AgentServer> {
  return invoke("repoint_agent_server", { id, login, allowMismatch, allow_mismatch: allowMismatch });
}

export function recognizeAgentHosts(hosts: { host: string; port: number }[]): Promise<RecognizedHost[]> {
  return invoke("recognize_agent_hosts", { hosts });
}

export function renameAgentServer(id: string, name: string): Promise<AgentServer> {
  return invoke("rename_agent_server", { id, name });
}

export function pairAgentServer(id: string): Promise<AgentServer> {
  return invoke("pair_agent_server", { id });
}

/**
 * `keep` forgets the server here. `wipe` deletes the token on the machine. `rotate` replaces it.
 * `force` goes on when mobile access to the server couldn't be turned off.
 */
export function removeAgentServer(id: string, mode: "keep" | "wipe" | "rotate" = "keep", force = false): Promise<void> {
  return invoke("remove_agent_server", {
    id,
    force,
    wipe: mode === "wipe",
    rotate: mode === "rotate",
  });
}

export function serverStorage(id: string): Promise<ServerStorage> {
  return invoke("server_storage", { id });
}

/** CPU, memory, and disk the server process already stored. Does not measure on this call. */
export function serverHost(id: string): Promise<ServerHost> {
  return invoke("server_host", { id });
}

/** Start, renew, or end one screen's watch. Live samples arrive only while one is held. */
export function watchServerHost(watcher: string, id: string, on: boolean): Promise<void> {
  return invoke("watch_server_host", { watcher, id, on });
}

/** A sample the resident process just pushed on the live socket. */
export function onServerHost(fn: (ev: ServerHostPush) => void): Promise<UnlistenFn> {
  return listen<ServerHostPush>("dev-server-host", (ev) => fn(ev.payload));
}

export function serverProviderKeys(id: string): Promise<ServerProviderKeys> {
  return invoke("server_provider_keys", { id });
}

export type ServerCli = {
  id: string;
  installed: boolean;
  version: string;
  /** A newer release, or empty when this install is current. */
  update: string;
};

export function serverClis(id: string): Promise<ServerCli[]> {
  return invoke("server_clis", { id });
}

export function updateServerCli(id: string, provider: string): Promise<ServerCli> {
  return invoke("update_server_cli", { id, provider });
}

/** `keep` leaves keys of the other providers on the server. */
/** Whether a Windows server holds a GitHub token. Pass one to save it, or "" to remove it. */
export function serverGithubToken(id: string, token?: string): Promise<boolean> {
  return invoke("server_github_token", { id, token: token ?? null });
}

export function copyServerProviderKeys(id: string, providers: string[], keep = false): Promise<ServerProviderKeys> {
  return invoke("copy_server_provider_keys", { id, providers, keep });
}

export type RemoteSkillFile = {
  path: string;
  read_path: string;
  origin: string;
  contents: string;
};

export type RemoteCapabilities = {
  /** Config text keyed as `relative path\\ncontents`. */
  mcp: string[];
  auth: string[];
  skills: RemoteSkillFile[];
};

export type ServerProject = {
  name: string;
  remote_path: string;
  /** True when this Mac already saved the folder. */
  saved: boolean;
};

/** Folders that already exist on the server, including ones this Mac never added. */
export function serverProjects(id: string): Promise<ServerProject[]> {
  return invoke("server_projects", { id });
}

export function serverGit(id: string): Promise<{ installed: boolean; windows?: boolean }> {
  return invoke("server_git", { id });
}

export function installServerGit(id: string): Promise<{ installed: boolean; windows?: boolean }> {
  return invoke("install_server_git", { id });
}

export function serverCapabilities(id: string): Promise<RemoteCapabilities> {
  return invoke("server_capabilities", { id });
}

export function workspaceCapabilities(workspace: string): Promise<RemoteCapabilities | null> {
  return invoke("workspace_capabilities", { workspace });
}

export function workspaceServerId(workspace: string): Promise<string | null> {
  return invoke("workspace_server_id", { workspace });
}

/** Copy MCP configs and skills. `mcpName` signs in through the browser on this Mac first.
 * `replaceConfigs` false copies only the sign-in, so a dock toggle on the machine stays put. */
export function syncServerCapabilities(
  id: string,
  mcpName?: string,
  replaceConfigs = true,
): Promise<RemoteCapabilities> {
  return invoke("sync_server_capabilities", {
    id,
    mcpName: mcpName ?? null,
    mcp_name: mcpName ?? null,
    replaceConfigs,
    replace_configs: replaceConfigs,
  });
}

/** Replace `~/.grok/config.toml` on the paired machine. Does not copy OAuth or skills. */
export function writeWorkspaceGrokConfig(workspace: string, contents: string): Promise<void> {
  return invoke("write_workspace_grok_config", { workspace, contents });
}
