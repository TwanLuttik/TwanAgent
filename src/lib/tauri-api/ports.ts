import { invoke } from "@tauri-apps/api/core";

/** A TCP port opened by an agent command or an in-app terminal. */
export type ListeningPort = {
  port: number;
  pid: number;
  name: string;
  label: string;
  /** Agent command that opened the port. Empty for an in-app terminal. */
  command_id: string;
};

export function listListeningPorts(): Promise<ListeningPort[]> {
  return invoke("list_listening_ports");
}

export function stopListeningPort(pid: number): Promise<void> {
  return invoke("stop_listening_port", { pid });
}
