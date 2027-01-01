import { invoke } from "@tauri-apps/api/core";
import { noteCapabilitiesChanged } from "../file-structure.ts";

function changing<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args).finally(noteCapabilitiesChanged);
}

export type Entry = {
  name: string;
  path: string;
  kind: "file" | "dir" | string;
  size: number | null;
  /** Milliseconds. Present for files. A replaced icon changes this, so the sidebar reloads it. */
  modified?: number | null;
};

export function listDir(workspace: string, path = ""): Promise<Entry[]> {
  return invoke("list_dir", { workspace, path });
}

export type TreeSnapshot = { signature: string; dirs: string[]; files?: string[]; unchanged?: boolean };

/** File and folder paths, hashed. Unchanged when only file contents change. Works for remote projects. */
export function treeSignature(workspace: string, known = ""): Promise<TreeSnapshot> {
  return invoke("tree_signature", { workspace, known: known || null });
}

export function readFile(
  workspace: string,
  path: string,
  offset?: number,
  limit?: number,
): Promise<string> {
  return invoke("read_file", { workspace, path, offset, limit });
}

/** A local PDF as base64. The webview cannot fetch the asset URL itself. */
export function readPdf(workspace: string, path: string): Promise<string> {
  return invoke("read_pdf", { workspace, path });
}

/** Content search. Works for a local folder and a cloud project. */
export function grep(workspace: string, pattern: string, path = "", glob = ""): Promise<string> {
  return invoke("grep", { workspace, pattern, path, glob });
}

/** Path search. Works for a local folder and a cloud project. */
export function glob(workspace: string, pattern: string, path = ""): Promise<string> {
  return invoke("glob", { workspace, pattern, path });
}

export function readUserMcp(path: string): Promise<string> {
  return invoke("read_user_mcp", { path });
}

export function writeUserMcp(path: string, contents: string): Promise<void> {
  return changing("write_user_mcp", { path, contents });
}

export function openUserMcp(path: string): Promise<void> {
  return invoke("open_user_mcp", { path });
}

export function mcpAuthNames(): Promise<string[]> {
  return invoke("mcp_auth_names");
}

export function mcpClearAuth(name: string): Promise<void> {
  return changing("mcp_clear_auth", { name });
}

export function mcpSignIn(name: string): Promise<void> {
  return changing("mcp_sign_in", { name });
}

export type McpCatalogRow = {
  name: string;
  transport: "http" | "stdio";
  url: string;
  command: string;
  template: string;
  default_enabled: boolean;
  project_enabled: boolean | null;
  enabled: boolean;
  authed: boolean;
};

export function mcpCatalog(projectPath = ""): Promise<McpCatalogRow[]> {
  return invoke("mcp_catalog", { projectPath, project_path: projectPath });
}

export function mcpAdd(input: {
  name: string;
  transport: "http" | "stdio";
  url: string;
  command: string;
  args: string[];
  template: string;
}): Promise<McpCatalogRow> {
  return changing("mcp_add", input);
}

export function mcpSetDefault(name: string, enabled: boolean): Promise<void> {
  return changing("mcp_set_default", { name, enabled });
}

export function mcpSetProject(projectPath: string, name: string, mode: "default" | "on" | "off"): Promise<void> {
  return changing("mcp_set_project", { projectPath, project_path: projectPath, name, mode });
}

export function mcpRemove(name: string): Promise<void> {
  return changing("mcp_remove", { name });
}

export type SkillState = {
  name: string;
  default_enabled: boolean;
  project_enabled: boolean | null;
  enabled: boolean;
};

export function skillStates(projectPath: string, names: string[]): Promise<SkillState[]> {
  return invoke("skill_states", { projectPath, project_path: projectPath, names });
}

export function skillSetProject(projectPath: string, name: string, mode: "default" | "on" | "off"): Promise<void> {
  return changing("skill_set_project", { projectPath, project_path: projectPath, name, mode });
}

export type SkillFile = {
  path: string;
  read_path: string;
  home: boolean;
  origin: string;
};

export function listSkillFiles(workspace?: string | null): Promise<SkillFile[]> {
  return invoke("list_skill_files", { workspace: workspace || null });
}

export function readUserSkill(path: string): Promise<string> {
  return invoke("read_user_skill", { path });
}

export function loadSkill(workspace: string, name: string): Promise<string> {
  return invoke("load_skill", { workspace, name });
}

export function writeUserSkill(path: string, contents: string): Promise<void> {
  return changing("write_user_skill", { path, contents });
}

export function resolveFile(workspace: string, path: string): Promise<string> {
  return invoke("resolve_file", { workspace, path });
}

export function existingFiles(workspace: string, paths: string[]): Promise<string[]> {
  return invoke("existing_files", { workspace, paths });
}

export type FilePreview = {
  path: string;
  name: string;
  size: number;
  binary: boolean;
  lines?: number | null;
  preview?: string | null;
  modified?: number | null;
};

export function filePreview(workspace: string, path: string): Promise<FilePreview> {
  return invoke("file_preview", { workspace, path });
}

export function renamePath(workspace: string, path: string, name: string): Promise<string> {
  return changing("rename_path", { workspace, path, name });
}

export function movePaths(workspace: string, paths: string[], dest: string): Promise<string[]> {
  return changing("move_paths", { workspace, paths, dest });
}

export function deletePaths(workspace: string, paths: string[]): Promise<void> {
  return changing("delete_paths", { workspace, paths });
}

export function createDir(workspace: string, parent: string, name: string): Promise<string> {
  return changing("create_dir", { workspace, parent, name });
}

export function writeFile(workspace: string, path: string, contents: string): Promise<void> {
  return changing("write_file", { workspace, path, contents });
}

export function editFile(
  workspace: string,
  path: string,
  oldString: string,
  newString: string,
): Promise<void> {
  return changing("edit_file", {
    workspace,
    path,
    oldString,
    newString,
    old_string: oldString,
    new_string: newString,
  });
}
