import { invoke } from "@tauri-apps/api/core";

export type PreparedImage = {
  id: string;
  path: string;
  name: string;
  mime: string;
  width: number;
  height: number;
  resized: boolean;
  kind?: "file";
  bytes?: number;
};

export function prepareImage(
  bytesBase64: string,
  name: string,
  conversationId?: string,
): Promise<PreparedImage> {
  return invoke("prepare_image", {
    bytesBase64,
    bytes_base64: bytesBase64,
    name,
    conversationId: conversationId ?? null,
    conversation_id: conversationId ?? null,
  });
}

export function prepareImagePath(
  path: string,
  conversationId?: string,
): Promise<PreparedImage> {
  return invoke("prepare_image_path", {
    path,
    conversationId: conversationId ?? null,
    conversation_id: conversationId ?? null,
  });
}

export function prepareFile(
  bytesBase64: string,
  name: string,
  conversationId?: string,
): Promise<PreparedImage> {
  return invoke("prepare_file", {
    bytesBase64,
    bytes_base64: bytesBase64,
    name,
    conversationId: conversationId ?? null,
    conversation_id: conversationId ?? null,
  });
}

export function prepareFilePath(
  path: string,
  conversationId?: string,
): Promise<PreparedImage> {
  return invoke("prepare_file_path", {
    path,
    conversationId: conversationId ?? null,
    conversation_id: conversationId ?? null,
  });
}

export function stageDropPath(path: string, conversationId?: string): Promise<PreparedImage> {
  return invoke("stage_drop_path", {
    path,
    conversationId: conversationId ?? null,
    conversation_id: conversationId ?? null,
  });
}

export function finalizeImage(path: string): Promise<PreparedImage> {
  return invoke("finalize_image", { path });
}

export function imageDataUrl(path: string): Promise<string> {
  return invoke("image_data_url", { path });
}

export function setSpaceCornerImage(path: string): Promise<PreparedImage> {
  return invoke("set_space_corner_image", { path });
}

export function spaceCornerImage(): Promise<PreparedImage | null> {
  return invoke("space_corner_image");
}

export function clearSpaceCornerImage(): Promise<void> {
  return invoke("clear_space_corner_image");
}
