import { invoke } from "@tauri-apps/api/core";

export type BrowserPageState = {
  url: string;
  title: string;
  loading: boolean;
  progress: number;
  back: boolean;
  forward: boolean;
  /** The first page never arrived. */
  failed: boolean;
};

export type BrowserAction = "stop" | "hard-reload" | "focus" | "blur" | "print";

export function browserOpen(id: string, url: string, options?: { private: boolean; zoom: number }): Promise<void> {
  return invoke("browser_open", { id, url, options });
}

export function browserClose(id: string): Promise<void> {
  return invoke("browser_close", { id });
}

export function browserReset(): Promise<void> {
  return invoke("browser_reset");
}

export function browserConfigure(downloads: boolean, swipe: boolean): Promise<void> {
  return invoke("browser_configure", { downloads, swipe });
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

export function browserAct(id: string, action: BrowserAction): Promise<void> {
  return invoke("browser_act", { id, action });
}

export function browserState(id: string): Promise<BrowserPageState> {
  return invoke("browser_state", { id });
}

export function browserZoom(id: string, zoom: number): Promise<void> {
  return invoke("browser_zoom", { id, zoom });
}

export function browserFind(id: string, query: string, back: boolean, fresh: boolean): Promise<{ found: boolean; count: number }> {
  return invoke("browser_find", { id, query, back, fresh });
}

export function browserSelection(id: string): Promise<string> {
  return invoke("browser_selection", { id });
}

/** A data URL of the page. `preview` is quicker and smaller. */
export function browserCapture(id: string, preview: boolean): Promise<string> {
  return invoke("browser_capture", { id, preview });
}

export function browserReachable(url: string): Promise<boolean> {
  return invoke("browser_reachable", { url });
}

export function browserClearData(): Promise<void> {
  return invoke("browser_clear_data");
}

export function browserRevealDownload(): Promise<void> {
  return invoke("browser_reveal_download");
}
