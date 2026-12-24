import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type AssistantModelStatus = "missing" | "partial" | "ready";

export type AssistantGrant = { app: string; mode: string };

export type AssistantStatus = {
  platform_ok: boolean;
  opted_in: boolean;
  model: AssistantModelStatus;
  received: number;
  total: number;
  coding_model: string;
  shortcut: string;
  folder: string;
  grants: Record<string, string>;
};

export type AssistantMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type AssistantDownloadEvent = {
  received: number;
  total: number;
  done: boolean;
  error?: string;
};

export function assistantStatus(): Promise<AssistantStatus> {
  return invoke("assistant_status");
}

export function assistantSetOptIn(enabled: boolean): Promise<AssistantStatus> {
  return invoke("assistant_set_opt_in", { enabled });
}

export function assistantSetCodingModel(model: string): Promise<AssistantStatus> {
  return invoke("assistant_set_coding_model", { modelId: model, model_id: model });
}

export function assistantSetGrant(app: string, mode: string): Promise<AssistantStatus> {
  return invoke("assistant_set_grant", { app, grant: mode });
}

export function assistantMessages(): Promise<AssistantMessage[]> {
  return invoke("assistant_messages");
}

export function assistantAppend(message: AssistantMessage): Promise<void> {
  return invoke("assistant_append", { message });
}

export function assistantWorkspace(): Promise<string> {
  return invoke("assistant_workspace");
}

export function assistantDownload(): Promise<void> {
  return invoke("assistant_download");
}

export function assistantShow(): Promise<void> {
  return invoke("assistant_show");
}

export function assistantHide(): Promise<void> {
  return invoke("assistant_hide");
}

export function assistantOpenApp(app: string): Promise<void> {
  return invoke("assistant_open_app", { name: app });
}

export function assistantControl(step: {
  op: "click" | "type" | "key" | "scroll";
  target?: string;
  text?: string;
  key?: string;
  direction?: "up" | "down";
}): Promise<string> {
  return invoke("assistant_control", { step });
}

export function onAssistantDownload(fn: (event: AssistantDownloadEvent) => void): Promise<UnlistenFn> {
  return listen<AssistantDownloadEvent>("assistant-download", (event) => fn(event.payload));
}
