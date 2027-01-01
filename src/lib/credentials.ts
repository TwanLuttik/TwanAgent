/** Mirrors `credentials.rs`. Values go in and never come back. */
export type CredentialAccess = "ask" | "always";

export type Credential = {
  id: string;
  name: string;
  note: string;
  /** Empty for every project. */
  project: string;
  access: CredentialAccess;
  created_at: number;
  used_at: number;
};

export type CredentialDraft = Pick<Credential, "id" | "name" | "note" | "project" | "access"> & { value: string };

export type CredentialPrompt = {
  id: string;
  chat: string;
  /** The team member asking. */
  who: string;
  kind: "enter" | "use" | "terminal";
  phase: "waiting" | "running";
  names: string[];
  reason: string;
  url: string;
  command: string;
  project: string;
  replace: boolean;
  once: boolean;
  strict: boolean;
  pty: string;
  output: string;
  total: number;
};

export type KeepChoice = "project" | "all" | "once";
export type AccessChoice = "ask" | "chat" | "always";

export type PromptAnswer = {
  choice: "allow" | "chat" | "save" | "deny" | "stop" | "private";
  value?: string;
  keep?: KeepChoice;
  access?: AccessChoice;
  cols?: number;
  rows?: number;
  private?: boolean;
};

export type TerminalChunk = { id: string; at: number; data: string };

export const MIN_CREDENTIAL = 4;

/** Same cleanup as `clean_name`. */
export function credentialName(raw: string): string {
  return raw.trim().replace(/^\$+/, "").replace(/[ .-]/g, "_").toUpperCase();
}

export function credentialNameError(raw: string): string {
  const name = credentialName(raw);
  if (!name) return "Enter a name.";
  if (name.length > 64) return "Keep the name to 64 characters.";
  return /^[A-Z_][A-Z0-9_]*$/.test(name) ? "" : "Use letters, digits, and underscores, starting with a letter.";
}

export function credentialValueError(value: string): string {
  const text = value.trim();
  if (!text) return "Enter a value.";
  return [...text].length < MIN_CREDENTIAL ? `Use at least ${MIN_CREDENTIAL} characters.` : "";
}

export function credentialVariable(name: string, windows = false): string {
  return windows ? `%${name}%` : `$${name}`;
}

/** The folder name of a project path. */
export function projectLabel(path: string): string {
  if (!path) return "All projects";
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function linkHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function promptTitle(prompt: Pick<CredentialPrompt, "kind" | "phase" | "names" | "reason" | "replace" | "once">): string {
  const names = prompt.names.join(", ");
  if (prompt.kind === "use") return `Allow this command to use ${names}?`;
  if (prompt.kind === "terminal") return prompt.reason || "Run in terminal";
  if (prompt.replace) return `Replace ${names}`;
  return prompt.once ? `Enter ${names}` : `${names} needed`;
}

export function accessHint(keep: KeepChoice, access: AccessChoice): string {
  if (keep === "once") return "Kept in memory for the next command that uses it, then forgotten.";
  if (access === "always") return "Any command the agent runs can use it, even while you're away.";
  if (access === "chat") return "This chat can use it until you quit TwanAgent. Other chats ask first.";
  return "You'll see each command and approve it before it gets the value.";
}

/** The part of a chunk not seen yet. */
export function freshOutput(seen: number, chunk: Pick<TerminalChunk, "at" | "data">): string {
  const skip = seen - chunk.at;
  if (skip <= 0) return chunk.data;
  return skip >= chunk.data.length ? "" : chunk.data.slice(skip);
}

// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

const NOISE = /^https:\/\/(github\.com\/npm\/cli\/releases|docs\.npmjs\.com|opencollective\.com|github\.com\/sponsors)/;

/** The newest web link a login or approval flow printed. */
export function terminalLink(output: string): string {
  const text = output.slice(-20_000).replace(ESCAPES, "");
  const links = text.match(/https:\/\/[^\s"'<>`│)\]]+/g) ?? [];
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i].replace(/[.,;:!?]+$/, "");
    // npm prints its changelog and funding links on the way to the approval page.
    if (NOISE.test(link)) continue;
    if (linkHost(link)) return link;
  }
  return "";
}

export function usedLabel(at: number, age: (iso: string) => string): string {
  if (!at) return "Never used";
  const ago = age(new Date(at).toISOString());
  return ago === "now" ? "Used just now" : `Used ${ago} ago`;
}
