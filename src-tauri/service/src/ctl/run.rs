//! Git and shell ops. Output comes back as `{stdout, stderr, exit_code, timed_out}`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::fs::folder;
use super::{args, Ctx, Done, Op};
use crate::error::{Error, Result};

pub(super) const OPS: &[Op] = &[
    Op { name: "git.run", run: git_run },
    Op { name: "git.version", run: git_version },
    Op { name: "git.clone", run: git_clone },
    Op { name: "exec.run", run: exec_run },
];

const GIT_LIMIT: usize = 2_100_000;
const EXEC_LIMIT: usize = 100_000;

#[derive(Default)]
pub(super) struct Ran {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i32>,
    pub timed_out: bool,
}

impl Ran {
    pub fn ok(&self) -> bool {
        !self.timed_out && self.code == Some(0)
    }

    pub fn why(&self) -> String {
        if self.timed_out {
            return "timed out".into();
        }
        let text = if self.stderr.trim().is_empty() { &self.stdout } else { &self.stderr };
        let chars: Vec<char> = text.trim().chars().collect();
        let tail: String = chars[chars.len().saturating_sub(400)..].iter().collect();
        if tail.is_empty() { format!("exit {}", self.code.unwrap_or(-1)) } else { tail }
    }

    fn done(self) -> Done {
        Done {
            text: String::new(),
            data: json!({"stdout": self.stdout, "stderr": self.stderr, "exit_code": self.code, "timed_out": self.timed_out}),
        }
    }
}

type Pipe = (Arc<Mutex<Vec<u8>>>, std::sync::mpsc::Receiver<()>);

fn drain(mut pipe: impl Read + Send + 'static, limit: usize) -> Pipe {
    let held = Arc::new(Mutex::new(Vec::new()));
    let (tx, rx) = std::sync::mpsc::channel();
    let sink = held.clone();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let mut buf = sink.lock().unwrap_or_else(|err| err.into_inner());
                    let room = limit.saturating_sub(buf.len());
                    buf.extend_from_slice(&chunk[..n.min(room)]);
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        let _ = tx.send(());
    });
    (held, rx)
}

fn collect(pipe: Option<Pipe>, until: Instant) -> String {
    let Some((held, closed)) = pipe else { return String::new() };
    let _ = closed.recv_timeout(until.saturating_duration_since(Instant::now()));
    let buf = held.lock().unwrap_or_else(|err| err.into_inner());
    String::from_utf8_lossy(&buf).into_owned()
}

/// Run to the end or the limit, with no input. A timeout stops the whole process tree.
pub(super) fn capture(mut cmd: Command, timeout: Duration, limit: usize) -> std::io::Result<Ran> {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::win::CREATE_NO_WINDOW);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    #[cfg(windows)]
    let job = crate::win::Job::hold(&child);
    let out = child.stdout.take().map(|pipe| drain(pipe, limit));
    let err = child.stderr.take().map(|pipe| drain(pipe, limit));
    let started = Instant::now();
    let mut ran = Ran::default();
    loop {
        if let Some(status) = child.try_wait()? {
            ran.code = Some(status.code().unwrap_or(-1));
            break;
        }
        if started.elapsed() > timeout {
            ran.timed_out = true;
            #[cfg(windows)]
            job.kill(&mut child);
            #[cfg(unix)]
            {
                extern "C" {
                    fn kill(pid: i32, sig: i32) -> i32;
                }
                unsafe { kill(-(child.id() as i32), 9) };
            }
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    // A background child can hold a pipe open.
    let until = Instant::now() + Duration::from_millis(if ran.timed_out { 200 } else { 1500 });
    ran.stdout = collect(out, until);
    ran.stderr = collect(err, until);
    Ok(ran)
}

fn limit(secs: Option<u64>, default: u64) -> Duration {
    Duration::from_secs(secs.unwrap_or(default).clamp(1, 1800))
}

/// Folders searched for a program: PATH, then the usual install places a long-running
/// server may not have on its PATH yet.
pub(crate) fn search_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).filter(|dir| dir.is_absolute()).collect())
        .unwrap_or_default();
    let mut extra: Vec<PathBuf> = [".grok/bin", ".local/bin", ".claude/local", ".cargo/bin", ".bun/bin"]
        .iter()
        .map(|rel| home.join(rel))
        .collect();
    if cfg!(windows) {
        let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
        if let Some(dir) = var("APPDATA") {
            extra.push(dir.join("npm"));
        }
        if let Some(dir) = var("LOCALAPPDATA") {
            extra.push(dir.join(r"Microsoft\WinGet\Links"));
            extra.push(dir.join(r"Programs\Git\cmd"));
        }
        if let Some(dir) = var("ProgramFiles") {
            extra.push(dir.join(r"Git\cmd"));
        }
        extra.push(home.join(r"scoop\shims"));
    }
    for dir in extra {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

pub(crate) fn find_program(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".com", ".cmd", ".bat"] } else { &[""] };
    let given = Path::new(name);
    if name.contains(['/', '\\']) || given.extension().is_some_and(|ext| {
        cfg!(windows) && exts.iter().any(|known| ext.eq_ignore_ascii_case(&known[1..]))
    }) {
        return None;
    }
    dirs.iter()
        .flat_map(|dir| exts.iter().map(move |ext| dir.join(format!("{name}{ext}"))))
        .find(|path| path.is_file())
}

pub(super) fn program(name: &str, home: &Path) -> Option<Command> {
    let dirs = search_dirs(home);
    let mut cmd = Command::new(find_program(name, &dirs)?);
    if let Ok(path) = std::env::join_paths(&dirs) {
        cmd.env("PATH", path);
    }
    Some(cmd)
}

fn git(home: &Path) -> Option<Command> {
    let mut cmd = program("git", home)?;
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_PAGER", "cat")
        .env("LC_MESSAGES", "C");
    crate::github::apply(&mut cmd);
    Some(cmd)
}

#[derive(Deserialize)]
struct GitArgs {
    root: String,
    args: Vec<String>,
    timeout: Option<u64>,
}

fn git_run(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: GitArgs = args(request)?;
    if req.args.is_empty() || req.args.iter().any(|arg| arg.contains('\0')) {
        return Err(Error::Other("invalid git command".into()));
    }
    let root = folder(&req.root)?;
    if !root.is_dir() {
        return Err(Error::NotFound("workspace folder is missing".into()));
    }
    let Some(mut cmd) = git(&ctx.home) else {
        // The desktop reads this wording as "no repository".
        return Ok(Ran { stderr: "git: command not found".into(), code: Some(127), ..Ran::default() }.done());
    };
    cmd.args(&req.args).current_dir(root);
    Ok(capture(cmd, limit(req.timeout, 60), GIT_LIMIT)?.done())
}

fn git_version(ctx: &Ctx, _: Value) -> Result<Done> {
    let Some(mut cmd) = git(&ctx.home) else { return Ok(Done::default()) };
    cmd.arg("--version");
    let ran = capture(cmd, Duration::from_secs(10), 4096)?;
    Ok(Done { text: if ran.ok() { ran.stdout } else { String::new() }, ..Done::default() })
}

#[derive(Deserialize)]
struct CloneArgs {
    url: String,
    path: String,
    timeout: Option<u64>,
}

fn git_clone(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: CloneArgs = args(request)?;
    let url = req.url.trim();
    let lower = url.to_ascii_lowercase();
    let known = ["https://", "http://", "ssh://", "git://", "git@", "file://"].iter().any(|p| lower.starts_with(p));
    if !known || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(Error::Other("invalid git URL".into()));
    }
    let dest = folder(&req.path)?;
    let mut cmd = git(&ctx.home).ok_or_else(|| {
        Error::Other("Git is not installed on this machine. Install Git for Windows there and try again.".into())
    })?;
    let parent = dest.parent().ok_or_else(|| Error::Other("invalid path".into()))?;
    std::fs::create_dir_all(parent)?;
    cmd.args(["clone", "--", url]).arg(&dest).current_dir(parent);
    let ran = capture(cmd, limit(req.timeout, 600), EXEC_LIMIT)?;
    if !ran.ok() {
        return Err(Error::Other(format!("git clone failed: {}", ran.why())));
    }
    Ok(super::fs::placed(&dest))
}

#[derive(Deserialize)]
struct ExecArgs {
    root: String,
    command: String,
    timeout: Option<u64>,
}

fn exec_run(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: ExecArgs = args(request)?;
    let command = req.command.trim();
    if command.is_empty() || command.contains('\0') {
        return Err(Error::Other("command is empty".into()));
    }
    let root = folder(&req.root)?;
    if !root.is_dir() {
        return Err(Error::NotFound("workspace folder is missing".into()));
    }
    #[cfg(windows)]
    let (mut cmd, script) = crate::files::cmd_shell(&root, command)?;
    #[cfg(not(windows))]
    let mut cmd = {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(command).current_dir(&root);
        cmd
    };
    if cfg!(windows) {
        if let Ok(path) = std::env::join_paths(search_dirs(&ctx.home)) {
            cmd.env("PATH", path);
        }
    }
    let mut ran = capture(cmd, limit(req.timeout, 600), EXEC_LIMIT)?;
    ran.stdout = ran.stdout.replace("\r\n", "\n");
    ran.stderr = ran.stderr.replace("\r\n", "\n");
    #[cfg(windows)]
    if !ran.timed_out && script.cut_short() {
        ran.stderr.push_str(&format!("\nError: {}", crate::files::CUT_SHORT));
        ran.code = ran.code.filter(|code| *code != 0).or(Some(1));
    }
    Ok(ran.done())
}

#[cfg(test)]
mod tests {
    use super::super::fs::testing::*;
    use super::*;

    #[test]
    fn exec_reports_output_code_and_timeout() {
        let t = Temp::new();
        let root = t.path();
        let ran = t.ok("exec.run", json!({"root": root, "command": "echo hi"})).data;
        assert_eq!((ran["stdout"].as_str().unwrap().trim(), &ran["exit_code"]), ("hi", &json!(0)));
        let ran = t.ok("exec.run", json!({"root": root, "command": "exit 3"})).data;
        assert_eq!(ran["exit_code"], 3);
        let slow = if cfg!(windows) { "ping -n 30 127.0.0.1" } else { "sleep 30" };
        let ran = t.ok("exec.run", json!({"root": root, "command": slow, "timeout": 1})).data;
        assert_eq!(ran["timed_out"], true);
        assert!(!t.run("exec.run", json!({"root": root, "command": " "})).ok);
    }

    #[test]
    fn git_runs_without_a_shell() {
        let t = Temp::new();
        let root = t.path();
        if !t.ok("git.version", json!({})).text.contains("git version") {
            return;
        }
        assert_eq!(t.ok("git.run", json!({"root": root, "args": ["init", "-q"]})).data["exit_code"], 0);
        let ran = t.ok("git.run", json!({"root": root, "args": ["status", "--porcelain"]})).data;
        assert_eq!(ran["exit_code"], 0);
        let ran = t.ok("git.run", json!({"root": root, "args": ["rev-parse", "--verify", "nope"]})).data;
        assert_ne!(ran["exit_code"], 0);
        assert!(!t.run("git.run", json!({"root": root, "args": []})).ok);
        for url in ["--upload-pack=x", "ext::sh -c x", "/tmp/x"] {
            assert!(!t.run("git.clone", json!({"url": url, "path": t.at("c")})).ok);
        }
    }
}
