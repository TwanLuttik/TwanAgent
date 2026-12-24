export const ASSISTANT_SHORTCUT = "Command+Shift+Space";
export const ASSISTANT_CHAT_ID = "assistant";
export const ASSISTANT_MESSAGE_CAP = 200;

export const ASSISTANT_MODEL = {
  id: "gemma-4-E2B-skyfall_coreai_4k",
  label: "Gemma 4 E2B Skyfall",
  file: "gemma-4-E2B-skyfall_coreai_4k.litertlm",
  bytes: 3_193_123_456,
  sha256: "205e18aeb786ebbc435af080a42545948f90e974969baae90482993c3fc57278",
} as const;

const SPEECH_LEVEL = 0.18;
const SPEECH_END_MS = 700;
const SPEECH_MIN_MS = 280;

const CODE_WORD = /\b(write|edit|code|implement|fix|patch|refactor|create|add|change|update)\b/i;
const OPEN_APP = /^(?:please\s+)?(?:open|launch|switch to|focus)\s+(?:the\s+)?(.+?)(?:\s+app)?[.!]?$/i;
const PROJECT_NAME = /\b(?:in|on|inside)\s+(?:the\s+)?(.+?)\s+project\b/i;
const IRREVERSIBLE = /\b(delete|erase|send|pay|buy|purchase|order|submit)\b/i;
const GOODBYE = /^(?:good\s*bye|bye|stop listening|that(?:'| i)?s all|close|never mind|nevermind)$/i;
const YES = /^(?:yes|yeah|yep|ok|okay|do it|allow|allow once|sure)$/i;
const NO = /^(?:no|nope|don't|do not|cancel|skip)$/i;

export type AssistantMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type Grants = Record<string, "always">;

export type ControlStep =
  | { op: "click"; target: string }
  | { op: "type"; text: string }
  | { op: "key"; key: "return" | "escape" | "tab" | "space" | "up" | "down" | "left" | "right" }
  | { op: "scroll"; direction: "up" | "down" };

export type AssistantAction =
  | { kind: "open_app"; app: string }
  | { kind: "computer"; app: string; text: string; irreversible: boolean; step: ControlStep | null }
  | { kind: "code"; text: string; project: string | null };

export type AssistantPhase = { name: "listen" } | { name: "ask"; action: AssistantAction; prompt: string } | { name: "reply"; text: string };

export type AssistantEffect =
  | { type: "none" }
  | { type: "hide" }
  | { type: "open_app"; app: string }
  | { type: "code"; text: string; project: string | null }
  | { type: "control"; step: ControlStep }
  | { type: "note"; text: string };

export type SpeechWatch = {
  speaking: boolean;
  voicedAt: number | null;
  quietSince: number | null;
};

export function idleSpeech(): SpeechWatch {
  return { speaking: false, voicedAt: null, quietSince: null };
}

export function listenPhase(): AssistantPhase {
  return { name: "listen" };
}

export function assistantPlatform(os: string, arch: string, major: number): boolean {
  return os === "macos" && arch === "aarch64" && major >= 27;
}

export function assistantUsable(platformOk: boolean, optedIn: boolean, modelReady: boolean): boolean {
  return platformOk && optedIn && modelReady;
}

export function assistantSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

export function watchSpeech(state: SpeechWatch, level: number, now: number): { state: SpeechWatch; ended: boolean } {
  const loud = level >= SPEECH_LEVEL;
  if (!state.speaking) {
    if (!loud) return { state, ended: false };
    return { state: { speaking: true, voicedAt: now, quietSince: null }, ended: false };
  }
  if (loud) return { state: { speaking: true, voicedAt: state.voicedAt, quietSince: null }, ended: false };
  const quietSince = state.quietSince ?? now;
  const spokeFor = state.voicedAt == null ? 0 : quietSince - state.voicedAt;
  if (now - quietSince >= SPEECH_END_MS) {
    return { state: idleSpeech(), ended: spokeFor >= SPEECH_MIN_MS };
  }
  return { state: { speaking: true, voicedAt: state.voicedAt, quietSince }, ended: false };
}

export function remembered(messages: AssistantMessage[], next: AssistantMessage | null, cap = ASSISTANT_MESSAGE_CAP): AssistantMessage[] {
  if (!next || !next.text.trim()) return messages;
  const row = { ...next, text: next.text.trim() };
  const combined = [...messages, row];
  return combined.length > cap ? combined.slice(combined.length - cap) : combined;
}

export function onUtterance(input: {
  phase: AssistantPhase;
  text: string;
  grants: Grants;
  id: string;
  now: number;
}): {
  phase: AssistantPhase;
  grants: Grants;
  effect: AssistantEffect;
  user: AssistantMessage | null;
  assistant: AssistantMessage | null;
} {
  const text = normalizeUtterance(input.text);
  if (!text) {
    return { phase: input.phase, grants: input.grants, effect: { type: "none" }, user: null, assistant: null };
  }
  if (isGoodbye(text)) {
    return {
      phase: listenPhase(),
      grants: input.grants,
      effect: { type: "hide" },
      user: message(input.id, "user", text, input.now),
      assistant: null,
    };
  }
  if (input.phase.name === "ask" && isYes(text)) {
    return allow(input.phase, input.grants, "once", input.id, input.now, text);
  }
  if (input.phase.name === "ask" && isNo(text)) {
    const reply = "Okay. I won't.";
    return {
      phase: { name: "reply", text: reply },
      grants: input.grants,
      effect: { type: "note", text: reply },
      user: message(input.id, "user", text, input.now),
      assistant: message(`${input.id}-a`, "assistant", reply, input.now),
    };
  }
  const action = planUtterance(text);
  const user = message(input.id, "user", text, input.now);
  if (action.kind === "code") {
    const where = action.project ? ` in ${action.project}` : " in the assistant folder";
    const reply = `Writing that${where}.`;
    return {
      phase: { name: "reply", text: reply },
      grants: input.grants,
      effect: { type: "code", text, project: action.project },
      user,
      assistant: message(`${input.id}-a`, "assistant", reply, input.now),
    };
  }
  return askOrRun(action, input.grants, user, input.id, input.now);
}

export function onChoice(
  phase: AssistantPhase,
  choice: "once" | "always" | "show",
  grants: Grants,
  id: string,
  now: number,
): {
  phase: AssistantPhase;
  grants: Grants;
  effect: AssistantEffect;
  assistant: AssistantMessage | null;
} {
  if (phase.name !== "ask") {
    return { phase, grants, effect: { type: "none" }, assistant: null };
  }
  return allow(phase, grants, choice, id, now, null);
}

export function planUtterance(text: string): AssistantAction {
  const open = text.match(OPEN_APP);
  if (open && !CODE_WORD.test(text)) {
    return { kind: "open_app", app: cleanAppName(open[1] ?? "") };
  }
  const project = projectName(text);
  if (CODE_WORD.test(text) || (project && !OPEN_APP.test(text))) {
    return { kind: "code", text, project };
  }
  return {
    kind: "computer",
    app: "This Mac",
    text,
    irreversible: IRREVERSIBLE.test(text),
    step: parseControl(text),
  };
}

const KEY_NAME = /^(?:return|enter|escape|esc|tab|space|up|down|left|right)$/i;
const CONTROL_KEY = /^(?:please\s+)?(?:press|hit)\s+(return|enter|escape|esc|tab|space|up|down|left|right)$/i;
const CONTROL_SCROLL = /^(?:please\s+)?scroll\s+(up|down)$/i;
const CONTROL_TYPE = /^(?:please\s+)?type\s+(.+)$/i;
const CONTROL_CLICK = /^(?:please\s+)?(?:click|tap|press|hit)\s+(?:on\s+)?(?:the\s+)?(.+)$/i;

export function parseControl(text: string): ControlStep | null {
  const key = text.match(CONTROL_KEY);
  if (key) return { op: "key", key: normalizeKey(key[1] ?? "") };
  const scroll = text.match(CONTROL_SCROLL);
  if (scroll) return { op: "scroll", direction: (scroll[1] ?? "").toLowerCase() === "up" ? "up" : "down" };
  const typed = text.match(CONTROL_TYPE);
  if (typed) {
    const body = stripQuotes(typed[1] ?? "");
    return body ? { op: "type", text: body } : null;
  }
  const click = text.match(CONTROL_CLICK);
  if (!click) return null;
  const target = cleanTarget(click[1] ?? "");
  if (!target || KEY_NAME.test(target)) return null;
  return { op: "click", target };
}

function normalizeKey(raw: string): "return" | "escape" | "tab" | "space" | "up" | "down" | "left" | "right" {
  const key = raw.toLowerCase();
  if (key === "enter") return "return";
  if (key === "esc") return "escape";
  if (key === "up" || key === "down" || key === "left" || key === "right" || key === "tab" || key === "space") return key;
  return "return";
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim().replace(/[.!?]+$/g, "").trim();
  const quoted = trimmed.match(/^["'](.+)["']$/);
  return (quoted?.[1] ?? trimmed).trim();
}

function cleanTarget(raw: string): string {
  return raw.replace(/\s+button$/i, "").replace(/[.!?]+$/g, "").trim();
}

export function controlLabel(step: ControlStep): string {
  if (step.op === "click") return `Click ${step.target}`;
  if (step.op === "type") return `Type ${step.text}`;
  if (step.op === "scroll") return step.direction === "up" ? "Scroll up" : "Scroll down";
  if (step.key === "return") return "Press Return";
  if (step.key === "escape") return "Press Escape";
  return `Press ${step.key}`;
}

export function matchProject(projects: Array<{ name: string; path: string }>, wanted: string | null): string | null {
  const name = wanted?.trim().toLowerCase() ?? "";
  if (!name) return null;
  const found = projects.find((project) => project.name.trim().toLowerCase() === name);
  return found?.path ?? null;
}

function askOrRun(
  action: AssistantAction,
  grants: Grants,
  user: AssistantMessage,
  id: string,
  now: number,
): {
  phase: AssistantPhase;
  grants: Grants;
  effect: AssistantEffect;
  user: AssistantMessage | null;
  assistant: AssistantMessage | null;
} {
  if (action.kind === "open_app" && grants[action.app] === "always") {
    const reply = `Opening ${action.app}.`;
    return {
      phase: { name: "reply", text: reply },
      grants,
      effect: { type: "open_app", app: action.app },
      user,
      assistant: message(`${id}-a`, "assistant", reply, now),
    };
  }
  if (action.kind === "computer" && action.step && !action.irreversible && grants[action.app] === "always") {
    const reply = `${controlLabel(action.step)}.`;
    return {
      phase: { name: "reply", text: reply },
      grants,
      effect: { type: "control", step: action.step },
      user,
      assistant: message(`${id}-a`, "assistant", reply, now),
    };
  }
  const prompt = actionPrompt(action);
  return {
    phase: { name: "ask", action, prompt },
    grants,
    effect: { type: "none" },
    user,
    assistant: null,
  };
}

function allow(
  phase: Extract<AssistantPhase, { name: "ask" }>,
  grants: Grants,
  choice: "once" | "always" | "show",
  id: string,
  now: number,
  spoken: string | null,
): {
  phase: AssistantPhase;
  grants: Grants;
  effect: AssistantEffect;
  user: AssistantMessage | null;
  assistant: AssistantMessage | null;
} {
  const user = spoken ? message(id, "user", spoken, now) : null;
  const replyId = spoken ? `${id}-a` : id;
  if (choice === "show") {
    const reply = `I'll only show you. ${phase.prompt}`;
    return {
      phase: { name: "reply", text: reply },
      grants,
      effect: { type: "note", text: reply },
      user,
      assistant: message(replyId, "assistant", reply, now),
    };
  }
  const action = phase.action;
  const nextGrants = choice === "always" && action.kind !== "code" ? { ...grants, [actionApp(action)]: "always" as const } : grants;
  if (action.kind === "open_app") {
    const reply = `Opening ${action.app}.`;
    return {
      phase: { name: "reply", text: reply },
      grants: nextGrants,
      effect: { type: "open_app", app: action.app },
      user,
      assistant: message(replyId, "assistant", reply, now),
    };
  }
  if (action.kind === "code") {
    const reply = action.project ? `Writing that in ${action.project}.` : "Writing that in the assistant folder.";
    return {
      phase: { name: "reply", text: reply },
      grants: nextGrants,
      effect: { type: "code", text: action.text, project: action.project },
      user,
      assistant: message(replyId, "assistant", reply, now),
    };
  }
  if (action.step) {
    const reply = `${controlLabel(action.step)}.`;
    return {
      phase: { name: "reply", text: reply },
      grants: nextGrants,
      effect: { type: "control", step: action.step },
      user,
      assistant: message(replyId, "assistant", reply, now),
    };
  }
  const reply = plannerGap(action.text);
  return {
    phase: { name: "reply", text: reply },
    grants: nextGrants,
    effect: { type: "note", text: reply },
    user,
    assistant: message(replyId, "assistant", reply, now),
  };
}

function actionPrompt(action: AssistantAction): string {
  if (action.kind === "open_app") return `Open ${action.app}?`;
  if (action.kind === "code") return action.text;
  if (action.kind === "computer" && action.step) {
    const label = `${controlLabel(action.step)}?`;
    return action.irreversible ? `This is hard to undo. ${label}` : label;
  }
  if (action.irreversible) return `This is hard to undo. ${action.text}`;
  return action.text;
}

function actionApp(action: AssistantAction): string {
  if (action.kind === "open_app" || action.kind === "computer") return action.app;
  return "This Mac";
}

function plannerGap(text: string): string {
  return `I can't click or type for "${text}" yet. Say click Save, type hello, press return, or scroll down.`;
}

function projectName(text: string): string | null {
  const found = text.match(PROJECT_NAME);
  const name = found?.[1]?.trim() ?? "";
  return name || null;
}

function cleanAppName(raw: string): string {
  return raw.replace(/^the\s+/i, "").replace(/[.!?]+$/g, "").trim();
}

function normalizeUtterance(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isGoodbye(text: string): boolean {
  return GOODBYE.test(text);
}

function isYes(text: string): boolean {
  return YES.test(text);
}

function isNo(text: string): boolean {
  return NO.test(text);
}

function message(id: string, role: AssistantMessage["role"], text: string, at: number): AssistantMessage {
  return { id, role, text, at };
}
