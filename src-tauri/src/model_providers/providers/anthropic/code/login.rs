//! Whether Claude Code is signed in, as `claude auth status` reports it.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::model_providers::providers::anthropic::auth::{claude_cli_login, ClaudeCliLogin};
use crate::model_providers::providers::anthropic::cli::{cached_claude_version, claude_bin, home_dir};
use crate::process::WindowlessCommand;

/// Long enough that one turn does not ask on every round.
const KEEP: Duration = Duration::from_secs(60);
const PATIENCE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Status {
    pub logged_in: bool,
    pub email: Option<String>,
}

struct Known {
    at: Instant,
    bin: Option<PathBuf>,
    status: Option<Status>,
}

static KNOWN: Mutex<Option<Known>> = Mutex::new(None);

fn parse(body: &str) -> Option<Status> {
    let start = body.find('{')?;
    let value: Value = serde_json::from_str(body[start..].trim()).ok()?;
    Some(Status {
        logged_in: value.get("loggedIn")?.as_bool()?,
        email: value
            .get("email")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|email| email.contains('@'))
            .map(str::to_string),
    })
}

/// An older CLI would take `auth status` as a prompt.
fn has_auth_command(version: &str) -> bool {
    let parts: Vec<u32> = version.split('.').filter_map(|part| part.parse().ok()).collect();
    parts.len() == 3 && (parts[0], parts[1], parts[2]) >= (2, 1, 41)
}

fn ask(bin: &Path) -> Option<Status> {
    if !has_auth_command(&cached_claude_version(Some(bin))?) {
        return None;
    }
    let mut cmd = Command::new(bin);
    cmd.hide_console_window();
    super::process::prepare(&mut cmd);
    if let Some(home) = home_dir() {
        cmd.current_dir(home);
    }
    let mut child = cmd
        .args(["auth", "status"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    // Signed out exits with 1 and still prints the answer.
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PATIENCE => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut body = String::new();
    child.stdout.take()?.read_to_string(&mut body).ok()?;
    parse(&body)
}

/// The binary and what it says. Held across the probe so callers share one.
fn known(fresh: bool) -> (Option<PathBuf>, Option<Status>) {
    // A developer's own login must not change test results.
    if cfg!(test) {
        return (None, None);
    }
    let mut slot = KNOWN.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(hit) = slot.as_ref().filter(|hit| !fresh && hit.at.elapsed() < KEEP) {
        return (hit.bin.clone(), hit.status.clone());
    }
    let bin = claude_bin();
    let status = bin.as_deref().and_then(ask);
    *slot = Some(Known { at: Instant::now(), bin: bin.clone(), status: status.clone() });
    (bin, status)
}

/// The email from the last answer, without asking again.
pub(super) fn known_email() -> Option<String> {
    let asked = KNOWN
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .as_ref()
        .and_then(|hit| hit.status.as_ref()?.email.clone());
    asked.or_else(|| from_files().1)
}

pub(super) fn forget() {
    *KNOWN.lock().unwrap_or_else(|err| err.into_inner()) = None;
}

/// Combine what the files say with what Claude Code says.
/// A Console login stays one: chats use it through the API.
fn combine(files: (ClaudeCliLogin, Option<String>), status: Option<Status>) -> (ClaudeCliLogin, Option<String>) {
    match status {
        _ if files.0 == ClaudeCliLogin::Console => files,
        None => files,
        Some(Status { logged_in: true, email }) => (ClaudeCliLogin::Subscription, email.or(files.1)),
        Some(_) => (ClaudeCliLogin::None, None),
    }
}

fn from_files() -> (ClaudeCliLogin, Option<String>) {
    home_dir().map(|home| claude_cli_login(&home)).unwrap_or_default()
}

/// Like `current_login`, reusing a recent answer.
pub fn recent_login() -> (ClaudeCliLogin, Option<String>) {
    combine(from_files(), known(false).1)
}

/// The login shown in Settings. Always asks again.
pub fn current_login() -> (ClaudeCliLogin, Option<String>) {
    combine(from_files(), known(true).1)
}

/// The `claude` binary when it is signed in. Blocks on a probe.
pub fn signed_in_bin(fresh: bool) -> Option<PathBuf> {
    let (bin, status) = known(fresh);
    let bin = bin?;
    let ready = match status {
        Some(status) => status.logged_in,
        None => from_files().0 != ClaudeCliLogin::None,
    };
    ready.then_some(bin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_is_read_from_json() {
        let on = parse("{\n \"loggedIn\": true, \"authMethod\": \"claude.ai\", \"email\": \"ada@example.com\"\n}\n");
        assert_eq!(on, Some(Status { logged_in: true, email: Some("ada@example.com".into()) }));
        assert_eq!(parse(r#"{"loggedIn":false,"authMethod":"none"}"#), Some(Status { logged_in: false, email: None }));
        assert_eq!(parse("error: unknown command"), None);
    }

    #[test]
    fn only_newer_versions_are_asked() {
        assert!(has_auth_command("2.1.41"));
        assert!(has_auth_command("2.1.352"));
        assert!(has_auth_command("3.0.0"));
        assert!(!has_auth_command("2.1.40"));
        assert!(!has_auth_command("1.0.100"));
    }

    #[test]
    fn claude_code_has_the_last_word_except_for_console() {
        let on = Some(Status { logged_in: true, email: Some("ada@example.com".into()) });
        let off = Some(Status { logged_in: false, email: None });
        let stale = (ClaudeCliLogin::Subscription, Some("old@example.com".to_string()));
        let console = (ClaudeCliLogin::Console, None);
        assert_eq!(combine((ClaudeCliLogin::None, None), on).0, ClaudeCliLogin::Subscription);
        assert_eq!(combine(stale.clone(), off.clone()).0, ClaudeCliLogin::None);
        assert_eq!(combine(stale.clone(), None), stale);
        assert_eq!(combine(console.clone(), off), console);
    }
}
