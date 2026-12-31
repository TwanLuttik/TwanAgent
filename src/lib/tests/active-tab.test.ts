import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { activeTabToClose, type ActiveTabSurface } from "../active-tab.ts";

function input(partial: Partial<ActiveTabSurface> = {}): ActiveTabSurface {
  return {
    settingsOpen: false,
    serversOpen: false,
    pullFocused: false,
    pullActiveId: null,
    browserFocused: false,
    browserActiveId: null,
    editorFocus: "chat",
    editorActivePath: null,
    activeChatId: "chat-1",
    ...partial,
  };
}

describe("activeTabToClose", () => {
  it("closes the settings tab while settings is the selected tab", () => {
    assert.deepEqual(activeTabToClose(input({ settingsOpen: true, editorFocus: "file", editorActivePath: "a.ts" })), {
      kind: "settings",
    });
  });

  it("closes the focused pull request ahead of a chat or file", () => {
    assert.deepEqual(
      activeTabToClose(input({ pullFocused: true, pullActiveId: "Twan/coatcheck#148", editorFocus: "file", editorActivePath: "a.ts" })),
      { kind: "pull", id: "Twan/coatcheck#148" },
    );
  });

  it("closes the focused browser tab ahead of a chat or file", () => {
    assert.deepEqual(
      activeTabToClose(input({ browserFocused: true, browserActiveId: "page-1", editorFocus: "file", editorActivePath: "a.ts" })),
      { kind: "browser", id: "page-1" },
    );
  });

  it("closes the active file when the editor is focused", () => {
    assert.deepEqual(activeTabToClose(input({ editorFocus: "file", editorActivePath: "src/a.ts" })), {
      kind: "file",
      path: "src/a.ts",
    });
  });

  it("closes the active chat otherwise", () => {
    assert.deepEqual(activeTabToClose(input()), { kind: "chat", id: "chat-1" });
  });

  it("asks the servers dialog to close instead of closing a tab behind it", () => {
    assert.deepEqual(activeTabToClose(input({ serversOpen: true, pullFocused: true, pullActiveId: "a/b#1" })), { kind: "servers" });
  });

  it("does nothing when nothing is selected", () => {
    assert.equal(activeTabToClose(input({ browserFocused: true, browserActiveId: null })), null);
    assert.equal(activeTabToClose(input({ editorFocus: "file", editorActivePath: null, activeChatId: "" })), null);
    assert.equal(activeTabToClose(input({ activeChatId: "  " })), null);
  });
});
