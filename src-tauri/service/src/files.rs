use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::error::{Error, Result};

pub(crate) const READ_LIMIT: usize = 400_000;
const WRITE_LIMIT: usize = 2_000_000;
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

fn is_history_placeholder(value: &str) -> bool {
    let text = value.trim();
    let Some(rest) = text.strip_prefix('[') else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(" characters]") else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit())
}

/// Shell commands that rewrite file contents. Every model shares this gate, so a
/// Python `write_text`, an in-place `sed`, or a redirect cannot stand in for edit_file.
pub fn refuse_shell_file_edit(command: &str) -> Result<()> {
    if command_rewrites_files(command) {
        return Err(Error::Other(
            "run_command cannot edit files. Use edit_file for changes or write_file to create a file.".into(),
        ));
    }
    Ok(())
}

fn command_rewrites_files(command: &str) -> bool {
    writes_file_api(command) || inplace_editor(command) || {
        let cleaned = strip_quoted_and_heredocs(command);
        has_file_redirect(&cleaned) || tee_writes_a_file(&cleaned)
    }
}

fn writes_file_api(command: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "write_text(",
        "write_bytes(",
        ".write(",
        "writeFile(",
        "writeFileSync(",
        "writeTextFile(",
        "File.write(",
    ];
    NEEDLES.iter().any(|needle| command.contains(needle)) || opens_for_writing(command)
}

fn opens_for_writing(command: &str) -> bool {
    if !command.contains("open(") {
        return false;
    }
    const MODES: &[&str] = &[
        "\"w\"", "\"w+\"", "\"wb\"", "\"a\"", "\"a+\"", "\"ab\"", "\"x\"", "'w'", "'w+'", "'wb'",
        "'a'", "'a+'", "'ab'", "'x'",
    ];
    MODES.iter().any(|mode| command.contains(mode))
}

fn inplace_editor(command: &str) -> bool {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    for (i, token) in tokens.iter().enumerate() {
        let bare = token.rsplit('/').next().unwrap_or(token);
        if bare != "sed" && bare != "perl" && bare != "ruby" {
            continue;
        }
        for later in tokens.iter().skip(i + 1).take(6) {
            if later.starts_with('|')
                || later.starts_with(';')
                || later.starts_with("&&")
                || later.starts_with("||")
            {
                break;
            }
            if is_inplace_flag(later) {
                return true;
            }
        }
    }
    false
}

fn is_inplace_flag(flag: &str) -> bool {
    let flag = flag.trim_matches(|c| c == '\'' || c == '"');
    if flag == "--in-place" || flag.starts_with("--in-place=") {
        return true;
    }
    if !flag.starts_with('-') || flag.starts_with("--") {
        return false;
    }
    let body = flag[1..].split('.').next().unwrap_or("");
    !body.is_empty() && body.chars().all(|c| c.is_ascii_alphabetic()) && body.contains('i')
}

fn tee_writes_a_file(cleaned: &str) -> bool {
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    for (i, token) in tokens.iter().enumerate() {
        let bare = token.rsplit('/').next().unwrap_or(token);
        if bare != "tee" {
            continue;
        }
        for later in tokens.iter().skip(i + 1) {
            if later.starts_with('-') {
                continue;
            }
            if later.starts_with('|') || *later == "&&" || *later == "||" || *later == ";" {
                break;
            }
            if *later == "/dev/null" {
                continue;
            }
            return true;
        }
    }
    false
}

fn has_file_redirect(cleaned: &str) -> bool {
    let bytes = cleaned.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'>' {
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i + 1] == b'=' {
            i += 2;
            continue;
        }
        if i > 0 && (bytes[i - 1] == b'-' || bytes[i - 1] == b'=') {
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i + 1] == b'&' {
            i += 2;
            continue;
        }
        let mut j = i + 1;
        if j < bytes.len() && (bytes[j] == b'>' || bytes[j] == b'|') {
            j += 1;
        }
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() {
            return true;
        }
        let rest = &cleaned[j..];
        let target = rest
            .split(|c: char| c.is_whitespace() || c == ';' || c == '|' || c == '&' || c == ')')
            .next()
            .unwrap_or("");
        if target.is_empty() || target == "/dev/null" || target.chars().all(|c| c.is_ascii_digit())
        {
            i = j.max(i + 1);
            continue;
        }
        return true;
    }
    false
}

fn strip_quoted_and_heredocs(command: &str) -> String {
    let chars: Vec<char> = command.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '\'' => {
                i += 1;
                while i < chars.len() && chars[i] != '\'' {
                    i += 1;
                }
                if i < chars.len() {
                    i += 1;
                }
                out.push(' ');
            }
            '"' => {
                i += 1;
                while i < chars.len() {
                    if chars[i] == '\\' {
                        i = (i + 2).min(chars.len());
                        continue;
                    }
                    if chars[i] == '"' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                out.push(' ');
            }
            '<' if i + 1 < chars.len() && chars[i + 1] == '<' => {
                if i + 2 < chars.len() && chars[i + 2] == '<' {
                    out.push('<');
                    out.push('<');
                    out.push('<');
                    i += 3;
                    continue;
                }
                i += 2;
                if i < chars.len() && chars[i] == '-' {
                    i += 1;
                }
                while i < chars.len() && chars[i].is_whitespace() {
                    i += 1;
                }
                let quoted = i < chars.len() && (chars[i] == '\'' || chars[i] == '"');
                let quote = if quoted { chars[i] } else { '\0' };
                if quoted {
                    i += 1;
                }
                let mut delim = String::new();
                if quoted {
                    while i < chars.len() && chars[i] != quote {
                        delim.push(chars[i]);
                        i += 1;
                    }
                    if i < chars.len() {
                        i += 1;
                    }
                } else {
                    while i < chars.len() && !chars[i].is_whitespace() {
                        delim.push(chars[i]);
                        i += 1;
                    }
                }
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                if i < chars.len() && chars[i] == '\n' {
                    i += 1;
                }
                if !delim.is_empty() {
                    let rest: String = chars[i..].iter().collect();
                    if let Some(pos) = heredoc_end(&rest, &delim) {
                        i += pos;
                    } else {
                        i = chars.len();
                    }
                }
                out.push(' ');
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

fn heredoc_end(rest: &str, delim: &str) -> Option<usize> {
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\n', '\r']).trim();
        if trimmed == delim {
            return Some(offset + line.len());
        }
        offset += line.len();
    }
    None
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

pub fn edit_file(workspace: &Path, rel: &str, old: &str, new: &str) -> Result<()> {
    if old.is_empty() {
        return Err(Error::Other(
            "old_string is empty. Read the file and send the exact text. Do not copy a previous edit_file call.".into(),
        ));
    }
    if is_history_placeholder(old) {
        return Err(Error::Other(
            "old_string is a history placeholder, not file text. Read the file and call edit_file with the real text. Do not copy omitted history, and do not edit the file from the shell.".into(),
        ));
    }
    if is_history_placeholder(new) {
        return Err(Error::Other(
            "new_string is a history placeholder, not file text. Call edit_file with the real replacement.".into(),
        ));
    }
    let current = read_file(workspace, rel)?;
    let matches = current.matches(old).count();
    if matches == 0 {
        return Err(Error::Other("old_string was not found".into()));
    }
    if matches > 1 {
        return Err(Error::Other(format!(
            "old_string matched {matches} times — make it unique"
        )));
    }
    write_file(workspace, rel, &current.replacen(old, new, 1))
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
    refuse_shell_file_edit(trimmed)?;
    let cancel = COMMAND_CANCEL.with(|slot| slot.take());
    let outcome = run_command_timed(workspace, trimmed, cancel.as_ref(), COMMAND_TIMEOUT);
    COMMAND_CANCEL.with(|slot| slot.set(cancel));
    outcome
}

fn run_command_timed(
    workspace: &Path,
    command: &str,
    cancel: Option<&Arc<AtomicBool>>,
    timeout: Duration,
) -> Result<String> {
    let mut cmd = std::process::Command::new("sh");
    cmd.arg("-c").arg(command).current_dir(workspace);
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
            "sleep 30",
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

    #[test]
    fn the_shell_cannot_rewrite_a_file_for_any_model() {
        let refused = [
            "python3 - << 'PY'\nfrom pathlib import Path\np = Path('a.ts')\np.write_text(text)\nPY\n",
            "python3 -c 'open(\"a.txt\",\"w\").write(\"x\")'",
            "python3 -c 'Path(\"a.ts\").write_bytes(b\"x\")'",
            "node -e 'fs.writeFileSync(\"a\",\"b\")'",
            "ruby -e 'File.write(\"a\",\"b\")'",
            "sed -i 's/a/b/' file.txt",
            "sed -i.bak 's/a/b/' file.txt",
            "sed --in-place 's/a/b/' file.txt",
            "perl -pi -e 's/a/b/' file.txt",
            "ruby -i -pe 'gsub(/a/,\"b\")' file.txt",
            "echo hi > out.txt",
            "echo hi >out.txt",
            "echo hi >> out.txt",
            "echo hi 2> err.txt",
            "echo hi &> out.txt",
            "echo hi | tee out.txt",
            "echo hi | tee -a out.txt",
        ];
        for command in refused {
            let err = refuse_shell_file_edit(command).unwrap_err().to_string();
            assert!(
                err.contains("edit_file") && err.contains("write_file"),
                "{command}: {err}"
            );
        }

        let allowed = [
            "echo hello",
            "ls 2>&1",
            "echo hi > /dev/null",
            "echo hi &> /dev/null",
            "sed 's/a/b/' file.txt",
            "perl -pe 's/a/b/' file.txt",
            "python3 -c 'print(1 > 0)'",
            "python3 - << 'PY'\nprint(1 > 0)\nPY\n",
            "echo \"a > b\"",
            "git status",
            "cargo test",
            "foo >= 1",
            "a -> b",
            "a => b",
        ];
        for command in allowed {
            refuse_shell_file_edit(command).unwrap_or_else(|err| panic!("{command}: {err}"));
        }

        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("ticket.rs"), "fn checked_in() {}\n").unwrap();
        let err = run_command(
            root.path(),
            "python3 - << 'PY'\nfrom pathlib import Path\np = Path('ticket.rs')\ntext = p.read_text()\np.write_text(text.replace('checked_in', 'void'))\nPY\n",
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("edit_file"), "{err}");
        assert_eq!(
            std::fs::read_to_string(root.path().join("ticket.rs")).unwrap(),
            "fn checked_in() {}\n"
        );
        let ok = run_command(root.path(), "echo hello").unwrap();
        assert!(ok.contains("hello"), "{ok}");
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
