use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::error::{Error, Result};

pub(crate) const READ_LIMIT: usize = 400_000;
pub(crate) const WRITE_LIMIT: usize = 2_000_000;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(600);

/// A note whose lifetime was erased so it can sit in a thread local for one command.
#[derive(Clone, Copy)]
struct LiveNote(*mut (dyn FnMut(&str) + 'static));

thread_local! {
    static COMMAND_CANCEL: std::cell::Cell<Option<Arc<AtomicBool>>> = const { std::cell::Cell::new(None) };
    static COMMAND_NOTE: std::cell::Cell<Option<LiveNote>> = const { std::cell::Cell::new(None) };
}

/// The turn sets this so Stop can kill the command `run_command` is waiting on.
pub fn set_command_cancel(flag: Option<Arc<AtomicBool>>) {
    COMMAND_CANCEL.with(|slot| slot.set(flag));
}

/// Call `note` while `body` runs a command. A line is output. An empty line means
/// the command is still going and has not printed anything new.
pub fn with_command_note<T>(note: &mut dyn FnMut(&str), body: impl FnOnce() -> T) -> T {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            COMMAND_NOTE.with(|slot| slot.set(None));
        }
    }
    let local: *mut (dyn FnMut(&str) + '_) = note;
    // The note lives on this stack until `body` returns. The pointer is cleared before then.
    let erased: *mut (dyn FnMut(&str) + 'static) = unsafe { std::mem::transmute(local) };
    COMMAND_NOTE.with(|slot| slot.set(Some(LiveNote(erased))));
    let _clear = Clear;
    body()
}

fn note_command(line: &str) {
    let Some(ptr) = COMMAND_NOTE.with(|slot| slot.take()) else {
        return;
    };
    // The pointer is only used on this thread, and only until `with_command_note` returns.
    unsafe { (*ptr.0)(line) }
    COMMAND_NOTE.with(|slot| {
        if slot.get().is_none() {
            slot.set(Some(ptr));
        }
    });
}

pub fn read_file(workspace: &Path, rel: &str) -> Result<String> {
    let path = resolve(workspace, rel)?;
    if !path.is_file() {
        return Err(Error::Other("not a file".into()));
    }
    let meta = fs::metadata(&path)?;
    if meta.len() > READ_LIMIT as u64 {
        return Err(Error::Other(format!(
            "file is larger than {READ_LIMIT} bytes"
        )));
    }
    let mut file = fs::File::open(&path)?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    if buf.contains(&0) {
        return Err(Error::Other("binary file".into()));
    }
    String::from_utf8(buf).map_err(|_| Error::Other("file is not valid UTF-8".into()))
}

/// Parse a 1-based line number from a tool argument. Strings and whole numbers are accepted.
pub fn parse_line_int(value: &Value) -> Option<u32> {
    match value {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                u32::try_from(u).ok()
            } else if let Some(i) = n.as_i64() {
                u32::try_from(i).ok()
            } else {
                None
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse().ok()
            }
        }
        _ => None,
    }
}

/// When `offset` or `limit` is set, return that 1-based slice with line numbers.
/// A whole-file read (both omitted) is returned unchanged.
pub fn numbered_lines(text: &str, offset: Option<u32>, limit: Option<u32>) -> Result<String> {
    if offset.is_none() && limit.is_none() {
        return Ok(text.to_string());
    }
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let start = match offset {
        Some(0) | None => 1usize,
        Some(n) => n as usize,
    };
    if total == 0 || start > total {
        return Err(Error::Other(format!(
            "offset is past the end of the file ({total} lines)"
        )));
    }
    let take = match limit {
        Some(0) => return Err(Error::Other("limit must be greater than 0".into())),
        Some(n) => n as usize,
        None => usize::MAX,
    };
    let end = (start - 1).saturating_add(take).min(total);
    let shown = &lines[start - 1..end];
    let last_n = start + shown.len() - 1;
    let width = last_n.to_string().len().max(6);
    let mut out = String::new();
    for (i, line) in shown.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let n = start + i;
        out.push_str(&format!("{n:>width$}|{line}"));
    }
    Ok(out)
}

pub(crate) fn is_history_placeholder(value: &str) -> bool {
    let text = value.trim();
    let Some(rest) = text.strip_prefix('[') else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(" characters]") else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit())
}

pub fn write_file(workspace: &Path, rel: &str, contents: &str) -> Result<()> {
    if is_history_placeholder(contents) {
        return Err(Error::Other(
            "contents is a history placeholder, not file text. Call write_file with the real file contents.".into(),
        ));
    }
    if contents.len() > WRITE_LIMIT {
        return Err(Error::Other(format!(
            "write is larger than {WRITE_LIMIT} bytes"
        )));
    }
    let path = resolve(workspace, rel)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, contents)?;
    Ok(())
}

pub fn list_dir(workspace: &Path, rel: &str) -> Result<Vec<(String, bool)>> {
    let dir = resolve(workspace, rel)?;
    if !dir.is_dir() {
        return Err(Error::Other("not a folder".into()));
    }
    let mut rows = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        rows.push((name, dir));
    }
    rows.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()))
    });
    Ok(rows)
}

pub fn run_command(workspace: &Path, command: &str) -> Result<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(Error::Other("command is empty".into()));
    }
    crate::shell_guard::refuse_shell_file_edit_in(workspace, trimmed)?;
    let cancel = COMMAND_CANCEL.with(|slot| slot.take());
    let outcome = run_command_timed(workspace, trimmed, cancel.as_ref(), COMMAND_TIMEOUT);
    COMMAND_CANCEL.with(|slot| slot.set(cancel));
    outcome
}

/// `cmd.exe`, the same shell the desktop app uses on Windows.
#[cfg(windows)]
fn run_command_timed(
    workspace: &Path,
    command: &str,
    cancel: Option<&Arc<AtomicBool>>,
    timeout: Duration,
) -> Result<String> {
    use std::process::Stdio;

    let (mut cmd, script) = cmd_shell(workspace, command)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::tool_paths::apply_scratch_env(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|err| Error::Other(format!("could not start command: {err}")))?;
    let job = crate::win::Job::hold(&child);
    let mut stdout = child.stdout.take().map(ThreadedPipe::new);
    let mut stderr = child.stderr.take().map(ThreadedPipe::new);
    let mut out = Vec::new();
    let mut err = Vec::new();
    let started = std::time::Instant::now();
    let mut noted_at = std::time::Instant::now();
    let mut noted_len = 0usize;
    let status = loop {
        drain_pipe(stdout.as_mut(), &mut out);
        drain_pipe(stderr.as_mut(), &mut err);
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            job.kill(&mut child);
            return Ok("Skipped: stopped.".into());
        }
        note_command_output(&out, &err, &mut noted_at, &mut noted_len);
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() > timeout => {
                job.kill(&mut child);
                return Ok(format!("command timed out after {}s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(error) => {
                job.kill(&mut child);
                return Err(Error::Other(error.to_string()));
            }
        }
    };
    // The readers may lag a moment behind the exit. A background child can hold a pipe open.
    let settle = std::time::Instant::now() + Duration::from_millis(500);
    for (pipe, buf) in [(stdout.as_mut(), &mut out), (stderr.as_mut(), &mut err)] {
        if let Some(pipe) = pipe {
            pipe.finish(settle);
            drain_pipe(Some(pipe), buf);
        }
    }
    note_command_output(&out, &err, &mut noted_at, &mut noted_len);
    let text = format_output(&out, &err, &status)?.replace("\r\n", "\n");
    Ok(if script.cut_short() { format!("{text}\nError: {CUT_SHORT}") } else { text })
}

/// A temporary batch file, removed when dropped.
#[cfg(windows)]
pub(crate) struct CmdScript {
    path: Option<PathBuf>,
    /// Written by the last line, when the script is expected to get there.
    marker: Option<PathBuf>,
}

#[cfg(windows)]
pub(crate) const CUT_SHORT: &str = "the multiline command stopped before its last line, so later lines did not run";

#[cfg(windows)]
impl CmdScript {
    pub(crate) fn cut_short(&self) -> bool {
        self.marker.as_ref().is_some_and(|marker| !marker.exists())
    }
}

#[cfg(windows)]
impl Drop for CmdScript {
    fn drop(&mut self) {
        for path in [&self.path, &self.marker].into_iter().flatten() {
            let _ = fs::remove_file(path);
        }
    }
}

/// `cmd.exe` set up to run `command` in `workspace`. Keep the script until it ends.
#[cfg(windows)]
pub(crate) fn cmd_shell(workspace: &Path, command: &str) -> Result<(std::process::Command, CmdScript)> {
    use std::os::windows::process::CommandExt;
    let cwd = PathBuf::from(crate::paths::native_source(&workspace.to_string_lossy()));
    let mut script = CmdScript { path: None, marker: None };
    let path = std::env::temp_dir().join(format!("twanagent-{}.cmd", uuid::Uuid::new_v4().simple()));
    let marker = path.with_extension("done");
    let dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let find = |name: &str| crate::cmd_batch::resolve(name, &cwd, &dirs, &exts);
    let line = match crate::cmd_batch::script(command, &marker.to_string_lossy(), &find)? {
        Some(made) => {
            fs::write(&path, made.body)?;
            let line = format!("\"{}\"", path.display());
            script.path = Some(path);
            script.marker = made.reaches_end.then_some(marker);
            line
        }
        None => command.trim().to_string(),
    };
    let mut cmd = std::process::Command::new(crate::win::system32("cmd.exe"));
    // cmd.exe has its own quoting. `/S` strips only the outer pair added here.
    cmd.args(["/D", "/S", "/C"])
        .raw_arg(format!("\"{line}\""))
        .current_dir(cwd)
        .creation_flags(crate::win::CREATE_NO_WINDOW);
    crate::github::apply(&mut cmd);
    Ok((cmd, script))
}

/// Reads a blocking pipe on its own thread. `read` answers `WouldBlock` when nothing is waiting.
#[cfg(any(windows, test))]
struct ThreadedPipe {
    chunks: std::sync::mpsc::Receiver<Vec<u8>>,
    held: std::collections::VecDeque<u8>,
    done: bool,
}

#[cfg(any(windows, test))]
impl ThreadedPipe {
    fn new(mut source: impl Read + Send + 'static) -> Self {
        let (tx, chunks) = std::sync::mpsc::sync_channel(64);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            loop {
                match source.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx.send(chunk[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        });
        Self { chunks, held: Default::default(), done: false }
    }

    /// Collect what is left until the pipe closes or `until` passes.
    fn finish(&mut self, until: std::time::Instant) {
        while !self.done {
            let left = until.saturating_duration_since(std::time::Instant::now());
            match self.chunks.recv_timeout(left) {
                Ok(chunk) => {
                    if self.held.len() < 80_001 {
                        self.held.extend(chunk);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                Err(_) => self.done = true,
            }
        }
    }
}

#[cfg(any(windows, test))]
impl Read for ThreadedPipe {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.held.is_empty() && !self.done {
            match self.chunks.try_recv() {
                Ok(chunk) => self.held.extend(chunk),
                Err(std::sync::mpsc::TryRecvError::Empty) => {
                    return Err(std::io::ErrorKind::WouldBlock.into())
                }
                Err(_) => self.done = true,
            }
        }
        self.held.read(buf)
    }
}

/// What a macro step runs.
pub(crate) enum Program<'a> {
    Shell(&'a str),
    /// A program and its arguments, without a shell.
    Direct(&'a Path, &'a [String]),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ended {
    Exited(Option<i32>),
    TimedOut,
    Stopped,
    #[cfg(windows)]
    CutShort,
}

/// The structured result of one macro command. Long output keeps its end.
pub(crate) struct Captured {
    pub ended: Ended,
    pub stdout: String,
    pub stderr: String,
}

impl Captured {
    pub(crate) fn ok(&self) -> bool {
        self.ended == Ended::Exited(Some(0))
    }

    pub(crate) fn text(&self) -> String {
        match (self.stdout.trim_end(), self.stderr.trim_end()) {
            (out, "") => out.to_string(),
            ("", err) => err.to_string(),
            (out, err) => format!("{out}\n{err}"),
        }
    }
}

const CAPTURE_LIMIT: usize = 200_000;

fn drain_tail(pipe: Option<&mut impl Read>, buf: &mut Vec<u8>) -> bool {
    let Some(pipe) = pipe else { return false };
    let mut chunk = [0u8; 8192];
    let mut got = false;
    // Bounded, so an endless stream still reaches the stop check.
    for _ in 0..64 {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                got = true;
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > CAPTURE_LIMIT * 2 {
                    buf.drain(..buf.len() - CAPTURE_LIMIT);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    got
}

fn captured_text(buf: &[u8]) -> String {
    let from = buf.len().saturating_sub(CAPTURE_LIMIT);
    String::from_utf8_lossy(&buf[from..]).replace("\r\n", "\n")
}

/// The same shell, environment, and process handling as `run_command`, with extra
/// environment variables, a chosen limit, and a structured result.
pub(crate) fn capture(
    workspace: &Path,
    program: Program<'_>,
    env: &[(String, String)],
    cancel: &AtomicBool,
    timeout: Duration,
    live: &mut dyn FnMut(&str),
) -> Result<Captured> {
    use std::process::{Command, Stdio};
    #[cfg(windows)]
    let mut script: Option<CmdScript> = None;
    let mut cmd = match program {
        Program::Shell(command) => {
            crate::shell_guard::refuse_shell_file_edit_in(workspace, command.trim())?;
            #[cfg(windows)]
            {
                let (cmd, made) = cmd_shell(workspace, command.trim())?;
                script = Some(made);
                cmd
            }
            #[cfg(not(windows))]
            {
                let mut cmd = Command::new("sh");
                cmd.arg("-c").arg(command.trim());
                cmd
            }
        }
        Program::Direct(path, args) => {
            let mut cmd = Command::new(path);
            cmd.args(args);
            cmd
        }
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.current_dir(crate::paths::native_source(&workspace.to_string_lossy()))
            .creation_flags(crate::win::CREATE_NO_WINDOW);
        if script.is_none() {
            crate::github::apply(&mut cmd);
        }
    }
    #[cfg(not(windows))]
    {
        cmd.current_dir(workspace);
        crate::shell_env::apply_vars(&mut cmd);
        let path = crate::shell_env::merged_path()
            .or_else(|| std::env::var("PATH").ok())
            .unwrap_or_else(|| "/usr/bin:/bin".into());
        cmd.env("PATH", crate::shell_env::join_paths(&[&path, "/opt/homebrew/bin:/usr/local/bin"]));
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.envs(env.iter().map(|(k, v)| (k, v)))
        .env("GH_PROMPT_DISABLED", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|err| Error::Other(format!("could not start command: {err}")))?;
    #[cfg(windows)]
    let job = crate::win::Job::hold(&child);
    #[cfg(windows)]
    let (mut stdout, mut stderr) = (child.stdout.take().map(ThreadedPipe::new), child.stderr.take().map(ThreadedPipe::new));
    #[cfg(not(windows))]
    let (mut stdout, mut stderr) = (child.stdout.take(), child.stderr.take());
    #[cfg(unix)]
    {
        if let Some(pipe) = stdout.as_ref() {
            set_nonblocking(pipe);
        }
        if let Some(pipe) = stderr.as_ref() {
            set_nonblocking(pipe);
        }
    }
    let kill = |child: &mut std::process::Child| {
        #[cfg(windows)]
        job.kill(child);
        #[cfg(not(windows))]
        kill_child(child);
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let started = std::time::Instant::now();
    let mut shown = started;
    let mut fresh = false;
    let ended = loop {
        fresh |= drain_tail(stdout.as_mut(), &mut out);
        fresh |= drain_tail(stderr.as_mut(), &mut err);
        if fresh && shown.elapsed() >= Duration::from_millis(500) {
            let tail = |buf: &[u8]| captured_text(&buf[buf.len().saturating_sub(6000)..]);
            live(&Captured { ended: Ended::Stopped, stdout: tail(&out), stderr: tail(&err) }.text());
            shown = std::time::Instant::now();
            fresh = false;
        }
        if cancel.load(Ordering::Relaxed) {
            kill(&mut child);
            break Ended::Stopped;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ended::Exited(status.code()),
            Ok(None) if started.elapsed() > timeout => {
                kill(&mut child);
                break Ended::TimedOut;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(30)),
            Err(error) => {
                kill(&mut child);
                return Err(Error::Other(error.to_string()));
            }
        }
    };
    #[cfg(windows)]
    {
        let settle = std::time::Instant::now() + Duration::from_millis(500);
        for pipe in [stdout.as_mut(), stderr.as_mut()].into_iter().flatten() {
            pipe.finish(settle);
        }
    }
    while drain_tail(stdout.as_mut(), &mut out) {}
    while drain_tail(stderr.as_mut(), &mut err) {}
    #[cfg(windows)]
    let ended = if ended == Ended::Exited(Some(0)) && script.as_ref().is_some_and(CmdScript::cut_short) { Ended::CutShort } else { ended };
    Ok(Captured { ended, stdout: captured_text(&out), stderr: captured_text(&err) })
}

/// Run one command with a chosen limit. Used by `ctl selftest`.
pub(crate) fn run_command_within(workspace: &Path, command: &str, timeout: Duration) -> Result<String> {
    run_command_timed(workspace, command, None, timeout)
}

#[cfg(not(windows))]
fn run_command_timed(
    workspace: &Path,
    command: &str,
    cancel: Option<&Arc<AtomicBool>>,
    timeout: Duration,
) -> Result<String> {
    let mut cmd = std::process::Command::new("sh");
    cmd.arg("-c").arg(command).current_dir(workspace);
    crate::shell_env::apply_vars(&mut cmd);
    if let Some(path) = crate::shell_env::merged_path() {
        cmd.env("PATH", path);
    }
    crate::tool_paths::apply_scratch_env(&mut cmd);
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                extern "C" {
                    fn setsid() -> i32;
                }
                let _ = setsid();
                Ok(())
            });
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|err| Error::Other(format!("could not start command: {err}")))?;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    #[cfg(unix)]
    {
        if let Some(pipe) = stdout.as_ref() {
            set_nonblocking(pipe);
        }
        if let Some(pipe) = stderr.as_ref() {
            set_nonblocking(pipe);
        }
    }
    let mut out = Vec::new();
    let mut err = Vec::new();
    let started = std::time::Instant::now();
    let mut noted_at = std::time::Instant::now();
    let mut noted_len = 0usize;
    let status = loop {
        drain_pipe(stdout.as_mut(), &mut out);
        drain_pipe(stderr.as_mut(), &mut err);
        if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            kill_child(&mut child);
            return Ok("Skipped: stopped.".into());
        }
        note_command_output(&out, &err, &mut noted_at, &mut noted_len);
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() > timeout => {
                kill_child(&mut child);
                return Ok(format!("command timed out after {}s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(error) => return Err(Error::Other(error.to_string())),
        }
    };
    drain_pipe(stdout.as_mut(), &mut out);
    drain_pipe(stderr.as_mut(), &mut err);
    note_command_output(&out, &err, &mut noted_at, &mut noted_len);
    format_output(&out, &err, &status)
}

/// Tell the turn what the command is doing. The first new line is immediate.
/// After that, at most every 400ms. A quiet command still checks in every 2s
/// so a follower can see the turn is alive.
fn note_command_output(
    out: &[u8],
    err: &[u8],
    noted_at: &mut std::time::Instant,
    noted_len: &mut usize,
) {
    let total = out.len() + err.len();
    let changed = total != *noted_len;
    let quiet = noted_at.elapsed() >= Duration::from_secs(2);
    if !changed && !quiet {
        return;
    }
    if changed && *noted_len > 0 && noted_at.elapsed() < Duration::from_millis(400) && !quiet {
        return;
    }
    *noted_at = std::time::Instant::now();
    *noted_len = total;
    if changed {
        note_command(&command_note_line(out, err));
    } else {
        note_command("");
    }
}

fn command_note_line(out: &[u8], err: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(out).into_owned();
    if !err.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&String::from_utf8_lossy(err));
    }
    let line = text
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    let mut chars = line.chars();
    let short: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{short}…")
    } else {
        short
    }
}

fn drain_pipe(pipe: Option<&mut impl Read>, buf: &mut Vec<u8>) {
    let Some(pipe) = pipe else { return };
    let mut chunk = [0u8; 8192];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < 80_001 {
                    let room = 80_001usize.saturating_sub(buf.len());
                    buf.extend_from_slice(&chunk[..n.min(room)]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(_) => break,
        }
    }
}

#[cfg(unix)]
fn set_nonblocking(file: &impl std::os::fd::AsRawFd) {
    let fd = file.as_raw_fd();
    extern "C" {
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    const F_GETFL: i32 = 3;
    const F_SETFL: i32 = 4;
    // Linux is 0x800. The macOS value (0x4) leaves the pipe blocking, so a
    // command that prints nothing never returns to the Stop check.
    #[cfg(target_os = "linux")]
    const O_NONBLOCK: i32 = 0x800;
    #[cfg(not(target_os = "linux"))]
    const O_NONBLOCK: i32 = 0x0004;
    unsafe {
        let flags = fcntl(fd, F_GETFL);
        if flags >= 0 {
            let _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        }
    }
}

fn format_output(
    stdout: &[u8],
    stderr: &[u8],
    status: &std::process::ExitStatus,
) -> Result<String> {
    let mut text = String::new();
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    if !out.is_empty() {
        text.push_str(&out);
    }
    if !err.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&err);
    }
    if !status.success() {
        if !text.is_empty() {
            text.push('\n');
        }
        match status.code() {
            Some(code) => text.push_str(&format!("exit {code}")),
            None => text.push_str("exit signal"),
        }
    }
    if text.len() > 80_000 {
        let mut end = 80_000;
        while !text.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        text.truncate(end);
        text.push_str("\n…truncated");
    }
    if text.is_empty() {
        text = "(no output)".into();
    }
    Ok(text)
}

#[cfg(not(windows))]
fn kill_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        #[allow(unused_unsafe)]
        unsafe {
            libc_kill(-pid, 9);
            libc_kill(pid, 9);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

#[cfg(unix)]
fn libc_kill(pid: i32, sig: i32) -> i32 {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid, sig) }
}

pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf> {
    let root =
        fs::canonicalize(root).map_err(|_| Error::Other("workspace folder is missing".into()))?;
    let rel = normalize(rel)?;
    if rel.as_os_str().is_empty() {
        return Ok(root);
    }
    // Walk every existing ancestor. A symlink to a folder outside the workspace is rejected
    // before a new file is created inside it. Checking only the final path lets the write through.
    let mut cursor = root.clone();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let parts: Vec<_> = rel.components().collect();
    for (index, part) in parts.iter().enumerate() {
        let Component::Normal(name) = part else {
            return Err(Error::Other(
                "path must be relative to the workspace".into(),
            ));
        };
        let next = cursor.join(name);
        match fs::symlink_metadata(&next) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let canon = fs::canonicalize(&next)
                        .map_err(|_| Error::Other("path is outside the workspace".into()))?;
                    if !inside(&root, &canon) {
                        return Err(Error::Other("path is outside the workspace".into()));
                    }
                    cursor = canon;
                } else if index + 1 == parts.len() {
                    return Ok(next);
                } else if meta.is_dir() {
                    cursor = next;
                } else {
                    return Err(Error::Other("not a folder".into()));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                missing.push(name.to_os_string());
                missing.extend(parts[index + 1..].iter().filter_map(|part| match part {
                    Component::Normal(name) => Some(name.to_os_string()),
                    _ => None,
                }));
                break;
            }
            Err(err) => return Err(err.into()),
        }
    }
    if !inside(&root, &cursor) {
        return Err(Error::Other("path is outside the workspace".into()));
    }
    for part in missing {
        cursor.push(part);
    }
    Ok(cursor)
}

fn inside(root: &Path, path: &Path) -> bool {
    crate::paths::is_under(path, root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::edit_file;

    #[test]
    fn a_new_file_under_a_symlink_cannot_leave_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), root.path().join("link")).unwrap();
            let err = resolve(root.path(), "link/planted.txt").unwrap_err();
            assert!(err.to_string().contains("outside"), "{err}");
            let nested = write_file(root.path(), "link/a/planted.txt", "nope");
            assert!(
                nested.is_err(),
                "a nested write must not follow the symlink"
            );
            assert!(!outside.path().join("planted.txt").exists());
            assert!(!outside.path().join("a").exists());
            std::fs::write(outside.path().join("secret.txt"), "nope").unwrap();
            std::os::unix::fs::symlink(
                outside.path().join("secret.txt"),
                root.path().join("filelink"),
            )
            .unwrap();
            assert!(read_file(root.path(), "filelink").is_err());
        }
        let _ = (root, outside);
    }

    #[test]
    fn a_command_reports_output_while_it_runs() {
        let root = tempfile::tempdir().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let slot = seen.clone();
        let mut note = move |line: &str| {
            slot.lock().unwrap().push(line.to_string());
        };
        let text = with_command_note(&mut note, || {
            run_command_timed(
                root.path(),
                "echo hello-from-command",
                None,
                Duration::from_secs(5),
            )
            .unwrap()
        });
        assert!(text.contains("hello-from-command"), "{text}");
        let lines = seen.lock().unwrap().clone();
        assert!(
            lines.iter().any(|line| line.contains("hello-from-command")),
            "{lines:?}"
        );
    }

    #[test]
    fn stop_kills_a_command_that_has_not_printed_anything() {
        let root = tempfile::tempdir().unwrap();
        let flag = Arc::new(AtomicBool::new(false));
        let flag2 = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            flag2.store(true, Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        let text = run_command_timed(
            root.path(),
            if cfg!(windows) { "ping -n 30 127.0.0.1 >nul" } else { "sleep 30" },
            Some(&flag),
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stop took {:?}",
            started.elapsed()
        );
        assert!(text.contains("Skipped: stopped."), "{text}");
    }

    #[test]
    fn a_threaded_pipe_does_not_block_and_keeps_the_tail() {
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        struct Source(std::sync::mpsc::Receiver<Vec<u8>>);
        impl Read for Source {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Ok(chunk) = self.0.recv() else { return Ok(0) };
                buf[..chunk.len()].copy_from_slice(&chunk);
                Ok(chunk.len())
            }
        }
        let mut pipe = ThreadedPipe::new(Source(rx));
        let mut out = Vec::new();
        drain_pipe(Some(&mut pipe), &mut out);
        assert!(out.is_empty());
        tx.send(b"tail".to_vec()).unwrap();
        drop(tx);
        pipe.finish(std::time::Instant::now() + Duration::from_secs(5));
        drain_pipe(Some(&mut pipe), &mut out);
        assert_eq!(out, b"tail");
    }

    #[cfg(windows)]
    #[test]
    fn windows_commands_keep_quotes_and_time_out() {
        let root = tempfile::tempdir().unwrap();
        let text = run_command_timed(root.path(), "echo \"a b\"", None, Duration::from_secs(20)).unwrap();
        assert_eq!(text.trim(), "\"a b\"");
        let text = run_command_timed(root.path(), "exit 3", None, Duration::from_secs(20)).unwrap();
        assert!(text.contains("exit 3"), "{text}");
        let text = run_command_timed(root.path(), "set A=1\necho got%A%\ncmd /c exit 4", None, Duration::from_secs(20)).unwrap();
        assert!(text.contains("got1") && text.contains("exit 4"), "{text}");
        fs::create_dir(root.path().join("app")).unwrap();
        fs::write(root.path().join("app").join("shim.cmd"), "@echo shimmed\r\n").unwrap();
        let text = run_command_timed(root.path(), "cd app && shim\n.\\shim\necho after", None, Duration::from_secs(20)).unwrap();
        assert!(text.contains("after") && !text.contains(CUT_SHORT), "{text}");
        let started = std::time::Instant::now();
        let text = run_command_timed(
            root.path(),
            "cmd /d /c ping -n 60 127.0.0.1 >nul",
            None,
            Duration::from_secs(1),
        )
        .unwrap();
        assert!(text.contains("timed out"), "{text}");
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[cfg(unix)]
    #[test]
    fn stop_kills_the_pipeline_not_just_the_shell() {
        let root = tempfile::tempdir().unwrap();
        let flag = Arc::new(AtomicBool::new(false));
        let flag2 = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            flag2.store(true, Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        let text = run_command_timed(
            root.path(),
            "sleep 30 & echo $! > child.pid; wait",
            Some(&flag),
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stop took {:?}",
            started.elapsed()
        );
        assert!(text.contains("Skipped: stopped."), "{text}");
        let pid = std::fs::read_to_string(root.path().join("child.pid")).unwrap();
        let pid = pid.trim();
        std::thread::sleep(Duration::from_millis(100));
        let alive = std::process::Command::new("kill")
            .args(["-0", pid])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        assert!(!alive, "child {pid} was still running");
    }

    #[test]
    fn a_file_inside_the_workspace_still_resolves() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("src")).unwrap();
        write_file(root.path(), "src/note.txt", "hi").unwrap();
        assert_eq!(read_file(root.path(), "src/note.txt").unwrap(), "hi");
        assert_eq!(read_file(root.path(), "src/./note.txt").unwrap(), "hi");
        assert!(resolve(root.path(), "../secret").is_err());
    }

    #[test]
    fn numbered_lines_keeps_a_whole_file_unchanged() {
        assert_eq!(numbered_lines("one\ntwo", None, None).unwrap(), "one\ntwo");
        assert_eq!(parse_line_int(&serde_json::json!("10")), Some(10));
        assert_eq!(parse_line_int(&serde_json::json!(51)), Some(51));
    }

    #[test]
    fn numbered_lines_slices_and_numbers_a_range() {
        let text = (1..=60)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let shown = numbered_lines(&text, Some(10), Some(51)).unwrap();
        let rows: Vec<&str> = shown.lines().collect();
        assert_eq!(rows.len(), 51);
        assert_eq!(rows[0], "    10|line 10");
        assert_eq!(rows[50], "    60|line 60");
        let from_offset = numbered_lines(&text, Some(58), None).unwrap();
        assert_eq!(
            from_offset.lines().collect::<Vec<_>>(),
            ["    58|line 58", "    59|line 59", "    60|line 60"]
        );
        let err = numbered_lines(&text, Some(61), Some(10)).unwrap_err();
        assert!(err
            .to_string()
            .contains("offset is past the end of the file (60 lines)"));
    }

    #[test]
    fn a_history_placeholder_is_not_file_text() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("ticket.rs"), "fn checked_in() {}\n").unwrap();

        let edit = edit_file(
            root.path(),
            "ticket.rs",
            "[16 characters]",
            "fn checked_in() { let _ = 1; }\n",
        )
        .unwrap_err()
        .to_string();
        assert!(edit.contains("history placeholder"), "{edit}");
        assert!(edit.contains("edit_file"), "{edit}");
        assert_eq!(
            std::fs::read_to_string(root.path().join("ticket.rs")).unwrap(),
            "fn checked_in() {}\n"
        );

        let replacement = edit_file(
            root.path(),
            "ticket.rs",
            "fn checked_in() {}\n",
            "[16 characters]",
        )
        .unwrap_err()
        .to_string();
        assert!(replacement.contains("history placeholder"), "{replacement}");
        assert_eq!(
            std::fs::read_to_string(root.path().join("ticket.rs")).unwrap(),
            "fn checked_in() {}\n"
        );

        let write = write_file(root.path(), "migration.sql", "[163 characters]")
            .unwrap_err()
            .to_string();
        assert!(write.contains("history placeholder"), "{write}");
        assert!(write.contains("write_file"), "{write}");
        assert!(!root.path().join("migration.sql").exists());

        edit_file(
            root.path(),
            "ticket.rs",
            "fn checked_in() {}\n",
            "fn checked_in() { true }\n",
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.path().join("ticket.rs")).unwrap(),
            "fn checked_in() { true }\n"
        );
    }

}

fn normalize(rel: &str) -> Result<PathBuf> {
    if rel.contains('\0') {
        return Err(Error::Other("invalid path".into()));
    }
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::new());
    }
    if trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || Path::new(trimmed).is_absolute()
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':')
    {
        return Err(Error::Other(
            "path must be relative to the workspace".into(),
        ));
    }
    let mut out = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => out.push(part),
            Component::ParentDir => {
                if !out.pop() {
                    return Err(Error::Other("path is outside the workspace".into()));
                }
            }
            _ => {
                return Err(Error::Other(
                    "path must be relative to the workspace".into(),
                ))
            }
        }
    }
    Ok(out)
}
