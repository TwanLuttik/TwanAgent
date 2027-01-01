//! What can be learned about a machine before its host key is trusted.
//! A fingerprint only counts as verified when a source apart from that connection vouches for it.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::config::{self, Machine};
use super::ssh::{self, KnownHost};
use crate::process::WindowlessCommand;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyVerdict {
    Verified,
    Mismatch,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KeyCheck {
    pub verdict: KeyVerdict,
    /// `orbstack`, `known_hosts`, or `this_computer`. Empty when unknown.
    pub source: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Vouched {
    key_type: String,
    fingerprint: String,
    revoked: bool,
}

/// Keys in known_hosts lines, or in bare `type key` lines from a `.pub` file.
fn parse_keys(text: &str) -> Vec<Vouched> {
    let mut out = Vec::new();
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts: Vec<&str> = line.split_whitespace().collect();
        let mut revoked = false;
        if parts[0].starts_with('@') {
            if parts[0] != "@revoked" {
                continue;
            }
            revoked = true;
            parts.remove(0);
        }
        let is_type = |word: &str| word.starts_with("ssh-") || word.starts_with("ecdsa-") || word.starts_with("sk-");
        let at = if is_type(parts.first().copied().unwrap_or("")) { 0 } else { 1 };
        let (Some(kind), Some(blob)) = (parts.get(at), parts.get(at + 1)) else { continue };
        if !is_type(kind) {
            continue;
        }
        if let Some(fingerprint) = ssh::fingerprint_of_openssh_blob(blob) {
            out.push(Vouched { key_type: kind.to_string(), fingerprint, revoked });
        }
    }
    out
}

fn judge(keys: &[Vouched], presented: &KnownHost) -> KeyVerdict {
    let same = |key: &&Vouched| key.fingerprint == presented.fingerprint;
    if keys.iter().filter(same).any(|key| key.revoked) {
        return KeyVerdict::Mismatch;
    }
    if keys.iter().any(|key| same(&key)) {
        return KeyVerdict::Verified;
    }
    // A source that only holds another kind of key says nothing about this one.
    if keys.iter().any(|key| !key.revoked && key.key_type == presented.key_type) {
        return KeyVerdict::Mismatch;
    }
    KeyVerdict::Unknown
}

fn first_answer(sources: Vec<(&'static str, Vec<Vouched>)>, presented: &KnownHost) -> KeyCheck {
    let judged: Vec<KeyCheck> = sources
        .into_iter()
        .map(|(source, keys)| KeyCheck { verdict: judge(&keys, presented), source })
        .collect();
    // Any source holding this exact key settles it. A stale entry elsewhere does not outweigh that.
    [KeyVerdict::Verified, KeyVerdict::Mismatch]
        .into_iter()
        .find_map(|want| judged.iter().find(|row| row.verdict == want).cloned())
        .unwrap_or(KeyCheck { verdict: KeyVerdict::Unknown, source: "" })
}

/// Compare a presented host key with what this computer already knows about that host.
pub fn check_key(machine: &Machine, presented: &KnownHost) -> KeyCheck {
    let home = crate::workspace::paths::home_dir();
    if super::identity::shared_host_key(&machine.host) {
        return first_answer(vec![("orbstack", parse_keys(&orb_known_hosts()))], presented);
    }
    let (user, host) = config::ssh_login(&machine.user, &machine.host);
    let port = machine.port.to_string();
    let target = format!("{user}@{host}");
    let resolved = output("ssh", &["-G", "-p", &port, "--", &target], 5)
        .map(|text| Resolved::parse(&text, &machine.host, machine.port))
        .unwrap_or_else(|| Resolved::parse("", &machine.host, machine.port));
    let mut files = resolved.files.clone();
    if let Some(home) = &home {
        let own = home.join(".ssh").join("known_hosts");
        if !files.contains(&own) {
            files.push(own);
        }
    }
    let name = resolved.lookup_name();
    let mut known = Vec::new();
    for file in files.iter().filter(|file| file.is_file()) {
        if let Some(text) = output("ssh-keygen", &["-F", &name, "-f", &file.display().to_string()], 5) {
            known.extend(parse_keys(&text));
        }
    }
    let mut sources = Vec::new();
    if resolved.is_this_computer() {
        sources.push(("this_computer", local_host_keys(Path::new("/etc/ssh"))));
    }
    sources.push(("known_hosts", known));
    first_answer(sources, presented)
}

fn local_host_keys(dir: &Path) -> Vec<Vouched> {
    ["ed25519", "ecdsa", "rsa"]
        .iter()
        .filter_map(|kind| std::fs::read_to_string(dir.join(format!("ssh_host_{kind}_key.pub"))).ok())
        .flat_map(|text| parse_keys(&text))
        .collect()
}

/// Where `ssh` really connects, after `~/.ssh/config`.
#[derive(Debug, PartialEq)]
struct Resolved {
    host: String,
    port: u16,
    alias: String,
    proxied: bool,
    files: Vec<PathBuf>,
}

impl Resolved {
    fn parse(text: &str, host: &str, port: u16) -> Self {
        let mut out = Resolved { host: host.to_lowercase(), port, alias: String::new(), proxied: false, files: Vec::new() };
        for line in text.lines() {
            let Some((key, value)) = line.trim().split_once(' ') else { continue };
            let value = value.trim();
            match key {
                "hostname" => out.host = value.to_lowercase(),
                "port" => out.port = value.parse().unwrap_or(port),
                "hostkeyalias" if value != "none" => out.alias = value.to_string(),
                "proxycommand" | "proxyjump" if value != "none" => out.proxied = true,
                "userknownhostsfile" | "globalknownhostsfile" => {
                    out.files.extend(value.split_whitespace().filter(|file| *file != "none").map(PathBuf::from));
                }
                _ => {}
            }
        }
        out
    }

    fn lookup_name(&self) -> String {
        if !self.alias.is_empty() {
            return self.alias.clone();
        }
        if self.port == 22 {
            self.host.clone()
        } else {
            format!("[{}]:{}", self.host, self.port)
        }
    }

    fn address(&self) -> Option<std::net::SocketAddr> {
        Some(std::net::SocketAddr::new(self.host.parse().ok()?, self.port))
    }

    fn is_this_computer(&self) -> bool {
        !self.proxied
            && self.port == 22
            && (self.host == "localhost" || self.host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Read the version now.
    Now,
    /// Only when the user asks for it.
    OnRequest,
    Never,
}

/// Whether SSH may be used to read the version before the key is trusted.
pub fn access(verdict: KeyVerdict, changed: bool, password: bool) -> Access {
    if changed {
        return Access::Never;
    }
    match verdict {
        KeyVerdict::Verified => Access::Now,
        // A key login proves it holds the key without sending it. A password would be handed over.
        KeyVerdict::Unknown if !password => Access::OnRequest,
        _ => Access::Never,
    }
}

/// Run a script inside a running OrbStack machine as `user`. A stopped machine is left asleep.
pub fn orb_output(host: &str, user: &str, script: &str) -> Option<String> {
    let name = super::machine_card::orb_name(host)?;
    if name.starts_with('-') {
        return None;
    }
    let (program, list) = orb_list()?;
    if !orb_listed(&list, host) {
        return None;
    }
    output(program, &["-m", name, "-u", user, "sh", "-c", script], 20)
}

/// The host keys OrbStack publishes for its SSH proxy.
pub fn orb_known_hosts() -> String {
    crate::workspace::paths::home_dir()
        .and_then(|home| std::fs::read_to_string(home.join(".orbstack/ssh/known_hosts")).ok())
        .unwrap_or_default()
}

/// Whether an OrbStack machine is up, without waking it or starting OrbStack.
pub fn orb_reachable(host: &str) -> bool {
    // `orb list` would start OrbStack, so its SSH proxy has to answer first.
    let Some(text) = output("ssh", &["-G", "--", "orb"], 5) else {
        return false;
    };
    let Some(addr) = Resolved::parse(&text, "orb", 22).address() else {
        return false;
    };
    if std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)).is_err() {
        return false;
    }
    orb_list().is_some_and(|(_, list)| orb_listed(&list, host))
}

fn orb_list() -> Option<(&'static str, String)> {
    ["orb", "/usr/local/bin/orb", "/opt/homebrew/bin/orb"]
        .into_iter()
        .find_map(|program| Some((program, output(program, &["list"], 5)?)))
}

fn orb_listed(list: &str, host: &str) -> bool {
    super::discover::parse_orb_list(list).iter().any(|(row, _)| row == host)
}

/// Stdout of a command that succeeded in time.
pub(super) fn output(program: &str, args: &[&str], secs: u64) -> Option<String> {
    let mut child = Command::new(program)
        .hide_console_window()
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut pipe = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.read_to_end(&mut bytes);
        let _ = tx.send(bytes);
    });
    let end = Instant::now() + Duration::from_secs(secs);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let bytes = rx.recv_timeout(Duration::from_secs(2)).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIA==";
    const B: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIQ==";

    fn presented(blob: &str) -> KnownHost {
        KnownHost {
            host: "box".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: ssh::fingerprint_of_openssh_blob(blob).unwrap(),
        }
    }

    #[test]
    fn a_known_key_is_verified_and_another_is_a_mismatch() {
        let keys = parse_keys(&format!("# Host box found: line 3\n|1|abc|def ssh-ed25519 {A}\n"));
        assert_eq!(judge(&keys, &presented(A)), KeyVerdict::Verified);
        assert_eq!(judge(&keys, &presented(B)), KeyVerdict::Mismatch);
        assert_eq!(judge(&[], &presented(A)), KeyVerdict::Unknown);
        let other_kind = parse_keys(&format!("box ssh-rsa {B}"));
        assert_eq!(judge(&other_kind, &presented(A)), KeyVerdict::Unknown);
    }

    #[test]
    fn revoked_and_authority_keys_vouch_for_nothing() {
        let revoked = parse_keys(&format!("@revoked * ssh-ed25519 {A}\nbox ssh-ed25519 {A}"));
        assert_eq!(judge(&revoked, &presented(A)), KeyVerdict::Mismatch);
        assert!(parse_keys(&format!("@cert-authority * ssh-ed25519 {A}")).is_empty());
        assert_eq!(parse_keys(&format!("ssh-ed25519 {A} root@box")).len(), 1);
    }

    #[test]
    fn one_source_with_the_key_outweighs_a_stale_one() {
        let check = first_answer(
            vec![
                ("this_computer", parse_keys(&format!("ssh-ed25519 {B}"))),
                ("known_hosts", parse_keys(&format!("box ssh-ed25519 {A}"))),
            ],
            &presented(A),
        );
        assert_eq!(check, KeyCheck { verdict: KeyVerdict::Verified, source: "known_hosts" });
    }

    #[test]
    fn lookup_follows_the_ssh_config() {
        let plain = Resolved::parse("hostname Box.Example\nport 2222\nuserknownhostsfile /a /b\n", "box", 22);
        assert_eq!(plain.lookup_name(), "[box.example]:2222");
        assert_eq!(plain.files.len(), 2);
        assert_eq!(Resolved::parse("hostkeyalias fixed\nport 2222", "box", 22).lookup_name(), "fixed");
        assert!(Resolved::parse("", "localhost", 22).is_this_computer());
        assert!(!Resolved::parse("hostname 127.0.0.1\nproxycommand helper", "x", 22).is_this_computer());
    }

    #[test]
    fn only_a_running_orbstack_machine_is_reachable() {
        let list = "devbox running ubuntu noble arm64 1 GB\nother stopped ubuntu noble arm64 1 GB\n";
        assert!(orb_listed(list, "devbox@orb"));
        assert!(!orb_listed(list, "other@orb"));
        let proxy = Resolved::parse("hostname 127.0.0.1\nport 32222\n", "orb", 22);
        assert_eq!(proxy.address(), Some("127.0.0.1:32222".parse().unwrap()));
        assert_eq!(Resolved::parse("hostname orb\nport 22\n", "orb", 22).address(), None);
    }

    #[test]
    fn an_unverified_host_gets_no_password_and_no_silent_login() {
        assert_eq!(access(KeyVerdict::Verified, false, true), Access::Now);
        assert_eq!(access(KeyVerdict::Unknown, false, false), Access::OnRequest);
        assert_eq!(access(KeyVerdict::Unknown, false, true), Access::Never);
        assert_eq!(access(KeyVerdict::Mismatch, false, false), Access::Never);
        assert_eq!(access(KeyVerdict::Verified, true, false), Access::Never);
    }

    #[test]
    fn the_preview_reads_no_token_and_runs_nothing() {
        let script = super::super::agent_server::version_preview_script();
        assert!(!script.contains("auth-token"));
        assert!(!script.contains("--version"));
        assert!(super::super::agent_server::version_check_script().contains("--version"));
    }

    #[cfg(unix)]
    #[test]
    fn the_preview_script_runs() {
        let home = tempfile::tempdir().unwrap();
        let script = super::super::agent_server::version_preview_script();
        let out = Command::new("sh").args(["-c", &script]).env("HOME", home.path()).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success());
        assert!(text.contains("status missing"));
        assert!(!super::super::identity::parse_facts(&text).os.is_empty());
    }
}
