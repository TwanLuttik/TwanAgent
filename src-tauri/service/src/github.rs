//! A GitHub token for commands the Windows server runs.
//!
//! The scheduled task logs on without a password (S4U) and cannot open Windows Credential
//! Manager. The token lives in the protected data folder and reaches child processes only
//! through their environment. It is read for each command, so a change needs no restart.

use std::fs;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use crate::error::{Error, Result};

const FILE: &str = "github-token";
const HELPER_KEY: &str = "credential.https://github.com.helper";
/// Git runs this with its own `sh`. The token is read from the environment, never written here.
const HELPER: &str = "!f() { test \"$1\" = get && test -n \"$GH_TOKEN\" && echo username=x-access-token && echo \"password=$GH_TOKEN\"; }; f";

static DATA: OnceLock<PathBuf> = OnceLock::new();

/// Give commands this process starts the token kept in `data`. Windows only.
pub fn serve_from(data: &Path) {
    if cfg!(windows) {
        let _ = DATA.set(data.to_path_buf());
    }
}

pub(crate) fn apply(cmd: &mut Command) {
    let Some(token) = DATA.get().and_then(|data| load(data)) else { return };
    let taken = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|n| n.parse().ok()).unwrap_or(0);
    cmd.envs(env(&token, taken));
}

fn env(token: &str, taken: usize) -> Vec<(String, String)> {
    let mut vars = vec![("GH_TOKEN".to_string(), token.to_string())];
    // The empty helper drops the ones configured before, such as Git Credential Manager.
    for (i, helper) in ["", HELPER].into_iter().enumerate() {
        vars.push((format!("GIT_CONFIG_KEY_{}", taken + i), HELPER_KEY.into()));
        vars.push((format!("GIT_CONFIG_VALUE_{}", taken + i), helper.into()));
    }
    vars.push(("GIT_CONFIG_COUNT".into(), (taken + 2).to_string()));
    vars
}

fn valid(token: &str) -> bool {
    (20..=255).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn load(data: &Path) -> Option<String> {
    let token = fs::read_to_string(data.join(FILE)).ok()?.trim().to_string();
    valid(&token).then_some(token)
}

pub(crate) fn is_set(data: &Path) -> bool {
    load(data).is_some()
}

pub(crate) fn store(data: &Path, token: &str) -> Result<()> {
    let token = token.trim();
    if !valid(token) {
        return Err(Error::Other("that does not look like a GitHub token".into()));
    }
    crate::ctl::prepare_data(data)?;
    crate::ctl::write_private(&data.join(FILE), token.as_bytes())
}

pub(crate) fn clear(data: &Path) -> Result<()> {
    match fs::remove_file(data.join(FILE)) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
        _ => Ok(()),
    }
}

fn local(data: &Path, verb: &str, input: &mut dyn BufRead) -> Result<&'static str> {
    match verb {
        "set" => {
            let mut line = String::new();
            input.read_line(&mut line)?;
            store(data, line.trim_start_matches('\u{feff}'))?;
            Ok("GitHub token saved.")
        }
        "clear" => clear(data).map(|_| "GitHub token removed."),
        "status" => Ok(if is_set(data) { "A GitHub token is saved." } else { "No GitHub token is saved." }),
        _ => Err(Error::Other("usage: twanagent-server github-token set|clear|status [--data <dir>]".into())),
    }
}

/// `twanagent-server github-token set|clear|status`. `set` reads the token from stdin.
pub fn main(mut argv: impl Iterator<Item = String>) -> u8 {
    let verb = argv.next().unwrap_or_default();
    let mut data = None;
    while let Some(arg) = argv.next() {
        match (arg.as_str(), argv.next()) {
            ("--data", Some(dir)) => data = Some(crate::paths::expand_home(&dir)),
            // The stray argument may be the token itself, so it is not repeated.
            _ => {
                eprintln!("unexpected argument. `github-token set` reads the token from standard input.");
                return 2;
            }
        }
    }
    let done = data.map(Ok).unwrap_or_else(crate::ctl::default_data).and_then(|data| {
        if verb == "set" && std::io::IsTerminal::is_terminal(&std::io::stdin()) {
            eprint!("GitHub token: ");
            let _ = std::io::stderr().flush();
        }
        local(&data, &verb, &mut std::io::stdin().lock())
    });
    match done {
        Ok(said) => {
            println!("{said}");
            0
        }
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "github_pat_0123456789abcdef";

    #[test]
    fn the_token_is_stored_and_never_repeated() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        assert!(local(&data, "status", &mut &b""[..]).unwrap().starts_with("No"));
        let said = local(&data, "set", &mut format!("{TOKEN}\r\n").as_bytes()).unwrap();
        assert!(!said.contains(TOKEN) && is_set(&data));
        let err = store(&data, "bad token\nhost=evil").unwrap_err().to_string();
        assert!(!err.contains("evil"));
        assert!(is_set(&data));
        local(&data, "clear", &mut &b""[..]).unwrap();
        assert!(!is_set(&data));
        clear(&data).unwrap();
    }

    #[test]
    fn only_gh_token_holds_the_secret() {
        let vars = env(TOKEN, 1);
        assert!(vars.iter().all(|(k, v)| (k == "GH_TOKEN") == v.contains(TOKEN)));
        assert!(vars.contains(&("GIT_CONFIG_COUNT".into(), "3".into())));
        assert!(vars.contains(&("GIT_CONFIG_KEY_2".into(), HELPER_KEY.into())));
    }

    #[cfg(unix)]
    #[test]
    fn git_gets_the_token_for_github_only() {
        let fill = |host: &str| {
            let mut child = Command::new("git")
                .args(["credential", "fill"])
                .current_dir("/")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_TERMINAL_PROMPT", "0")
                .env_remove("GIT_ASKPASS")
                .env_remove("SSH_ASKPASS")
                .envs(env(TOKEN, 0))
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            write!(child.stdin.take().unwrap(), "protocol=https\nhost={host}\n\n").unwrap();
            String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
        };
        assert!(fill("github.com").contains(&format!("password={TOKEN}")));
        assert!(!fill("example.com").contains(TOKEN));
    }
}
