export type ClosableTab =
  | { kind: "settings" }
  | { kind: "browser"; id: string }
  | { kind: "file"; path: string }
  | { kind: "chat"; id: string };

export type ActiveTabSurface = {
  /** Usage, servers, and project settings hide the tab bar. */
  tabBarHidden: boolean;
  settingsOpen: boolean;
  browserFocused: boolean;
  browserActiveId: string | null;
  editorFocus: "chat" | "file";
  editorActivePath: string | null;
  activeChatId: string;
};

/** Which chrome tab ⌘W should close. Matches the tab that is drawn selected. */
export function activeTabToClose(input: ActiveTabSurface): ClosableTab | null {
  if (input.tabBarHidden) return null;
  if (input.settingsOpen) return { kind: "settings" };
  // A focused browser hides the chat and file selection, even with no page id.
  if (input.browserFocused) {
    const id = input.browserActiveId?.trim() ?? "";
    return id ? { kind: "browser", id } : null;
  }
  if (input.editorFocus === "file") {
    const path = input.editorActivePath?.trim() ?? "";
    return path ? { kind: "file", path } : null;
  }
  const chatId = input.activeChatId.trim();
  return chatId ? { kind: "chat", id: chatId } : null;
}
