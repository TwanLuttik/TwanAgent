import { freshOutput, type CredentialPrompt, type TerminalChunk } from "./credentials.ts";
import { credentialPrompts, onCredentialOutput, onCredentialsChanged } from "./tauri-api/credentials.ts";

const KEEP = 200_000;
const NONE: CredentialPrompt[] = [];

let prompts: CredentialPrompt[] = NONE;
let started = false;
let reading = false;
let again = false;
const listeners = new Set<() => void>();
const buffers = new Map<string, { text: string; total: number }>();
const watchers = new Map<string, Set<(data: string) => void>>();
const privacy = new Set<string>();

function take(chunk: TerminalChunk) {
  const held = buffers.get(chunk.id) ?? { text: "", total: 0 };
  const data = freshOutput(held.total, chunk);
  if (!data) return;
  buffers.set(chunk.id, { text: (held.text + data).slice(-KEEP), total: chunk.at + chunk.data.length });
  for (const watch of watchers.get(chunk.id) ?? []) watch(data);
}

async function refresh() {
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  try {
    do {
      again = false;
      const next = await credentialPrompts();
      const live = new Set(next.map((row) => row.id));
      for (const id of [...buffers.keys()]) if (!live.has(id) && !again) buffers.delete(id);
      for (const id of [...privacy]) if (!live.has(id)) privacy.delete(id);
      for (const row of next) {
        if (row.output) take({ id: row.id, at: row.total - row.output.length, data: row.output });
      }
      if (next.length || prompts.length) {
        prompts = next.length ? next : NONE;
        for (const fn of listeners) fn();
      }
    } while (again);
  } catch {
    // No backend in previews. The next event tries again.
  } finally {
    reading = false;
  }
}

export function startCredentialPrompts(): void {
  if (started) return;
  started = true;
  void Promise.all([onCredentialsChanged(() => void refresh()), onCredentialOutput(take)])
    .then(refresh)
    .catch(() => undefined);
}

export function subscribeCredentialPrompts(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const openCredentialPrompts = () => prompts;

export const terminalOutput = (id: string) => buffers.get(id)?.text ?? "";

export function watchTerminalOutput(id: string, fn: (data: string) => void): () => void {
  const set = watchers.get(id) ?? new Set();
  set.add(fn);
  watchers.set(id, set);
  return () => {
    set.delete(fn);
    if (!set.size) watchers.delete(id);
  };
}

/** Remembered here so the choice survives switching chats. */
export const terminalPrivate = (id: string) => privacy.has(id);
export function setTerminalPrivate(id: string, on: boolean) {
  if (on) privacy.add(id);
  else privacy.delete(id);
}
