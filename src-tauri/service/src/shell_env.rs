//! The environment of the user's login shell.
//!
//! An app opened from the Dock, or a server started over SSH, never reads `.zshrc` or
//! `.bashrc`. Tools installed there (`~/.cargo/bin`, mise, nvm) and variables such as
//! `JAVA_HOME` are missing. The shell is asked once per process.

use std::process::Command;
use std::sync::OnceLock;

/// Set by `warm`. Until then nothing is loaded, so tests never run the user's rc files.
static SHELL_ENV: OnceLock<ShellEnv> = OnceLock::new();
static ENABLED: OnceLock<()> = OnceLock::new();

#[derive(Default)]
struct ShellEnv {
    path: String,
    vars: Vec<(String, String)>,
}

/// Start reading the login shell in the background. Call once at startup.
pub fn warm() {
    if cfg!(unix) && ENABLED.set(()).is_ok() {
        std::thread::spawn(|| {
            loaded();
        });
    }
}

fn loaded() -> Option<&'static ShellEnv> {
    ENABLED.get()?;
    Some(SHELL_ENV.get_or_init(load))
}

/// PATH from the login shell. Waits for the first read, which is bounded by a timeout.
pub fn path() -> Option<&'static str> {
    loaded()
        .map(|env| env.path.as_str())
        .filter(|path| !path.is_empty())
}

/// Same as `path`, without waiting. For callers that must not block.
pub fn path_now() -> Option<&'static str> {
    SHELL_ENV
        .get()
        .map(|env| env.path.as_str())
        .filter(|path| !path.is_empty())
}

/// Give a command the variables the login shell sets. PATH is left to the caller.
pub fn apply_vars(cmd: &mut Command) {
    if let Some(env) = loaded() {
        for (key, value) in &env.vars {
            cmd.env(key, value);
        }
    }
}

/// Login shell PATH followed by this process's PATH, or `None` when the shell gave none.
pub fn merged_path() -> Option<String> {
    let shell = path()?;
    let current = std::env::var("PATH").unwrap_or_default();
    Some(join_paths(&[shell, &current]))
}

/// Join PATH lists in order, dropping empty and repeated entries.
pub fn join_paths(lists: &[&str]) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for list in lists {
        for part in std::env::split_paths(list) {
            if part.as_os_str().is_empty() || !seen.insert(part.clone()) {
                continue;
            }
            out.push(part);
        }
    }
    std::env::join_paths(out)
        .map(|joined| joined.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[cfg(not(unix))]
fn load() -> ShellEnv {
    ShellEnv::default()
}

#[cfg(unix)]
fn load() -> ShellEnv {
    let shell = user_shell();
    let timeout = std::time::Duration::from_secs(5);
    let vars = probe(&shell, "-ilc", timeout)
        // An rc file that refuses a shell without a terminal may still allow a login shell.
        .or_else(|| probe(&shell, "-lc", std::time::Duration::from_secs(3)))
        .unwrap_or_default();
    split_env(vars, |key| std::env::var_os(key).is_some())
}

#[cfg(unix)]
fn user_shell() -> String {
    let fallback = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    };
    let shell = std::env::var("SHELL").unwrap_or_default();
    let name = shell.rsplit('/').next().unwrap_or("");
    if matches!(name, "zsh" | "bash" | "sh" | "dash" | "ksh" | "fish")
        && std::path::Path::new(&shell).is_file()
    {
        shell
    } else {
        fallback.into()
    }
}

#[cfg(unix)]
const MARK: &str = "__TWANAGENT_ENV_7f3a__";

#[cfg(unix)]
fn probe(shell: &str, flags: &str, timeout: std::time::Duration) -> Option<Vec<(String, String)>> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    extern "C" {
        fn setsid() -> i32;
        fn kill(pid: i32, sig: i32) -> i32;
    }

    // rc files print banners. Only what sits between the marks is read.
    let script = format!(
        "echo {MARK}; /usr/bin/env -0 2>/dev/null || /usr/bin/env; echo {MARK}"
    );
    let mut cmd = Command::new(shell);
    cmd.args([flags, &script])
        .env("DISABLE_AUTO_UPDATE", "true")
        .env("ZSH_TMUX_AUTOSTARTED", "true")
        .env("TWANAGENT_RESOLVING_ENV", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = std::env::var_os("HOME") {
        cmd.current_dir(home);
    }
    // Its own session, so an interactive shell cannot take over the terminal.
    unsafe {
        cmd.pre_exec(|| {
            setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    // A daemon started by an rc file can hold the pipe open. Stop at the closing mark.
    std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut buf = [0u8; 8192];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            seen.extend_from_slice(&buf[..n]);
            if let Some(vars) = parse(&seen) {
                let _ = tx.send(vars);
                return;
            }
            if seen.len() > 2_000_000 {
                return;
            }
        }
    });
    let vars = rx.recv_timeout(timeout).ok();
    if vars.is_none() {
        unsafe {
            kill(-(child.id() as i32), 9);
        }
        let _ = child.kill();
    }
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while matches!(child.try_wait(), Ok(None)) {
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    });
    vars
}

#[cfg(unix)]
fn parse(output: &[u8]) -> Option<Vec<(String, String)>> {
    let text = String::from_utf8_lossy(output);
    let start = text.find(MARK)? + MARK.len();
    let end = start + text[start..].find(MARK)?;
    let body = text[start..end].trim_start_matches(['\r', '\n']);
    let sep = if body.contains('\0') { '\0' } else { '\n' };
    let vars: Vec<(String, String)> = body
        .split(sep)
        .filter_map(|row| row.split_once('='))
        .filter(|(key, _)| valid_key(key))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
    vars.iter()
        .any(|(key, value)| key == "PATH" && !value.is_empty())
        .then_some(vars)
}

#[cfg(unix)]
fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|c: char| c.is_ascii_digit())
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Variables that describe the probing shell itself.
#[cfg(unix)]
const SKIPPED: &[&str] = &[
    "PATH",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "TERM",
    "COLUMNS",
    "LINES",
    "PS1",
    "PS2",
    "PROMPT",
    "PROMPT_COMMAND",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "DISABLE_AUTO_UPDATE",
    "ZSH_TMUX_AUTOSTARTED",
    "TWANAGENT_RESOLVING_ENV",
    "BASH_ENV",
    "ENV",
];

#[cfg(unix)]
fn split_env(vars: Vec<(String, String)>, present: impl Fn(&str) -> bool) -> ShellEnv {
    let mut env = ShellEnv::default();
    for (key, value) in vars {
        if key == "PATH" {
            env.path = value;
            continue;
        }
        // A value this process was started with was chosen on purpose.
        if SKIPPED.contains(&key.as_str())
            || key.starts_with("TERM_")
            || key.starts_with("XPC_")
            || key.starts_with("__CF")
            || key.starts_with("ITERM_")
            || present(&key)
        {
            continue;
        }
        env.vars.push((key, value));
    }
    env
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn output_around_the_marks_is_ignored() {
        let raw = format!("Welcome!\n{MARK}\nPATH=/a:/b\0MULTI=one\ntwo=2\0JAVA_HOME=/jdk\0{MARK}\nbye");
        let vars = parse(raw.as_bytes()).unwrap();
        assert_eq!(vars.len(), 3);
        assert_eq!(vars[1], ("MULTI".into(), "one\ntwo=2".into()));
        assert!(parse(format!("{MARK}\nPATH=/a\0").as_bytes()).is_none());
        let lines = parse(format!("{MARK}\nPATH=/a\nFOO=1\n{MARK}").as_bytes()).unwrap();
        assert_eq!(lines.len(), 2);
    }

    #[test]
    fn shell_bookkeeping_and_existing_values_are_left_out() {
        let vars = [
            ("PATH", "/a"),
            ("PWD", "/home"),
            ("SHLVL", "2"),
            ("JAVA_HOME", "/jdk"),
            ("KEPT", "shell"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .to_vec();
        let env = split_env(vars, |key| key == "KEPT");
        assert_eq!(env.path, "/a");
        assert_eq!(env.vars, vec![("JAVA_HOME".to_string(), "/jdk".to_string())]);
    }

    #[test]
    fn a_real_shell_reports_its_path() {
        let vars = probe("/bin/sh", "-c", std::time::Duration::from_secs(10)).unwrap();
        assert!(vars.iter().any(|(key, _)| key == "PATH"));
        assert_eq!(join_paths(&["/a:/b", "/b::/c"]), "/a:/b:/c");
    }

    #[test]
    fn a_hanging_shell_is_abandoned() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let shell = dir.path().join("slow");
        std::fs::write(&shell, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = std::time::Instant::now();
        let got = probe(shell.to_str().unwrap(), "-c", std::time::Duration::from_millis(300));
        assert!(got.is_none());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }
}
