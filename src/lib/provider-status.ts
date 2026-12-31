import { useSyncExternalStore } from "react";
import * as api from "./tauri";
import type { ClaudeCliInfo, GrokCliInfo, MinimaxCliInfo, UsageDbInfo } from "./tauri";

export type KeyStatus = { saved: boolean; env: boolean };

type ProviderStatus = {
  xai: KeyStatus | null;
  anthropic: KeyStatus | null;
  minimax: KeyStatus | null;
  openai: KeyStatus | null;
  deepseek: KeyStatus | null;
  grokCli: GrokCliInfo | null;
  claudeCli: ClaudeCliInfo | null;
  minimaxCli: MinimaxCliInfo | null;
  db: UsageDbInfo | null;
  folders: string[];
};

const EMPTY: ProviderStatus = {
  xai: null,
  anthropic: null,
  minimax: null,
  openai: null,
  deepseek: null,
  grokCli: null,
  claudeCli: null,
  minimaxCli: null,
  db: null,
  folders: [],
};

let status: ProviderStatus = EMPTY;
const listeners = new Set<() => void>();
let started = false;

function emit() {
  for (const listener of listeners) listener();
}

function patch(next: Partial<ProviderStatus>) {
  status = { ...status, ...next };
  emit();
}

/** Start the provider, storage, and folder checks. Safe to call more than once. */
export function startProviderStatus() {
  if (started) return;
  started = true;
  void refreshProviderStatus();
}

/**
 * Paint the CLI rows from the last launch, then refresh. Settings opens before the
 * probes, so the page does not jump from "Checking…" to the real status.
 */
export function startProviderStatusCached() {
  if (started) {
    void refreshProviderStatus();
    return;
  }
  started = true;
  void api
    .runtimeCached()
    .then((cached) => {
      if (!cached) return;
      const minimax = cached.providers?.find((row) => row.id === "minimax");
      // The snapshot knows the login, not the binary path. Leave "Checking…" until the live probe.
      patch({
        grokCli: {
          installed: cached.installed,
          path: "",
          version: cached.version,
          logged_in: cached.logged_in,
          email: cached.email,
          update: "",
        },
        // A ready Claude may run on a saved key, so the snapshot says nothing about its CLI.
        minimaxCli: minimax?.ready
          ? { installed: true, path: "", version: null, logged_in: true, email: null }
          : null,
      });
    })
    .catch(() => undefined)
    .finally(() => {
      void refreshProviderStatus();
    });
}

/** Re-read every status the settings page shows. Runs whether or not that page is open. */
export function refreshProviderStatus() {
  started = true;
  void api.keyStatus().then((xai) => patch({ xai })).catch(() => undefined);
  void api.anthropicKeyStatus().then((anthropic) => patch({ anthropic })).catch(() => undefined);
  void api.minimaxKeyStatus().then((minimax) => patch({ minimax })).catch(() => undefined);
  void api.openAiKeyStatus().then((openai) => patch({ openai })).catch(() => undefined);
  void api.deepSeekKeyStatus().then((deepseek) => patch({ deepseek })).catch(() => undefined);
  void api.cliInfo().then((grokCli) => patch({ grokCli })).catch(() => undefined);
  void api.claudeCliInfo().then((claudeCli) => patch({ claudeCli })).catch(() => undefined);
  void api.minimaxCliInfo().then((minimaxCli) => patch({ minimaxCli })).catch(() => undefined);
  void api.usageDbInfo().then((db) => patch({ db })).catch(() => undefined);
  void api.openedWorkspaces().then((folders) => patch({ folders })).catch(() => undefined);
}

/** Re-read the Claude CLI login after one made in a terminal. */
export async function refreshClaudeCli(): Promise<ClaudeCliInfo> {
  const claudeCli = await api.claudeCliInfo();
  patch({ claudeCli });
  return claudeCli;
}

export function setProviderKeyStatus(
  provider: "xai" | "anthropic" | "minimax" | "openai" | "deepseek",
  next: KeyStatus,
) {
  patch({ [provider]: next });
}

export function setProviderDb(db: UsageDbInfo) {
  patch({ db });
}

export function setProviderFolders(folders: string[]) {
  patch({ folders });
}

/** Replace one CLI row after its updater finishes. The other rows stay as they are. */
export function setProviderCli(provider: "xai" | "anthropic" | "minimax" | "openai", info: GrokCliInfo) {
  if (provider === "xai") patch({ grokCli: info });
  // An update leaves the login alone and does not report its kind.
  else if (provider === "anthropic") patch({ claudeCli: { ...info, login: info.logged_in ? status.claudeCli?.login : "none" } });
  else if (provider === "minimax") patch({ minimaxCli: info });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useProviderStatus(): ProviderStatus {
  return useSyncExternalStore(subscribe, () => status, () => status);
}
