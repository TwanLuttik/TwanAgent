/** The composer shows a server only before the first message, and only for a local project. */
export function showRunServerChoice(input: { emptyChat: boolean; localProject: boolean }): boolean {
  return input.emptyChat && input.localProject;
}

/**
 * The first send of that empty chat is what copies the folder.
 * A chat that already has messages, a cloud project, and This Mac do not.
 */
export function seedOnSend(input: {
  serverId: string;
  emptyChat: boolean;
  localProject: boolean;
  forcedText: boolean;
}): boolean {
  return showRunServerChoice(input) && input.serverId.trim().length > 0 && !input.forcedText;
}
