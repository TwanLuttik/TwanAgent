/** Paths on a server. Windows paths are kept as `C:/…` and compare without case. */

export const WINDOWS_GIT_NOTE = "Install Git for Windows on that machine. The app can't install it there.";
export const WINDOWS_SYNC_NOTE = "MCP servers that start a program by a Unix path are left out on Windows.";
export const WINDOWS_SHELL_NOTE =
  "That server runs Windows. Shell commands run in cmd.exe, so use cmd syntax (dir, type, %VAR%) or wrap PowerShell in powershell -NoProfile -Command \"...\".";

export function isWindowsRemotePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path.trim());
}

function reserved(name: string): boolean {
  const stem = name.split(".")[0].trimEnd();
  return /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(stem);
}

function badName(name: string): boolean {
  return name === ".." || /[\x00-\x1f<>:"|?*]/.test(name) || /[. ]$/.test(name) || reserved(name);
}

/** `c:\Work\My App\` as `C:/Work/My App`. Null for anything that is not a folder on a drive. */
export function windowsRemotePath(raw: string): string | null {
  const path = raw.trim();
  if (!isWindowsRemotePath(path)) return null;
  const parts = path.slice(3).split(/[\\/]/).filter((part) => part && part !== ".");
  if (!parts.length || parts.some(badName)) return null;
  return `${path[0].toUpperCase()}:/${parts.join("/")}`;
}

/** Join parts onto a server folder. Unix paths are joined as before. */
export function joinRemotePath(base: string, ...parts: string[]): string {
  if (!isWindowsRemotePath(base)) return [base.replace(/\/$/, ""), ...parts].join("/");
  const joined = windowsRemotePath([base.trim(), ...parts].join("/"));
  if (!joined) throw new Error(`"${parts.join("/")}" can't be used as a folder name on Windows.`);
  return joined;
}

export function sameRemotePath(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isWindowsRemotePath(a) || !isWindowsRemotePath(b)) return false;
  const left = windowsRemotePath(a);
  return left !== null && left.toLowerCase() === windowsRemotePath(b)?.toLowerCase();
}

/** A typed full Windows path on a server, as the project it names. */
export function typedWindowsProject(raw: string): { name: string; path: string } | null {
  const path = windowsRemotePath(raw);
  return path ? { name: path.slice(path.lastIndexOf("/") + 1), path } : null;
}

/** Where a project typed for a machine goes: a full Windows path as is, otherwise under home. */
export function machineProject(home: string, typed: string): { name: string; path: string } {
  if (isWindowsRemotePath(home) && isWindowsRemotePath(typed)) {
    const project = typedWindowsProject(typed);
    if (!project) throw new Error("Use a folder path such as C:/projects/app.");
    return project;
  }
  const folder = typed.trim().replace(/^\/+|\/+$/g, "");
  return { name: folder, path: joinRemotePath(home, folder) };
}
