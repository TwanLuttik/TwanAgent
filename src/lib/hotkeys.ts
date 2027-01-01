type HotkeyEvent = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
};

function isModHotkey(ev: HotkeyEvent, mac: boolean, key: string, shift = false): boolean {
  if (ev.repeat || ev.altKey || ev.shiftKey !== shift) return false;
  if (ev.key.toLowerCase() !== key) return false;
  return mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
}

export function isNewChatHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "n");
}

/** Mod+Shift+N opens the floating composer over the current chat. */
export function isNewChatDialogHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "n", true);
}

export function isSettingsHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, ",");
}

export function isCommandPaletteHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "k");
}

/** Opens the command palette from a button. */
export const OPEN_COMMAND_PALETTE_EVENT = "twanagent-open-palette";

/** A key with modifiers. `mod` is ⌘ on a Mac and Ctrl elsewhere. `ctrl` is the extra ⌃ on a Mac. */
export type Shortcut = { key: string; mod: boolean; ctrl: boolean; alt: boolean; shift: boolean };

/** Mod+Shift+D starts or finishes dictation. */
export const DEFAULT_DICTATION_SHORTCUT: Shortcut = { key: "d", mod: true, ctrl: false, alt: false, shift: true };

const NAMED_KEYS: Record<string, string> = {
  space: "Space", comma: ",", period: ".", slash: "/", semicolon: ";", quote: "'",
  backquote: "`", backslash: "\\", bracketleft: "[", bracketright: "]", minus: "-", equal: "=",
};

/** The physical key, so Shift and Option do not change what it is called. */
export function shortcutKey(ev: { key: string; code?: string }): string {
  const code = ev.code ?? "";
  const plain = /^(?:Key|Digit)(.)$/.exec(code)?.[1];
  if (plain) return plain.toLowerCase();
  const name = code.toLowerCase();
  if (/^f\d{1,2}$/.test(name) || NAMED_KEYS[name]) return name;
  if (code) return "";
  const key = ev.key.toLowerCase();
  if (key === " ") return "space";
  if (/^(?:[a-z0-9]|f\d{1,2})$/.test(key)) return key;
  return Object.keys(NAMED_KEYS).find((id) => NAMED_KEYS[id] === key) ?? "";
}

const isFunctionKey = (key: string) => /^f\d{1,2}$/.test(key);

function pressed(ev: HotkeyEvent, mac: boolean): Shortcut {
  return {
    key: shortcutKey(ev),
    mod: mac ? ev.metaKey : ev.ctrlKey,
    ctrl: mac && ev.ctrlKey,
    alt: ev.altKey,
    shift: ev.shiftKey,
  };
}

export function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return a.key === b.key && a.mod === b.mod && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift;
}

/** A shortcut needs a modifier, or typing would set it off. Function keys work alone. */
function usable(s: Shortcut): boolean {
  const known = /^[a-z0-9]$/.test(s.key) || isFunctionKey(s.key) || Boolean(NAMED_KEYS[s.key]);
  return known && (s.mod || s.ctrl || s.alt || isFunctionKey(s.key));
}

/** Shortcuts the app or the system already uses. */
const TAKEN = new Set(["a", "c", "v", "x", "z", "q", "w", "n", "k", "comma", "t", "r", "f", "s", "m", "h", "o", "p", "l"]);
const TAKEN_SHIFTED = new Set(["n", "z", "b", "t"]);

export function parseShortcut(raw: unknown): Shortcut {
  if (!raw || typeof raw !== "object") return DEFAULT_DICTATION_SHORTCUT;
  const r = raw as Record<string, unknown>;
  const s = { key: String(r.key ?? ""), mod: r.mod === true, ctrl: r.ctrl === true, alt: r.alt === true, shift: r.shift === true };
  return usable(s) ? s : DEFAULT_DICTATION_SHORTCUT;
}

/** The shortcut a key press would make, or why it cannot be one. */
export function recordShortcut(ev: HotkeyEvent, mac: boolean): { shortcut: Shortcut } | { error: string } {
  const s = pressed(ev, mac);
  if (!s.key) return { error: "Use a letter, number, or function key." };
  if (!usable(s)) return { error: `Hold ${mac ? "⌘, ⌃, or ⌥" : "Ctrl or Alt"} with the key.` };
  const onlyMod = s.mod && !s.ctrl && !s.alt;
  if (onlyMod && ((!s.shift && TAKEN.has(s.key)) || (s.shift && TAKEN_SHIFTED.has(s.key)))) {
    return { error: `${shortcutLabel(s, mac)} is already in use.` };
  }
  return { shortcut: s };
}

export function shortcutLabel(s: Shortcut, mac: boolean): string {
  const key = NAMED_KEYS[s.key] ?? s.key.toUpperCase();
  if (mac) return `${s.ctrl ? "⌃" : ""}${s.alt ? "⌥" : ""}${s.shift ? "⇧" : ""}${s.mod ? "⌘" : ""}${key}`;
  return [s.mod && "Ctrl", s.alt && "Alt", s.shift && "Shift", key].filter(Boolean).join("+");
}

export function isDictationHotkey(ev: HotkeyEvent, mac: boolean, shortcut = DEFAULT_DICTATION_SHORTCUT): boolean {
  if (ev.repeat || (!mac && ev.metaKey)) return false;
  return sameShortcut(pressed(ev, mac), shortcut);
}

/** Letting go of any key in the shortcut ends push-to-talk. */
export function releasesShortcut(ev: { key: string; code?: string }, shortcut: Shortcut): boolean {
  if (shortcutKey(ev) === shortcut.key || ev.key.toLowerCase() === shortcut.key) return true;
  if (ev.key === "Meta" || ev.key === "Control") return shortcut.mod || shortcut.ctrl;
  return ev.key === "Alt" && shortcut.alt;
}

export function dictationHotkeyLabel(mac: boolean, shortcut = DEFAULT_DICTATION_SHORTCUT): string {
  return shortcutLabel(shortcut, mac);
}

/** Names shared with `src-tauri/src/browser_keys.js`, which reads them inside a page. */
export type BrowserKey =
  | "address" | "new-tab" | "close-tab" | "reopen-tab" | "reload" | "hard-reload" | "find" | "bookmark"
  | "settings" | "palette" | "toggle" | "zoom-in" | "zoom-out" | "zoom-reset" | "back" | "forward";

const BROWSER_KEYS: Record<string, BrowserKey> = {
  l: "address", t: "new-tab", r: "reload", f: "find", d: "bookmark",
  "=": "zoom-in", "+": "zoom-in", "-": "zoom-out", "0": "zoom-reset",
};
const BROWSER_SHIFTED: Record<string, BrowserKey> = {
  t: "reopen-tab", r: "hard-reload", b: "toggle", "=": "zoom-in", "+": "zoom-in",
};

/** Mod+Shift+B shows or hides the browser. The rest act on the page on screen. */
export function browserHotkey(ev: HotkeyEvent, mac: boolean): BrowserKey | null {
  if (!mac && ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
    return ev.key === "ArrowLeft" ? "back" : ev.key === "ArrowRight" ? "forward" : null;
  }
  if (ev.altKey || (mac ? !ev.metaKey || ev.ctrlKey : !ev.ctrlKey || ev.metaKey)) return null;
  const key = ev.key.toLowerCase();
  const name = mac && !ev.shiftKey && key === "[" ? "back"
    : mac && !ev.shiftKey && key === "]" ? "forward"
    : (ev.shiftKey ? BROWSER_SHIFTED : BROWSER_KEYS)[key];
  if (!name || (ev.repeat && !name.startsWith("zoom"))) return null;
  return name;
}

export function isCloseTabHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "w");
}
