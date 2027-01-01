type HotkeyEvent = {
  key: string;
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

/** Mod+Shift+D starts or finishes dictation. */
export function isDictationHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "d", true);
}

export function dictationHotkeyLabel(mac: boolean): string {
  return mac ? "⇧⌘D" : "Ctrl+Shift+D";
}

export function isCloseTabHotkey(ev: HotkeyEvent, mac: boolean): boolean {
  return isModHotkey(ev, mac, "w");
}
