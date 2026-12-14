import { invoke } from "@tauri-apps/api/core";
import type { ChatMessage } from "../chat-types.ts";
import type { BotMachine, DesktopBot } from "../bot-homes.ts";

export type BotList = {
  bots: DesktopBot[];
  lifted: string[];
};

export type OpenBot = DesktopBot & {
  messages: ChatMessage[];
};

export function listBots(): Promise<BotList> {
  return invoke("list_bots");
}

export function listBotMachines(): Promise<BotMachine[]> {
  return invoke("list_bot_machines");
}

export function createBotHome(home: string, title: string, instructions: string): Promise<DesktopBot> {
  return invoke("create_bot", { home, title, instructions });
}

export function moveBot(id: string, home: string, to: string): Promise<DesktopBot> {
  return invoke("move_bot", { id, home, to });
}

export function getBot(id: string, home = ""): Promise<OpenBot> {
  return invoke("get_bot", { id, home });
}

export function botPrompt(
  id: string,
  home: string,
  prompt: string,
  model = "",
  effort = "",
  permission = "",
  contextWindow?: number,
): Promise<void> {
  return invoke("bot_prompt", {
    id,
    home,
    prompt,
    model,
    effort,
    permission,
    contextWindow,
    context_window: contextWindow,
  });
}

export function botCancel(id: string): Promise<void> {
  return invoke("bot_cancel", { id });
}

export function deleteBot(id: string, home: string): Promise<void> {
  return invoke("delete_bot", { id, home });
}
