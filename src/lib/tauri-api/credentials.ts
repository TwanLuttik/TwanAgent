import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Credential, CredentialDraft, CredentialPrompt, PromptAnswer, TerminalChunk } from "../credentials.ts";

const control = <T = { ok: boolean }>(request: Record<string, unknown> & { op: string }) => invoke<T>("credential_control", { request });

export const listCredentials = async () => (await control<{ credentials?: Credential[] }>({ op: "list" }))?.credentials ?? [];
export const saveCredential = (credential: CredentialDraft) => control({ op: "save", credential });
export const deleteCredential = (id: string) => control({ op: "delete", id });
export const credentialPrompts = async () => (await control<{ prompts?: CredentialPrompt[] }>({ op: "prompts" }))?.prompts ?? [];
export const answerCredentialPrompt = (id: string, answer: PromptAnswer) => control({ op: "answer", id, answer });

export function onCredentialsChanged(fn: () => void): Promise<UnlistenFn> {
  return listen("dev-credentials", () => fn());
}

export function onCredentialOutput(fn: (chunk: TerminalChunk) => void): Promise<UnlistenFn> {
  return listen<TerminalChunk>("dev-credential-output", (ev) => fn(ev.payload));
}
