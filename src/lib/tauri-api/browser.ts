import { invoke } from "@tauri-apps/api/core";

export function browserOpen(id: string, url: string): Promise<void> {
  return invoke("browser_open", { id, url });
}

export function browserClose(id: string): Promise<void> {
  return invoke("browser_close", { id });
}

export function browserPlace(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  visible: boolean,
): Promise<void> {
  return invoke("browser_place", { id, x, y, width, height, visible });
}

export function browserBack(id: string): Promise<void> {
  return invoke("browser_back", { id });
}

export function browserForward(id: string): Promise<void> {
  return invoke("browser_forward", { id });
}

export function browserReload(id: string): Promise<void> {
  return invoke("browser_reload", { id });
}

export function browserGo(id: string, url: string): Promise<void> {
  return invoke("browser_go", { id, url });
}
