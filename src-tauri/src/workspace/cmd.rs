use std::collections::{HashMap, HashSet};
use std::io::{ErrorKind, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use super::paths::resolve_in_workspace;
use crate::env_path::apply_shell_env;
use crate::error::{Error, Result};
use crate::process::WindowlessCommand;

pub(crate) const CMD_OUTPUT_LIMIT: usize = 80_000;
const CMD_TIMEOUT_SECS: u64 = 60;
/// A command that backgrounds itself (a server, `cmd &`) only has to start.
const CMD_DETACH_SECS: u64 = 3;
/// How long a launched background job may print before the runner stops listening.
const CMD_STARTUP_WINDOW: Duration = Duration::from_secs(1);
const DETACH_PID_MARKER: &str = "\u{1e}bg:";
/// Double-fork into a new session, then run the command with the user's shell.
const DETACH_LAUNCHER: &str = r#"import os, sys
cmd = sys.argv[1]
read_fd, write_fd = os.pipe()
if os.fork() > 0:
    os.close(write_fd)
    data = b""
    while True:
        chunk = os.read(read_fd, 64)
        if not chunk:
            break
        data += chunk
    os.wait()
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
    raise SystemExit(0)
os.close(read_fd)
os.setsid()
pid = os.fork()
if pid == 0:
    os.close(write_fd)
    devnull = os.open(os.devnull, os.O_RDWR)
    os.dup2(devnull, 0)
    os.execvp("sh", ["sh", "-c", cmd])
os.write(write_fd, ("\u001ebg:%d\n" % os.getpid()).encode())
os.close(write_fd)
os._exit(0)
"#;

struct LiveCommand {
    /// The detached job. A trailing `&` is moved into its own session, so this is that session.
    /// Zero while the shell is still in the foreground and Stop should kill that process tree.
    pid: u32,
    child: Option<u32>,
    stopped: bool,
    /// The command line, shortened. The ports list shows this beside the listener.
    label: String,
}

fn live_commands() -> &'static Mutex<HashMap<String, LiveCommand>> {
    static LIVE: OnceLock<Mutex<HashMap<String, LiveCommand>>> = OnceLock::new();
    LIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Stop a command this chat started. A foreground shell is killed now.
/// A detached job is killed by the pid it printed. Missing ids are already gone.
pub fn stop_command(id: &str) -> Result<()> {
    let live = {
        let mut map = live_commands()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let Some(live) = map.get_mut(id) else {
            return Ok(());
        };
        // A detached job has no runner left to forget it.
        if live.child.is_none() && live.pid != 0 {
            let pid = live.pid;
            map.remove(id);
            drop(map);
            kill_process_group(pid);
            return Ok(());
        }
        // The runner sees `stopped` on its next poll and only then forgets the id.
        // Clearing the pid here keeps a second click from killing a reused process.
        let taken = LiveCommand {
            pid: live.pid,
            child: live.child.take(),
            stopped: true,
            label: std::mem::take(&mut live.label),
        };
        live.pid = 0;
        live.stopped = true;
        taken
    };
    if live.pid != 0 {
        kill_process_group(live.pid);
    }
    if let Some(child) = live.child {
        kill_pid_tree(child);
    }
    Ok(())
}

fn remember_running(id: &str, child: u32, label: String) {
    if id.is_empty() || child == 0 {
        return;
    }
    live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .insert(
            id.to_string(),
            LiveCommand {
                pid: 0,
                child: Some(child),
                stopped: false,
                label,
            },
        );
}

fn remember_command(id: &str, pid: u32) {
    if id.is_empty() || pid == 0 {
        return;
    }
    let mut map = live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    // The foreground shell already stored the command line. Keep it when the job detaches.
    let label = map
        .get(id)
        .map(|live| live.label.clone())
        .unwrap_or_default();
    map.insert(
        id.to_string(),
        LiveCommand {
            pid,
            child: None,
            stopped: false,
            label,
        },
    );
}

/// One line, capped, so a port row can name the command that started it.
fn port_label(command: &str) -> String {
    let collapsed = command.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let short: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{short}…")
    } else {
        short
    }
}

/// Process ids the ports list should claim: a detached session, or the foreground shell.
/// The third value is the command id, so stopping the port can close that conversation's terminal.
pub(crate) fn command_port_roots() -> Vec<(u32, String, String)> {
    live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .iter()
        .filter_map(|(id, live)| {
            if live.stopped {
                return None;
            }
            let pid = if live.pid != 0 {
                live.pid
            } else {
                live.child.unwrap_or(0)
            };
            if pid == 0 {
                None
            } else {
                Some((pid, live.label.clone(), id.clone()))
            }
        })
        .collect()
}

fn announced_commands() -> &'static Mutex<HashSet<String>> {
    static ANNOUNCED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ANNOUNCED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Holds an id as live from before its start event until after its exit event,
/// so a liveness check in between never mistakes it for a finished command.
pub(crate) struct AnnouncedCommand(String);

pub(crate) fn announce_command(id: &str) -> AnnouncedCommand {
    announced_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .insert(id.to_string());
    AnnouncedCommand(id.to_string())
}

impl Drop for AnnouncedCommand {
    fn drop(&mut self) {
        announced_commands()
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(&self.0);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct LiveCommandState {
    pub id: String,
    pub background: bool,
}

/// Every command still running, including background jobs whose turn has ended.
/// The window checks its command cards against this, so a lost event or a
/// background job that exited on its own cannot leave a card up.
pub fn live_command_states() -> Vec<LiveCommandState> {
    let announced = announced_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .clone();
    let mut rows: Vec<LiveCommandState> = announced
        .iter()
        .map(|id| LiveCommandState {
            id: id.clone(),
            background: false,
        })
        .collect();
    let detached: Vec<(String, u32)> = {
        let map = live_commands().lock().unwrap_or_else(|err| err.into_inner());
        map.iter()
            .filter(|(id, _)| !announced.contains(*id))
            .filter_map(|(id, live)| {
                if live.child.is_some() || (live.stopped && live.pid == 0) {
                    rows.push(LiveCommandState {
                        id: id.clone(),
                        background: false,
                    });
                    None
                } else if live.pid != 0 {
                    Some((id.clone(), live.pid))
                } else {
                    None
                }
            })
            .collect()
    };
    if detached.is_empty() {
        return rows;
    }
    let mut sessions: Option<HashSet<u32>> = None;
    for (id, pid) in detached {
        let alive = process_group_alive(pid) || {
            let seen = sessions.get_or_insert_with(live_sessions);
            // An empty list means the scan failed. Keep the job.
            seen.is_empty() || seen.contains(&pid)
        };
        if alive {
            rows.push(LiveCommandState {
                id,
                background: true,
            });
        } else {
            let mut map = live_commands().lock().unwrap_or_else(|err| err.into_inner());
            if map.get(&id).is_some_and(|live| live.pid == pid) {
                map.remove(&id);
            }
        }
    }
    rows
}

fn process_group_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let rc = unsafe { libc::kill(-(pid as i32), 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Children that moved to another process group still share the session.
fn live_sessions() -> HashSet<u32> {
    #[cfg(unix)]
    {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
        let mut seen = HashSet::new();
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );
        for (pid, proc) in system.processes() {
            seen.insert(pid.as_u32());
            if let Some(sid) = proc.session_id().map(Pid::as_u32) {
                seen.insert(sid);
            }
        }
        seen
    }
    #[cfg(not(unix))]
    {
        HashSet::new()
    }
}

/// Drop a detached job once nothing is left in its session.
/// A foreground shell stays until its own runner finishes, so Stop can still find it.
pub(crate) fn release_dead_command_roots(alive: &HashSet<u32>) {
    live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .retain(|_, live| {
            let detached = live.pid != 0 && live.child.is_none() && !live.stopped;
            !detached || alive.contains(&live.pid)
        });
}

fn forget_command(id: &str) {
    if id.is_empty() {
        return;
    }
    live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .remove(id);
}

fn kill_process_group(pid: u32) {
    kill_pid_tree(pid);
}

pub(crate) fn kill_pid_tree(pid: u32) {
    #[cfg(unix)]
    {
        // The launcher's session leader has already exited. Its child, the command, is left behind.
        // A foreground shell is its own session, so killing the group reaches the command too.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
            libc::kill(pid as i32, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = Command::new("taskkill")
            .hide_console_window()
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .status();
    }
}

#[cfg(unix)]
fn set_nonblocking(fd: i32) {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags >= 0 {
        unsafe {
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }
}

/// Append newly available bytes. Returns how many were added, so a live view can show only those.
#[cfg(not(windows))]
fn read_available(file: &mut impl Read, buf: &mut Vec<u8>) -> usize {
    read_pipe(file, buf).0
}

/// `read_available`, plus whether every writer has closed the pipe.
#[cfg(not(windows))]
fn read_pipe(file: &mut impl Read, buf: &mut Vec<u8>) -> (usize, bool) {
    let before = buf.len();
    let mut chunk = [0u8; 8192];
    let closed = loop {
        match file.read(&mut chunk) {
            Ok(0) => break true,
            Ok(n) => {
                if buf.len() < CMD_OUTPUT_LIMIT + 1 {
                    let room = (CMD_OUTPUT_LIMIT + 1).saturating_sub(buf.len());
                    let take = n.min(room);
                    if take > 0 {
                        buf.extend_from_slice(&chunk[..take]);
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) if err.kind() == ErrorKind::WouldBlock => break false,
            Err(_) => break true,
        }
    };
    (buf.len().saturating_sub(before), closed)
}

/// Windows never detaches, so there is nothing to wait for.
#[cfg(windows)]
fn read_pipe(
    file: &mut (impl Read + std::os::windows::io::AsRawHandle),
    buf: &mut Vec<u8>,
) -> (usize, bool) {
    (read_available(file, buf), true)
}

#[cfg(windows)]
fn read_available(
    file: &mut (impl Read + std::os::windows::io::AsRawHandle),
    buf: &mut Vec<u8>,
) -> usize {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn PeekNamedPipe(
            handle: *mut c_void,
            buffer: *mut c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            left: *mut u32,
        ) -> i32;
    }
    let before = buf.len();
    let mut chunk = [0u8; 8192];
    loop {
        let mut available = 0;
        // Windows pipes are blocking. Peek before reading so silence on either stream cannot
        // prevent polling the other stream, child exit, or timeout. This is the sole reader.
        let ok = unsafe {
            PeekNamedPipe(
                file.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || available == 0 {
            break;
        }
        let take = chunk.len().min(available as usize);
        match file.read(&mut chunk[..take]) {
            Ok(0) => break,
            Ok(n) => {
                let room = (CMD_OUTPUT_LIMIT + 1).saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..n.min(room)]);
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    buf.len().saturating_sub(before)
}

fn emit_fresh(buf: &[u8], added: usize, hide: &mut Hide, on_chunk: &mut impl FnMut(&str)) {
    if added == 0 {
        return;
    }
    let start = buf.len().saturating_sub(added);
    let start = floor_char_boundary(buf, start);
    if start >= buf.len() {
        return;
    }
    let text = String::from_utf8_lossy(&buf[start..]);
    let text = hide.stream.push(&hide.redactor, &text);
    if !text.is_empty() {
        on_chunk(&text);
    }
}

/// Keeps credential values out of one live stream.
struct Hide {
    redactor: crate::credentials::Redactor,
    stream: crate::credentials::StreamRedactor,
}

impl Hide {
    fn new() -> Self {
        Self { redactor: crate::credentials::seen_redactor(), stream: Default::default() }
    }
    fn finish(&mut self, on_chunk: &mut impl FnMut(&str)) {
        let rest = self.stream.finish(&self.redactor);
        if !rest.is_empty() {
            on_chunk(&rest);
        }
    }
}

fn floor_char_boundary(buf: &[u8], mut index: usize) -> usize {
    if index >= buf.len() {
        return buf.len();
    }
    while index > 0 && (buf[index] & 0b1100_0000) == 0b1000_0000 {
        index -= 1;
    }
    index
}

fn strip_detach_marker(text: &str) -> String {
    let Some(marker) = text.rfind(DETACH_PID_MARKER) else {
        return text.to_string();
    };
    let mut end = marker + DETACH_PID_MARKER.len();
    let bytes = text.as_bytes();
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end < bytes.len() && bytes[end] == b'\n' {
        end += 1;
    }
    let mut out = String::new();
    out.push_str(&text[..marker]);
    out.push_str(&text[end..]);
    out
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(not(windows))]
fn kill_command_tree(child: &mut std::process::Child) -> Result<()> {
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
    Ok(())
}

#[cfg(windows)]
fn kill_command_tree(child: &mut std::process::Child) -> Result<()> {
    use std::os::windows::process::CommandExt;
    // Kill descendants while the shell is still alive; child.kill() alone leaves servers behind.
    let result = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &child.id().to_string()])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
    match result {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(Error::Other(format!(
            "could not stop Windows command tree: {status}"
        ))),
        Err(err) => Err(Error::Other(format!(
            "could not stop Windows command tree: {err}"
        ))),
    }
}

pub fn run_command(workspace: &Path, command: &str) -> Result<String> {
    run_command_streaming(workspace, command, "", |_| {})
}

/// True when the shell is asked to leave the command running, as `cmd &` does.
/// The runner then returns once the shell exits and leaves that process alive.
/// `&&`, `|&`, and redirects such as `2>&1` or `&>` are not a background job.
/// Neither is an `&` that is escaped, in a comment, or inside a heredoc.
pub fn command_detaches(command: &str) -> bool {
    // cmd.exe uses & to chain commands. Windows commands remain foreground jobs subject to
    // timeout; there is no portable shell syntax for a tracked detached job on Windows.
    if cfg!(windows) {
        return false;
    }
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let chars: Vec<char> = command.chars().collect();
    let mut heredocs: Vec<String> = Vec::new();
    let mut cursor = 0;
    while cursor < chars.len() {
        let index = cursor;
        cursor += 1;
        let ch = chars[index];
        if let Some(open) = quote {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' && open != '\'' {
                escaped = true;
                continue;
            }
            if ch == open {
                quote = None;
            }
            continue;
        }
        if ch == '\\' {
            cursor += 1;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            continue;
        }
        if ch == '#' && (index == 0 || chars[index - 1].is_whitespace() || chars[index - 1] == ';') {
            while cursor < chars.len() && chars[cursor] != '\n' {
                cursor += 1;
            }
            continue;
        }
        if ch == '<' && chars.get(index + 1) == Some(&'<') {
            if chars.get(index + 2) == Some(&'<') {
                cursor = index + 3;
                continue;
            }
            if let Some((word, end)) = heredoc_word(&chars, index + 2) {
                heredocs.push(word);
                cursor = end;
            } else {
                cursor = index + 2;
            }
            continue;
        }
        if ch == '\n' && !heredocs.is_empty() {
            for word in heredocs.drain(..) {
                cursor = skip_heredoc(&chars, cursor, &word);
            }
            continue;
        }
        if ch == '&' && is_background_amp(&chars, index) {
            return true;
        }
    }
    false
}

fn heredoc_word(chars: &[char], mut at: usize) -> Option<(String, usize)> {
    if chars.get(at) == Some(&'-') {
        at += 1;
    }
    while matches!(chars.get(at), Some(' ' | '\t')) {
        at += 1;
    }
    let mut word = String::new();
    while let Some(&ch) = chars.get(at) {
        if ch.is_whitespace() || matches!(ch, ';' | '&' | '|' | '<' | '>' | '(' | ')') {
            break;
        }
        if !matches!(ch, '\'' | '"' | '\\') {
            word.push(ch);
        }
        at += 1;
    }
    // `1 << 4` is a bit shift.
    let first = word.chars().next()?;
    (first.is_alphabetic() || first == '_').then_some((word, at))
}

/// The index after the line that closes this heredoc. Without one, nothing is skipped.
fn skip_heredoc(chars: &[char], start: usize, word: &str) -> usize {
    let mut at = start;
    while at < chars.len() {
        let end = chars[at..]
            .iter()
            .position(|&ch| ch == '\n')
            .map(|len| at + len)
            .unwrap_or(chars.len());
        let line: String = chars[at..end].iter().collect();
        at = (end + 1).min(chars.len());
        if line.trim() == word {
            return at;
        }
    }
    start
}

/// True when this `&` backgrounds a command rather than joining or redirecting one.
fn is_background_amp(chars: &[char], index: usize) -> bool {
    let prev = neighbor_char(chars, index, -1);
    let next = neighbor_char(chars, index, 1);
    if matches!(prev, Some('&' | '>' | '<' | '|')) {
        return false;
    }
    !matches!(next, Some('&' | '>'))
}

fn neighbor_char(chars: &[char], index: usize, dir: isize) -> Option<char> {
    let mut cursor = index as isize + dir;
    while cursor >= 0 && (cursor as usize) < chars.len() && chars[cursor as usize].is_whitespace() {
        cursor += dir;
    }
    if cursor < 0 || cursor as usize >= chars.len() {
        None
    } else {
        Some(chars[cursor as usize])
    }
}

/// Run a shell command and call `on_chunk` with each piece of stdout or stderr as it arrives.
/// The returned string is the same capped result the model sees.
/// `id` lets the app stop a command that was left running in the background.
pub fn run_command_streaming(
    workspace: &Path,
    command: &str,
    id: &str,
    on_chunk: impl FnMut(&str),
) -> Result<String> {
    run_command_with_timeout(
        workspace,
        command,
        id,
        Duration::from_secs(CMD_TIMEOUT_SECS),
        on_chunk,
    )
}

/// Same as `run_command_streaming`, plus how it ended: `background`, `timeout`,
/// `stopped`, or `exit:<code>`. Output that merely mentions the background cannot fake this.
pub fn run_command_traced(
    workspace: &Path,
    command: &str,
    id: &str,
    on_chunk: impl FnMut(&str),
) -> Result<(String, String)> {
    run_command_traced_with_timeout(
        workspace,
        command,
        id,
        Duration::from_secs(CMD_TIMEOUT_SECS),
        on_chunk,
    )
}

thread_local! {
    /// Environment for the command this thread is starting.
    static EXTRA_ENV: std::cell::RefCell<Vec<(String, String)>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// `run_command_traced` with extra environment variables for this one command.
pub(crate) fn run_command_with_env(
    workspace: &Path,
    command: &str,
    id: &str,
    env: &[(String, String)],
    on_chunk: impl FnMut(&str),
) -> Result<(String, String)> {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            EXTRA_ENV.with(|slot| slot.borrow_mut().clear());
        }
    }
    EXTRA_ENV.with(|slot| *slot.borrow_mut() = env.to_vec());
    let _clear = Clear;
    run_command_traced(workspace, command, id, on_chunk)
}

fn run_command_with_timeout(
    workspace: &Path,
    command: &str,
    id: &str,
    timeout: Duration,
    on_chunk: impl FnMut(&str),
) -> Result<String> {
    run_command_traced_with_timeout(workspace, command, id, timeout, on_chunk).map(|(text, _)| text)
}

fn run_command_traced_with_timeout(
    workspace: &Path,
    command: &str,
    id: &str,
    timeout: Duration,
    mut on_chunk: impl FnMut(&str),
) -> Result<(String, String)> {
    let root = resolve_in_workspace(workspace, "")?;
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(Error::Other("command is empty".into()));
    }
    let detaches = command_detaches(trimmed);
    // macOS has no setsid, so a short Python double-fork starts a new session and prints its pid.
    // The job keeps this stdout until the shell exits, so its startup output still streams.
    let script = if detaches && !cfg!(windows) {
        let inner = trimmed.trim_end_matches(|ch: char| ch.is_whitespace() || ch == '&');
        format!(
            "python3 -c {launcher} {quoted}",
            launcher = shell_single_quote(DETACH_LAUNCHER),
            quoted = shell_single_quote(inner),
        )
    } else {
        trimmed.to_string()
    };
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.hide_console_window();
        c.args(["/D", "/C"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // cmd.exe does not use the normal Windows argument-quoting rules. The tool input
            // is already a shell script; preserve its quotes rather than backslash-escaping them.
            c.raw_arg(&script);
            c.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        #[cfg(not(windows))]
        c.arg(&script);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", &script]);
        c
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    apply_shell_env(&mut cmd);
    twanagent_service::tool_paths::apply_scratch_env(&mut cmd);
    EXTRA_ENV.with(|slot| {
        cmd.envs(slot.borrow().iter().map(|(k, v)| (k, v)));
    });
    let mut child = cmd
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| Error::Other(format!("could not start command: {e}")))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::Other("missing stdout pipe".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::Other("missing stderr pipe".into()))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        set_nonblocking(stdout.as_raw_fd());
        set_nonblocking(stderr.as_raw_fd());
    }
    let mut out_buf = Vec::new();
    let mut err_buf = Vec::new();
    let (mut hide_out, mut hide_err) = (Hide::new(), Hide::new());
    remember_running(id, child.id(), port_label(trimmed));
    let started = std::time::Instant::now();
    let limit = if detaches {
        Duration::from_secs(CMD_DETACH_SECS)
    } else {
        timeout
    };
    let mut launched: Option<std::time::Instant> = None;
    let mut outcome = loop {
        let out_added = read_available(&mut stdout, &mut out_buf);
        let err_added = read_available(&mut stderr, &mut err_buf);
        emit_fresh(&out_buf, out_added, &mut hide_out, &mut on_chunk);
        emit_fresh(&err_buf, err_added, &mut hide_err, &mut on_chunk);
        match child.try_wait() {
            Ok(Some(_)) if command_was_stopped(id) => {
                forget_command(id);
                let out_added = read_available(&mut stdout, &mut out_buf);
                kill_launched_job(detaches, &out_buf);
                let err_added = read_available(&mut stderr, &mut err_buf);
                emit_fresh(&out_buf, out_added, &mut hide_out, &mut on_chunk);
                emit_fresh(&err_buf, err_added, &mut hide_err, &mut on_chunk);
                break CommandWait::Stopped;
            }
            Ok(Some(status)) => {
                let (out_added, out_closed) = read_pipe(&mut stdout, &mut out_buf);
                let (err_added, err_closed) = read_pipe(&mut stderr, &mut err_buf);
                emit_fresh(&out_buf, out_added, &mut hide_out, &mut on_chunk);
                emit_fresh(&err_buf, err_added, &mut hide_err, &mut on_chunk);
                // `cmd &` makes the launcher exit immediately and leave the job running.
                if detaches && status.success() {
                    // The job may not have started yet. Keep its startup output until it
                    // lets go of both pipes or the window ends.
                    if !(out_closed && err_closed) && detached_pid(&out_buf).is_some() {
                        let since = *launched.get_or_insert_with(std::time::Instant::now);
                        if since.elapsed() < CMD_STARTUP_WINDOW {
                            thread::sleep(Duration::from_millis(20));
                            continue;
                        }
                    }
                    break CommandWait::Detached;
                }
                forget_command(id);
                break CommandWait::Exited(status);
            }
            Ok(None) if started.elapsed() > limit => {
                if detaches {
                    // The job is still running. Return once it has reported its pid, and keep
                    // reading here until it does so the startup output is not lost.
                    if detached_pid(&out_buf).is_some() {
                        break CommandWait::Detached;
                    }
                    if started.elapsed() > timeout {
                        break CommandWait::Detached;
                    }
                    thread::sleep(Duration::from_millis(40));
                    continue;
                }
                kill_command_tree(&mut child)?;
                forget_command(id);
                let out_added = read_available(&mut stdout, &mut out_buf);
                let err_added = read_available(&mut stderr, &mut err_buf);
                emit_fresh(&out_buf, out_added, &mut hide_out, &mut on_chunk);
                emit_fresh(&err_buf, err_added, &mut hide_err, &mut on_chunk);
                break CommandWait::TimedOut;
            }
            Ok(None) if command_was_stopped(id) => {
                let _ = kill_command_tree(&mut child);
                forget_command(id);
                let out_added = read_available(&mut stdout, &mut out_buf);
                kill_launched_job(detaches, &out_buf);
                let err_added = read_available(&mut stderr, &mut err_buf);
                emit_fresh(&out_buf, out_added, &mut hide_out, &mut on_chunk);
                emit_fresh(&err_buf, err_added, &mut hide_err, &mut on_chunk);
                break CommandWait::Stopped;
            }
            Ok(None) => thread::sleep(Duration::from_millis(40)),
            Err(e) => {
                forget_command(id);
                return Err(Error::Other(e.to_string()));
            }
        }
    };
    hide_out.finish(&mut on_chunk);
    hide_err.finish(&mut on_chunk);
    if matches!(outcome, CommandWait::Detached) {
        if command_was_stopped(id) {
            kill_launched_job(true, &out_buf);
            outcome = CommandWait::Stopped;
        }
        if let Some(pid) = detached_pid(&out_buf).filter(|_| matches!(outcome, CommandWait::Detached)) {
            remember_command(id, pid);
        } else {
            forget_command(id);
        }
    }
    let ended = match &outcome {
        CommandWait::Exited(status) => format!("exit:{}", status.code().unwrap_or(-1)),
        CommandWait::TimedOut => "timeout".into(),
        CommandWait::Stopped => "stopped".into(),
        CommandWait::Detached if detached_pid(&out_buf).is_some() => "background".into(),
        CommandWait::Detached => "exit:0".into(),
    };
    // Before the cap, which could otherwise leave half a value behind.
    let redactor = crate::credentials::seen_redactor();
    redactor.apply_bytes(&mut out_buf);
    redactor.apply_bytes(&mut err_buf);
    Ok((format_command_output(&out_buf, &err_buf, outcome), ended))
}

/// Stop can land before a detached job is registered. Its marker still names it.
fn kill_launched_job(detaches: bool, stdout: &[u8]) {
    if !detaches {
        return;
    }
    if let Some(pid) = detached_pid(stdout) {
        kill_process_group(pid);
    }
}

enum CommandWait {
    Exited(std::process::ExitStatus),
    TimedOut,
    Detached,
    Stopped,
}

fn command_was_stopped(id: &str) -> bool {
    if id.is_empty() {
        return false;
    }
    live_commands()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .get(id)
        .is_some_and(|live| live.stopped)
}

fn detached_pid(stdout: &[u8]) -> Option<u32> {
    let text = String::from_utf8_lossy(stdout);
    let marker = text.rfind(DETACH_PID_MARKER)?;
    let digits = text[marker + DETACH_PID_MARKER.len()..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect::<String>();
    let pid = digits.parse::<u32>().ok()?;
    if pid == 0 {
        None
    } else {
        Some(pid)
    }
}

fn format_command_output(stdout: &[u8], stderr: &[u8], outcome: CommandWait) -> String {
    let mut text = String::new();
    let stdout = strip_detach_marker(&String::from_utf8_lossy(stdout));
    let stderr = String::from_utf8_lossy(stderr);
    if !stdout.is_empty() {
        text.push_str(&stdout);
    }
    if !stderr.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    let note = match outcome {
        CommandWait::Exited(status) if !status.success() => {
            format!("exit {}", status.code().unwrap_or(-1))
        }
        CommandWait::TimedOut => format!("command timed out after {CMD_TIMEOUT_SECS}s"),
        CommandWait::Stopped => "Skipped: stopped.".into(),
        CommandWait::Detached => "still running in the background".into(),
        CommandWait::Exited(_) => String::new(),
    };
    // The ending survives the cap: it says whether the command failed or is still up.
    let joined = text.len() + note.len() + usize::from(!text.is_empty() && !note.is_empty());
    if joined > CMD_OUTPUT_LIMIT {
        text.truncate(floor_char_boundary(text.as_bytes(), CMD_OUTPUT_LIMIT));
        text.push_str("\n…truncated");
    }
    if !note.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&note);
    }
    if text.is_empty() {
        text = "(no output)".into();
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_ws() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_credential_reaches_one_command_and_stays_out_of_its_output() {
        let dir = temp_ws();
        crate::credentials::hold_once("cmd-env", "CMD_ENV_PROBE", "probe-secret-4411").unwrap();
        let value = crate::credentials::take_once("cmd-env", "CMD_ENV_PROBE").unwrap();
        let env = [("CMD_ENV_PROBE".to_string(), value)];
        let mut live = String::new();
        let script = "echo len=${#CMD_ENV_PROBE}; printf 'probe-'; sleep 0.2; echo 'secret-4411'; echo \"$CMD_ENV_PROBE\" >&2";
        let (out, _) = run_command_with_env(dir.path(), script, "cmd-env-1", &env, |chunk| live.push_str(chunk)).unwrap();
        for text in [&out, &live] {
            assert!(text.contains("len=17"), "{text}");
            assert!(text.contains("[CMD_ENV_PROBE hidden]") && !text.contains("4411"), "{text}");
        }
        let (after, _) = run_command_traced(dir.path(), "echo len=${#CMD_ENV_PROBE}", "cmd-env-2", |_| {}).unwrap();
        assert!(after.contains("len=0"), "{after}");
    }

    #[cfg(windows)]
    fn windows_powershell_command(script: &str) -> String {
        use base64::Engine;
        let binary =
            std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("Windows SystemRoot"))
                .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        assert!(binary.is_file(), "system PowerShell must be installed");
        // EncodedCommand takes UTF-16LE. The outer quotes are cmd.exe's /C envelope;
        // the inner quotes protect the absolute executable path independently of PATH.
        let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        format!(
            "\"\"{}\" -NoProfile -NonInteractive -EncodedCommand {encoded}\"",
            binary.display()
        )
    }

    #[test]
    fn run_command_stays_in_workspace() {
        let dir = temp_ws();
        fs::write(dir.path().join("note.txt"), "hi").unwrap();
        let cmd = if cfg!(windows) {
            "type note.txt"
        } else {
            "cat note.txt"
        };
        let out = run_command(dir.path(), cmd).unwrap();
        assert!(out.contains("hi"));
    }

    #[test]
    fn stop_ends_a_foreground_command_on_the_first_call() {
        let dir = temp_ws();
        let id = format!("stop-{}", std::process::id());
        let dir_path = dir.path().to_path_buf();
        let command = if cfg!(windows) {
            "ping -n 30 127.0.0.1".to_string()
        } else {
            "sleep 30".to_string()
        };
        let id_for_run = id.clone();
        let worker =
            thread::spawn(move || run_command_streaming(&dir_path, &command, &id_for_run, |_| {}));
        let started = std::time::Instant::now();
        while started.elapsed() < Duration::from_secs(2) && !command_was_stopped(&id) {
            if live_commands().lock().unwrap().contains_key(&id) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            live_commands().lock().unwrap().contains_key(&id),
            "the command never registered"
        );
        stop_command(&id).unwrap();
        let out = worker.join().unwrap().unwrap();
        assert!(out.contains("Skipped: stopped."), "{out}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stop waited for the command"
        );
    }

    #[test]
    fn run_command_streaming_reports_each_chunk_once() {
        let dir = temp_ws();
        let cmd = if cfg!(windows) {
            "echo hello-stream"
        } else {
            "printf 'hello-stream\\n'"
        };
        let mut seen = String::new();
        let out = run_command_streaming(dir.path(), cmd, "", |chunk| seen.push_str(chunk)).unwrap();
        assert!(seen.contains("hello-stream"), "live chunks were {seen:?}");
        assert!(out.contains("hello-stream"));
        assert_eq!(seen.matches("hello-stream").count(), 1);
    }

    #[test]
    fn detach_marker_is_hidden_from_the_model() {
        let raw = format!("ready\n{DETACH_PID_MARKER}4321\n");
        assert_eq!(detached_pid(raw.as_bytes()), Some(4321));
        assert_eq!(strip_detach_marker(&raw), "ready\n");
        assert_eq!(strip_detach_marker("plain"), "plain");
    }

    #[test]
    #[cfg(unix)]
    fn command_detaches_only_for_a_background_job() {
        assert!(command_detaches("swift run HelloWorld &"));
        assert!(command_detaches("npm start > log.txt 2>&1 &"));
        assert!(command_detaches("cmd1 && cmd2 &"));
        assert!(!command_detaches("swift run HelloWorld"));
        assert!(!command_detaches("echo 'leave this & alone'"));
        assert!(!command_detaches("echo \"quoted & ampersand\""));
        assert!(!command_detaches("git status && git rev-parse"));
        assert!(!command_detaches("npm test 2>&1"));
        assert!(!command_detaches("cmd &> log.txt"));
        assert!(!command_detaches("cmd |& cat"));
        assert!(!command_detaches("echo a \\& b"));
        assert!(!command_detaches("cargo test # build & test"));
        assert!(!command_detaches("python3 - <<'EOF'\nprint(1 & 2)\nprint(\"it's\")\nEOF"));
        assert!(command_detaches("python3 - <<'EOF' &\nprint(1)\nEOF"));
        assert!(command_detaches("cat <<EOF\na\nEOF\nnpm start &"));
        assert!(command_detaches("cat <<< hi\nnpm start &"));
        assert!(command_detaches("serve http://localhost/#top &"));
    }

    #[test]
    fn a_capped_result_keeps_its_ending() {
        let big = "é".repeat(CMD_OUTPUT_LIMIT / 2 + 1);
        let out = format_command_output(&big.as_bytes()[2..], b"x", CommandWait::Detached);
        assert!(out.ends_with("\nstill running in the background"));
        let out = format_command_output(format!("a{big}").as_bytes(), b"", CommandWait::TimedOut);
        assert!(out.contains("…truncated\ncommand timed out"));
    }

    #[test]
    fn live_commands_follow_a_command_until_it_is_gone() {
        let dir = temp_ws();
        let alive = |id: &str| live_command_states().iter().any(|row| row.id == id);
        let held = announce_command("announce-only");
        assert!(alive("announce-only"));
        drop(held);
        assert!(!alive("announce-only"));
        let (_, ended) = run_command_traced(dir.path(), "exit 3", "", |_| {}).unwrap();
        assert_eq!(ended, "exit:3");
        if cfg!(unix) {
            let (_, ended) =
                run_command_traced(dir.path(), "sleep 30 &", "bg-alive", |_| {}).unwrap();
            assert_eq!(ended, "background");
            assert!(alive("bg-alive"));
            let (_, ended) =
                run_command_traced(dir.path(), "sleep 0.5 &", "bg-brief", |_| {}).unwrap();
            assert_eq!(ended, "background");
            let gone = std::time::Instant::now();
            while alive("bg-brief") {
                assert!(gone.elapsed() < Duration::from_secs(5), "job still listed");
                thread::sleep(Duration::from_millis(50));
            }
            stop_command("bg-alive").unwrap();
            assert!(!alive("bg-alive"));
        }
    }

    #[test]
    #[cfg(unix)]
    fn run_command_leaves_a_background_job_running() {
        let dir = temp_ws();
        let started = std::time::Instant::now();
        let out = run_command_streaming(dir.path(), "sleep 30 &", "bg-sleep", |_| {}).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "background command blocked the tool"
        );
        assert!(out.contains("still running in the background"), "{out}");
        thread::sleep(Duration::from_millis(200));
        // A full `ps` listing is longer than the command output cap on a busy Mac, so the
        // sleep line would be cut off and look like the job had died.
        let listed = run_command(
            dir.path(),
            "ps -ax -o command= | grep -E '(^| )sleep 30$' || true",
        )
        .unwrap();
        let alive = listed.lines().any(|line| {
            let command = line.trim();
            command == "sleep 30" || command.ends_with(" sleep 30")
        });
        assert!(alive, "background process was killed: {listed}");
        stop_command("bg-sleep").unwrap();
        let gone = std::time::Instant::now();
        while gone.elapsed() < Duration::from_secs(2) {
            let listed = run_command(
                dir.path(),
                "ps -ax -o command= | grep -E '(^| )sleep 30$' || true",
            )
            .unwrap();
            let still = listed.lines().any(|line| {
                let command = line.trim();
                command == "sleep 30" || command.ends_with(" sleep 30")
            });
            if !still {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        panic!("stop did not kill the background process");
    }

    #[test]
    #[cfg(unix)]
    fn run_command_keeps_background_startup_output() {
        let dir = temp_ws();
        let out = run_command(dir.path(), "echo hello-bg &").unwrap();
        assert!(out.contains("hello-bg"), "{out}");
        assert!(out.contains("still running in the background"), "{out}");
        assert!(!out.contains('\u{1e}'), "{out}");
    }

    #[test]
    #[cfg(unix)]
    fn background_output_after_the_launcher_exits_is_kept() {
        let dir = temp_ws();
        let mut seen = String::new();
        let (out, ended) = run_command_traced(
            dir.path(),
            "(sleep 0.3; echo late-out; echo late-err >&2) &",
            "",
            |chunk| seen.push_str(chunk),
        )
        .unwrap();
        assert_eq!(ended, "background");
        for text in [&out, &seen] {
            assert!(text.contains("late-out") && text.contains("late-err"), "{text}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn stop_reaches_a_background_job_while_it_starts() {
        let dir = temp_ws();
        let mut seen = String::new();
        let (out, ended) = run_command_traced(
            dir.path(),
            "(echo $$ > job.pid; sleep 0.2; echo up; exec sleep 30) &",
            "bg-starting",
            |chunk| {
                seen.push_str(chunk);
                if seen.contains("up") {
                    stop_command("bg-starting").unwrap();
                }
            },
        )
        .unwrap();
        assert_eq!(ended, "stopped", "{out}");
        let pid: i32 = fs::read_to_string(dir.path().join("job.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let gone = std::time::Instant::now();
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(gone.elapsed() < Duration::from_secs(5), "job still alive");
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_command_chains_are_foreground() {
        for command in [
            "echo first & echo second",
            "echo first && echo second",
            "echo quoted ^& ampersand",
            "echo tail &",
        ] {
            assert!(!command_detaches(command), "{command}");
        }
        let dir = temp_ws();
        let out = run_command(dir.path(), "echo first & echo second").unwrap();
        assert!(out.contains("first") && out.contains("second"), "{out}");
        assert!(!out.contains("still running"), "{out}");
    }

    #[cfg(windows)]
    #[test]
    fn windows_stderr_streams_without_stdout_and_silent_commands_time_out() {
        let dir = temp_ws();
        let mut seen = String::new();
        let out = run_command_streaming(dir.path(), "echo error-only 1>&2", "", |chunk| {
            seen.push_str(chunk)
        })
        .unwrap();
        assert!(
            out.contains("error-only") && seen.contains("error-only"),
            "{out}"
        );
        let started = std::time::Instant::now();
        let out = run_command_with_timeout(
            dir.path(),
            "for /L %i in (1,0,2) do @rem wait",
            "",
            Duration::from_millis(150),
            |_| {},
        )
        .unwrap();
        assert!(out.contains("timed out"), "{out}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(windows)]
    #[test]
    fn windows_timeout_terminates_the_shell_child() {
        let dir = temp_ws();
        let mut seen = String::new();
        let out = run_command_with_timeout(
            dir.path(),
            &windows_powershell_command("Write-Output $PID; Start-Sleep -Seconds 30"),
            "",
            Duration::from_secs(2),
            |chunk| seen.push_str(chunk),
        )
        .unwrap();
        assert!(out.contains("timed out"), "{out}");
        let pid = seen
            .lines()
            .find_map(|line| line.trim().parse::<u32>().ok())
            .expect("child must report its PID before timing out");
        let pid = sysinfo::Pid::from_u32(pid);
        let mut system = sysinfo::System::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
            if system.process(pid).is_none() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                panic!("timeout left the shell child alive");
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    #[test]
    fn run_command_reads_large_stdout() {
        let dir = temp_ws();
        #[cfg(windows)]
        let cmd = windows_powershell_command("$s='x'*200000; Write-Output $s");
        #[cfg(not(windows))]
        let cmd = "dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\0' 'x'";
        let out = run_command(dir.path(), &cmd).unwrap();
        assert!(
            out.len() >= CMD_OUTPUT_LIMIT,
            "expected large output, got {}: {:?}",
            out.len(),
            &out[..out.len().min(200)]
        );
        assert!(out.contains("truncated"));
    }
}
