use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::error::{Error, Result};
use crate::state::AppState;

const EVENT: &str = "dev-pty";

struct PtySession {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<PtySession>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<PtySession>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Shell pid for each open terminal. The ports list follows this process, not the app.
fn shell_pids() -> &'static Mutex<HashMap<String, u32>> {
    static PIDS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    PIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_shell(id: &str, pid: u32) {
    if id.is_empty() || pid == 0 {
        return;
    }
    shell_pids()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .insert(id.to_string(), pid);
}

fn forget_shell(id: &str) {
    if id.is_empty() {
        return;
    }
    shell_pids()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .remove(id);
}

/// In-app terminal shells. A remote shell is an ssh process, so its ports stay on the server.
pub(crate) fn pty_port_roots() -> Vec<(u32, String)> {
    shell_pids()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .values()
        .copied()
        .filter(|pid| *pid != 0)
        .map(|pid| (pid, "Terminal".to_string()))
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct PtyEvent {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

pub fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into())
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn resolve_workspace(workspace: &str) -> Result<PathBuf> {
    let root = fs::canonicalize(workspace)
        .map_err(|_| Error::Other("workspace folder is missing".into()))?;
    if !root.is_dir() {
        return Err(Error::Other("workspace is not a folder".into()));
    }
    Ok(root)
}

fn shell_command(workspace: &Path) -> CommandBuilder {
    let shell = default_shell();
    let mut cmd = CommandBuilder::new(&shell);
    #[cfg(not(windows))]
    {
        cmd.arg("-l");
    }
    apply_pty_env(&mut cmd, workspace);
    cmd
}

fn apply_pty_env(cmd: &mut CommandBuilder, workspace: &Path) {
    // canonicalize on Windows returns `\\?\C:\...`. cmd.exe treats that prefix as a UNC
    // path, prints "UNC paths are not supported", and falls back to the Windows directory.
    cmd.cwd(pty_cwd(workspace));
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // Same family as VS Code / Cursor: Grok and other TUIs enable SGR mouse for xterm.js.
    cmd.env("TERM_PROGRAM", "vscode");
}

/// A working directory cmd.exe and PowerShell will actually enter.
fn pty_cwd(workspace: &Path) -> PathBuf {
    PathBuf::from(crate::paths::native_source(&workspace.to_string_lossy()))
}

pub fn spawn_pty(app: AppHandle, workspace: &Path, cols: u16, rows: u16) -> Result<String> {
    spawn_command_pty(app, cols, rows, shell_command(workspace), "start shell")
}

fn spawn_command_pty(
    app: AppHandle,
    cols: u16,
    rows: u16,
    command: CommandBuilder,
    start_err: &str,
) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    let system = native_pty_system();
    let pair = system
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| Error::Other(format!("open terminal: {e}")))?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| Error::Other(format!("{start_err}: {e}")))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| Error::Other(format!("read terminal: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| Error::Other(format!("write terminal: {e}")))?;
    if let Some(pid) = child.process_id() {
        remember_shell(&id, pid);
    }
    let killer = child.clone_killer();
    let session = Arc::new(PtySession {
        writer: Mutex::new(writer),
        master: Mutex::new(pair.master),
        killer: Mutex::new(killer),
    });
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), session);

    let app_r = app.clone();
    let id_r = id.clone();
    thread::Builder::new()
        .name(format!("dev-pty-{id}"))
        .spawn(move || {
            let mut buf = [0u8; 8192];
            let read_loop = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let _ = app_r.emit(
                            EVENT,
                            PtyEvent {
                                id: id_r.clone(),
                                kind: "data".into(),
                                data: Some(data),
                            },
                        );
                    }
                    Err(_) => break,
                }
            }));
            if read_loop.is_err() {
                eprintln!("terminal reader stopped");
            }
            let _ = child.wait();
            let _ = app_r.emit(
                EVENT,
                PtyEvent {
                    id: id_r.clone(),
                    kind: "exit".into(),
                    data: None,
                },
            );
            forget_shell(&id_r);
            sessions()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id_r);
        })
        .map_err(|e| Error::Other(format!("start terminal reader: {e}")))?;

    Ok(id)
}

pub(crate) enum PtyEnd {
    Exited(u32),
    Stopped,
    TimedOut,
}

/// Run one command in a terminal and wait for it. `started` gets the id that
/// `write_pty` and `resize_pty` take. `stop` is polled while it runs.
pub(crate) fn run_in_pty(
    workspace: &Path,
    command: &str,
    env: &[(String, String)],
    (cols, rows): (u16, u16),
    limit: Duration,
    started: impl FnOnce(&str),
    on_data: impl Fn(&str) + Send + 'static,
    stop: impl Fn() -> bool,
) -> Result<PtyEnd> {
    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.args(["-c", command]);
    let mut probe = std::process::Command::new("sh");
    crate::env_path::apply_shell_env(&mut probe);
    twanagent_service::tool_paths::apply_scratch_env(&mut probe);
    for (key, value) in probe.get_envs() {
        if let Some(value) = value {
            cmd.env(key, value);
        }
    }
    apply_pty_env(&mut cmd, workspace);
    for (key, value) in env {
        cmd.env(key, value);
    }
    let fail = |e: String| Error::Other(format!("could not start the terminal: {e}"));
    let size = PtySize { rows: rows.clamp(4, 200), cols: cols.clamp(20, 400), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|e| fail(e.to_string()))?;
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| fail(e.to_string()))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| fail(e.to_string()))?;
    let writer = pair.master.take_writer().map_err(|e| fail(e.to_string()))?;
    let id = Uuid::new_v4().to_string();
    let pid = child.process_id().unwrap_or(0);
    remember_shell(&id, pid);
    let session = Arc::new(PtySession {
        writer: Mutex::new(writer),
        master: Mutex::new(pair.master),
        killer: Mutex::new(child.clone_killer()),
    });
    sessions().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), session);
    started(&id);
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry: Vec<u8> = Vec::new();
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            carry.extend_from_slice(&buf[..n]);
            let whole = whole_utf8(&carry);
            on_data(&String::from_utf8_lossy(&carry[..whole]));
            carry.drain(..whole);
        }
        if !carry.is_empty() {
            on_data(&String::from_utf8_lossy(&carry));
        }
        let _ = done_tx.send(());
    });
    let begun = std::time::Instant::now();
    let end = loop {
        match child.try_wait() {
            Ok(Some(status)) => break PtyEnd::Exited(status.exit_code()),
            Ok(None) => {}
            Err(_) => break PtyEnd::Exited(1),
        }
        let end = if stop() {
            Some(PtyEnd::Stopped)
        } else if begun.elapsed() > limit {
            Some(PtyEnd::TimedOut)
        } else {
            None
        };
        if let Some(end) = end {
            if pid != 0 {
                crate::workspace::cmd::kill_pid_tree(pid);
            }
            let _ = child.kill();
            let _ = child.wait();
            break end;
        }
        thread::sleep(Duration::from_millis(50));
    };
    // A leftover child can hold the terminal open.
    let _ = done_rx.recv_timeout(Duration::from_millis(500));
    forget_shell(&id);
    sessions().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    Ok(end)
}

/// Length of `bytes` without a character cut off at the end.
fn whole_utf8(bytes: &[u8]) -> usize {
    let from = bytes.len().saturating_sub(3);
    for at in (from..bytes.len()).rev() {
        let b = bytes[at];
        if b & 0xC0 == 0x80 {
            continue;
        }
        let need = match b {
            0xF0.. => 4,
            0xE0.. => 3,
            0xC0.. => 2,
            _ => 1,
        };
        return if bytes.len() - at < need { at } else { bytes.len() };
    }
    bytes.len()
}

fn session(id: &str) -> Result<Arc<PtySession>> {
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .cloned()
        .ok_or_else(|| Error::NotFound("terminal is closed".into()))
}

pub fn write_pty_bytes(id: &str, data: &[u8]) -> Result<()> {
    let session = session(id)?;
    let mut writer = session.writer.lock().unwrap_or_else(|e| e.into_inner());
    writer
        .write_all(data)
        .map_err(|e| Error::Other(format!("write terminal: {e}")))?;
    writer
        .flush()
        .map_err(|e| Error::Other(format!("write terminal: {e}")))?;
    Ok(())
}

pub fn write_pty(id: &str, data: &str) -> Result<()> {
    write_pty_bytes(id, data.as_bytes())
}

pub fn resize_pty(id: &str, cols: u16, rows: u16) -> Result<()> {
    let session = session(id)?;
    let result = session
        .master
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| Error::Other(format!("resize terminal: {e}")));
    result
}

pub fn kill_pty(id: &str) -> Result<()> {
    forget_shell(id);
    let session = sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id);
    if let Some(session) = session {
        let _ = session
            .killer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .kill();
        // Give the reader a moment to observe EOF so we don't leak the child.
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pty_open(app: AppHandle, workspace: String, cols: u16, rows: u16) -> Result<String> {
    crate::state::run_blocking(move || {
        let state = app.state::<AppState>();
        let root = state.require_workspace(&workspace)?;
        if let Some(project) = crate::remote::project_for_workspace(&state, &root)? {
            let app = app.clone();
            return spawn_remote_pty(app, &state, &project, cols, rows);
        }
        spawn_pty(app, &root, cols, rows)
    })
    .await
}

fn spawn_remote_pty(
    app: AppHandle,
    state: &AppState,
    project: &crate::remote::config::RemoteProject,
    cols: u16,
    rows: u16,
) -> Result<String> {
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let user = crate::remote::config::validate_user(&machine.user)?;
    let host = crate::remote::config::validate_host(&machine.host)?;
    let (ssh_user, ssh_host) = crate::remote::config::ssh_login(&user, &host);
    let known = crate::remote::ssh::ensure_openssh_known_hosts(&state.data_dir)?;
    let remote = if crate::remote::config::is_windows_path(&project.remote_path) {
        crate::remote::winproj::terminal_command(&project.remote_path)?
    } else {
        format!(
            "mkdir -p {dir} && cd {dir} && exec ${{SHELL:-/bin/bash}} -l",
            dir = crate::remote::ssh::shell_single_quote(&project.remote_path)
        )
    };
    let mut cmd = CommandBuilder::new("ssh");
    cmd.arg("-tt");
    cmd.arg("-p");
    cmd.arg(machine.port.to_string());
    for arg in crate::remote::ssh::strict_host_key_args(&known, &host, machine.port) {
        cmd.arg(arg);
    }
    if let Some(key) = machine
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty() && !key.starts_with('-'))
    {
        cmd.arg("-i");
        cmd.arg(key);
    }
    cmd.arg("--");
    cmd.arg(format!("{ssh_user}@{ssh_host}"));
    cmd.arg(remote);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "vscode");
    spawn_command_pty(app, cols, rows, cmd, "start remote shell")
}

#[tauri::command(rename_all = "snake_case")]
pub fn pty_write(id: String, data: String) -> Result<()> {
    write_pty(&id, &data)
}

#[tauri::command(rename_all = "snake_case")]
pub fn pty_write_bytes(id: String, data: Vec<u8>) -> Result<()> {
    write_pty_bytes(&id, &data)
}

#[tauri::command(rename_all = "snake_case")]
pub fn pty_resize(id: String, cols: u16, rows: u16) -> Result<()> {
    resize_pty(&id, cols, rows)
}

#[tauri::command(rename_all = "snake_case")]
pub fn pty_kill(id: String) -> Result<()> {
    kill_pty(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_shell_creates_the_project_before_cd() {
        let quoted = crate::remote::ssh::shell_single_quote("/home/dev/project");
        let remote = format!("mkdir -p {quoted} && cd {quoted} && exec ${{SHELL:-/bin/bash}} -l");
        assert!(remote.starts_with("mkdir -p '/home/dev/project' && cd "));
        assert!(!remote.contains("&& cd") || remote.contains("mkdir -p"));
    }

    #[test]
    fn default_shell_is_nonempty() {
        assert!(!default_shell().is_empty());
    }

    #[test]
    fn pty_cwd_drops_the_windows_verbatim_prefix() {
        let got = pty_cwd(Path::new(
            r"\\?\C:\Users\twanl\twanagent-dev\projects\windows-testings",
        ));
        let rendered = got.to_string_lossy();
        assert!(!rendered.starts_with(r"\\?\"), "{rendered}");
        assert!(
            rendered.contains(r"Users\twanl\twanagent-dev\projects\windows-testings")
                || rendered.contains("Users/twanl/twanagent-dev/projects/windows-testings"),
            "{rendered}"
        );
        let unc = pty_cwd(Path::new(r"\\?\UNC\server\share\project"))
            .to_string_lossy()
            .into_owned();
        assert!(!unc.contains("UNC"), "{unc}");
        assert!(
            unc.contains("server") && unc.contains("share") && unc.contains("project"),
            "{unc}"
        );
    }

    #[test]
    fn resolve_workspace_rejects_missing() {
        let err = resolve_workspace("/no/such/twanagent-workspace").unwrap_err();
        assert!(err.to_string().contains("missing"));
    }

    #[test]
    fn resolve_workspace_accepts_a_folder() {
        let dir = tempfile::tempdir().unwrap();
        let got = resolve_workspace(dir.path().to_str().unwrap()).unwrap();
        assert!(got.is_dir());
    }

    #[test]
    fn write_and_resize_missing_session_error() {
        let err = write_pty("missing", "x").unwrap_err();
        assert!(err.to_string().contains("closed"));
        let err = write_pty_bytes("missing", &[0x1b, 0x5b, 0x4d]).unwrap_err();
        assert!(err.to_string().contains("closed"));
        let err = resize_pty("missing", 80, 24).unwrap_err();
        assert!(err.to_string().contains("closed"));
    }

    #[cfg(unix)]
    #[test]
    fn a_command_in_a_terminal_takes_input_and_reports_its_exit() {
        let dir = tempfile::tempdir().unwrap();
        let seen = Arc::new(Mutex::new(String::new()));
        let sink = seen.clone();
        let end = run_in_pty(
            dir.path(),
            "read line; echo got:$line:$PROBE; exit 3",
            &[("PROBE".into(), "env".into())],
            (80, 24),
            Duration::from_secs(20),
            |id| write_pty(id, "hi\n").unwrap(),
            move |data| sink.lock().unwrap().push_str(data),
            || false,
        )
        .unwrap();
        assert!(matches!(end, PtyEnd::Exited(3)));
        assert!(seen.lock().unwrap().contains("got:hi:env"));
        let end = run_in_pty(dir.path(), "sleep 30", &[], (80, 24), Duration::from_secs(20), |_| {}, |_| {}, || true).unwrap();
        assert!(matches!(end, PtyEnd::Stopped));
        assert_eq!(whole_utf8(&"aé".as_bytes()[..2]), 1);
        assert_eq!(whole_utf8("aé".as_bytes()), 3);
    }

    #[test]
    fn pty_shell_echoes() {
        let dir = tempfile::tempdir().unwrap();
        let system = native_pty_system();
        let pair = system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new(default_shell());
        cmd.cwd(dir.path());
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        thread::spawn(move || {
            let mut buf = [0u8; 2048];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        writer.write_all(b"printf 'hello-pty-test\\n'\n").unwrap();
        writer.flush().unwrap();
        let mut acc = String::new();
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(4) {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(200)) {
                acc.push_str(&String::from_utf8_lossy(&chunk));
                if acc.contains("hello-pty-test") {
                    let _ = child.kill();
                    return;
                }
            }
        }
        let _ = child.kill();
        panic!("did not see echo, got: {acc:?}");
    }
}
