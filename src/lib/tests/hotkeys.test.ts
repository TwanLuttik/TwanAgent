import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCloseTabHotkey, isCommandPaletteHotkey, isNewChatDialogHotkey, isNewChatHotkey, isSettingsHotkey } from "../hotkeys.ts";

function key(
  partial: Partial<{
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    repeat: boolean;
  }>,
) {
  return {
    key: "n",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    ...partial,
  };
}

describe("isNewChatHotkey", () => {
  it("matches ⌘N on macOS and Ctrl+N elsewhere", () => {
    assert.equal(isNewChatHotkey(key({ metaKey: true }), true), true);
    assert.equal(isNewChatHotkey(key({ key: "N", metaKey: true }), true), true);
    assert.equal(isNewChatHotkey(key({ ctrlKey: true }), false), true);
  });

  it("ignores the other platform modifier, extras, and repeats", () => {
    assert.equal(isNewChatHotkey(key({ ctrlKey: true }), true), false);
    assert.equal(isNewChatHotkey(key({ metaKey: true }), false), false);
    assert.equal(isNewChatHotkey(key({ metaKey: true, shiftKey: true }), true), false);
    assert.equal(isNewChatHotkey(key({ metaKey: true, altKey: true }), true), false);
    assert.equal(isNewChatHotkey(key({ metaKey: true, repeat: true }), true), false);
    assert.equal(isNewChatHotkey(key({ metaKey: true, key: "t" }), true), false);
    assert.equal(isNewChatHotkey(key({}), true), false);
  });
});

describe("isNewChatDialogHotkey", () => {
  it("matches ⇧⌘N on macOS and Ctrl+Shift+N elsewhere", () => {
    assert.equal(isNewChatDialogHotkey(key({ key: "N", metaKey: true, shiftKey: true }), true), true);
    assert.equal(isNewChatDialogHotkey(key({ key: "N", ctrlKey: true, shiftKey: true }), false), true);
  });

  it("needs Shift and ignores extras and repeats", () => {
    assert.equal(isNewChatDialogHotkey(key({ metaKey: true }), true), false);
    assert.equal(isNewChatDialogHotkey(key({ ctrlKey: true, shiftKey: true }), true), false);
    assert.equal(isNewChatDialogHotkey(key({ metaKey: true, shiftKey: true, altKey: true }), true), false);
    assert.equal(isNewChatDialogHotkey(key({ metaKey: true, shiftKey: true, repeat: true }), true), false);
  });
});

describe("isSettingsHotkey", () => {
  it("matches ⌘, on macOS and Ctrl+, elsewhere", () => {
    assert.equal(isSettingsHotkey(key({ key: ",", metaKey: true }), true), true);
    assert.equal(isSettingsHotkey(key({ key: ",", ctrlKey: true }), false), true);
  });

  it("ignores the other platform modifier, extras, and repeats", () => {
    assert.equal(isSettingsHotkey(key({ key: ",", ctrlKey: true }), true), false);
    assert.equal(isSettingsHotkey(key({ key: ",", metaKey: true }), false), false);
    assert.equal(isSettingsHotkey(key({ key: ",", metaKey: true, shiftKey: true }), true), false);
    assert.equal(isSettingsHotkey(key({ key: ",", metaKey: true, altKey: true }), true), false);
    assert.equal(isSettingsHotkey(key({ key: ",", metaKey: true, repeat: true }), true), false);
    assert.equal(isSettingsHotkey(key({ key: "n", metaKey: true }), true), false);
    assert.equal(isSettingsHotkey(key({ key: "," }), true), false);
  });
});

describe("isCloseTabHotkey", () => {
  it("matches ⌘W on macOS and Ctrl+W elsewhere", () => {
    assert.equal(isCloseTabHotkey(key({ key: "w", metaKey: true }), true), true);
    assert.equal(isCloseTabHotkey(key({ key: "W", metaKey: true }), true), true);
    assert.equal(isCloseTabHotkey(key({ key: "w", ctrlKey: true }), false), true);
  });

  it("ignores the other platform modifier, extras, and repeats", () => {
    assert.equal(isCloseTabHotkey(key({ key: "w", ctrlKey: true }), true), false);
    assert.equal(isCloseTabHotkey(key({ key: "w", metaKey: true }), false), false);
    assert.equal(isCloseTabHotkey(key({ key: "w", metaKey: true, shiftKey: true }), true), false);
    assert.equal(isCloseTabHotkey(key({ key: "w", metaKey: true, altKey: true }), true), false);
    assert.equal(isCloseTabHotkey(key({ key: "w", metaKey: true, repeat: true }), true), false);
    assert.equal(isCloseTabHotkey(key({ key: "n", metaKey: true }), true), false);
    assert.equal(isCloseTabHotkey(key({ key: "w" }), true), false);
  });
});

describe("isCommandPaletteHotkey", () => {
  it("matches ⌘K on macOS and Ctrl+K elsewhere", () => {
    assert.equal(isCommandPaletteHotkey(key({ key: "k", metaKey: true }), true), true);
    assert.equal(isCommandPaletteHotkey(key({ key: "K", metaKey: true }), true), true);
    assert.equal(isCommandPaletteHotkey(key({ key: "k", ctrlKey: true }), false), true);
  });

  it("ignores the other platform modifier, extras, and repeats", () => {
    assert.equal(isCommandPaletteHotkey(key({ key: "k", ctrlKey: true }), true), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "k", metaKey: true }), false), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "k", metaKey: true, shiftKey: true }), true), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "k", metaKey: true, altKey: true }), true), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "k", metaKey: true, repeat: true }), true), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "n", metaKey: true }), true), false);
    assert.equal(isCommandPaletteHotkey(key({ key: "k" }), true), false);
  });
});
