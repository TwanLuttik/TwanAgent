use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use super::config::{AuthMethod, Machine};
use crate::error::{Error, Result};

pub const KNOWN_HOSTS_FILE: &str = "known_hosts.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownHost {
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyDecision {
    Trusted,
    Unknown(KnownHost),
    Changed {
        stored: KnownHost,
        presented: KnownHost,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostPrompt {
    pub machine_id: String,
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
    pub changed: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct KnownHosts {
    pub rows: Vec<KnownHost>,
}

impl KnownHosts {
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(KNOWN_HOSTS_FILE);
        let Ok(raw) = fs::read_to_string(path) else {
            return Self::default();
        };
        if let Ok(rows) = serde_json::from_str::<Vec<KnownHost>>(&raw) {
            return Self { rows };
        }
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save(&self, data_dir: &Path) -> Result<()> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join(KNOWN_HOSTS_FILE);
        let tmp = data_dir.join("known_hosts.json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        #[cfg(windows)]
        if path.exists() {
            fs::remove_file(&path)?;
        }
        fs::rename(tmp, path)?;
        Ok(())
    }

    pub fn decide(&self, presented: &KnownHost) -> HostKeyDecision {
        match self.find(presented.host.as_str(), presented.port) {
            None => HostKeyDecision::Unknown(presented.clone()),
            Some(stored)
                if stored.fingerprint == presented.fingerprint
                    && stored.key_type == presented.key_type =>
            {
                HostKeyDecision::Trusted
            }
            Some(stored) => HostKeyDecision::Changed {
                stored: stored.clone(),
                presented: presented.clone(),
            },
        }
    }

    pub fn accept(&mut self, presented: KnownHost) {
        if let Some(row) = self
            .rows
            .iter_mut()
            .find(|row| row.host == presented.host && row.port == presented.port)
        {
            *row = presented;
        } else {
            self.rows.push(presented);
        }
    }

    pub fn find(&self, host: &str, port: u16) -> Option<&KnownHost> {
        self.rows
            .iter()
            .find(|row| row.host == host && row.port == port)
    }

    /// A row is trusted only when its fingerprint matches itself and is not empty.
    pub fn stored_host_is_trusted(&self, host: &str, port: u16) -> bool {
        let Some(row) = self.find(host, port) else {
            return false;
        };
        if row.fingerprint.trim().is_empty() || row.key_type.trim().is_empty() {
            return false;
        }
        matches!(self.decide(row), HostKeyDecision::Trusted)
    }
}

/// The presented key is trusted only when it matches the caller's expected row.
pub fn presented_key_is_trusted(expected: Option<&KnownHost>, presented: &KnownHost) -> bool {
    let Some(expected) = expected else {
        return false;
    };
    if expected.fingerprint.trim().is_empty() || presented.fingerprint.trim().is_empty() {
        return false;
    }
    if expected.key_type.trim().is_empty()
        || presented.key_type.trim().is_empty()
        || expected.key_type != presented.key_type
    {
        return false;
    }
    let mut presented = presented.clone();
    presented.host = expected.host.clone();
    presented.port = expected.port;
    let known = KnownHosts {
        rows: vec![expected.clone()],
    };
    matches!(known.decide(&presented), HostKeyDecision::Trusted)
}

/// Save the probed key only when the webview submitted that same fingerprint.
pub fn accept_presented(
    known: &mut KnownHosts,
    probed: &KnownHost,
    submitted_fingerprint: &str,
    submitted_key_type: &str,
) -> Result<()> {
    let submitted_fingerprint = submitted_fingerprint.trim();
    let submitted_key_type = submitted_key_type.trim();
    if submitted_fingerprint.is_empty() || probed.fingerprint.trim().is_empty() {
        return Err(Error::Other("fingerprint is empty".into()));
    }
    if probed.fingerprint != submitted_fingerprint {
        return Err(Error::Other(
            "The host key did not match the server.".into(),
        ));
    }
    if !submitted_key_type.is_empty() && submitted_key_type != probed.key_type {
        return Err(Error::Other(
            "The host key did not match the server.".into(),
        ));
    }
    known.accept(KnownHost {
        host: probed.host.clone(),
        port: probed.port,
        key_type: probed.key_type.clone(),
        fingerprint: probed.fingerprint.clone(),
    });
    Ok(())
}

/// Success is a real zero status. A timeout or a missing status is a failure.
pub fn command_succeeded(exit_code: Option<i32>, timed_out: bool) -> bool {
    !timed_out && exit_code == Some(0)
}

pub const OPENSSH_KNOWN_HOSTS_FILE: &str = "ssh_known_hosts";

pub fn openssh_known_hosts_path(data_dir: &Path) -> PathBuf {
    data_dir.join(OPENSSH_KNOWN_HOSTS_FILE)
}

/// One OpenSSH config value. An unquoted space splits the value, so a path under
/// `Application Support` is not the known_hosts file and a live host is refused.
pub fn openssh_config_token(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Host-key options for a system `ssh` that must not accept a new or changed key.
/// `host` and `port` are the ones the machine was saved with.
pub fn strict_host_key_args(known_hosts: &Path, host: &str, port: u16) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        format!(
            "UserKnownHostsFile={}",
            openssh_config_token(&known_hosts.display().to_string())
        ),
        "-o".into(),
        "GlobalKnownHostsFile=/dev/null".into(),
        "-o".into(),
        "UpdateHostKeys=no".into(),
    ];
    args.extend(host_key_alias_args(host, port));
    args
}

/// Make `ssh` look up the name the key was pinned under. Without this, a host that
/// `~/.ssh/config` rewrites is looked up under its real address, and two hosts behind
/// different proxies could share one entry.
pub fn host_key_alias_args(host: &str, port: u16) -> Vec<String> {
    let plain = !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '@'));
    if !plain {
        return Vec::new();
    }
    vec!["-o".into(), format!("HostKeyAlias={}", openssh_host_token(host, port))]
}

/// The raw key pinned for this host, when it is the one `expected` names.
pub fn pinned_openssh_key(data_dir: &Path, host: &str, port: u16, expected: &KnownHost) -> Option<String> {
    let text = fs::read_to_string(openssh_known_hosts_path(data_dir)).ok()?;
    let marker = openssh_host_token(host, port);
    let row = text
        .lines()
        .find(|row| row.split_whitespace().next() == Some(marker.as_str()))?;
    matching_keyscan_key(row, &expected.fingerprint, &expected.key_type)
}

pub fn ensure_openssh_known_hosts(data_dir: &Path) -> Result<PathBuf> {
    fs::create_dir_all(data_dir)?;
    let path = openssh_known_hosts_path(data_dir);
    if !path.exists() {
        fs::write(&path, b"")?;
    }
    restrict_owner_file(&path)?;
    Ok(path)
}

fn restrict_owner_file(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

pub fn openssh_host_token(host: &str, port: u16) -> String {
    if port == 22 && !host.contains(':') {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Replace this host's line in the app-owned OpenSSH known_hosts file.
pub fn upsert_openssh_host_key(
    data_dir: &Path,
    host: &str,
    port: u16,
    key_type: &str,
    public_key: &str,
) -> Result<()> {
    let key_type = key_type.trim();
    let public_key = public_key.trim();
    if key_type.is_empty() || public_key.is_empty() || public_key.chars().any(|c| c.is_whitespace())
    {
        return Err(Error::Other("host key is invalid".into()));
    }
    let path = ensure_openssh_known_hosts(data_dir)?;
    let marker = openssh_host_token(host, port);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let mut rows: Vec<String> = existing
        .lines()
        .map(str::trim)
        .filter(|row| !row.is_empty() && !row.starts_with('#'))
        .filter(|row| row.split_whitespace().next() != Some(marker.as_str()))
        .map(str::to_string)
        .collect();
    rows.push(format!("{marker} {key_type} {public_key}"));
    let mut body = rows.join("\n");
    body.push('\n');
    let tmp = data_dir.join("ssh_known_hosts.tmp");
    fs::write(&tmp, body)?;
    restrict_owner_file(&tmp)?;
    #[cfg(windows)]
    if path.exists() {
        fs::remove_file(&path)?;
    }
    fs::rename(&tmp, &path)?;
    restrict_owner_file(&path)?;
    Ok(())
}

#[cfg(all(test, unix))]
fn openssh_file_has_host(data_dir: &Path, host: &str, port: u16) -> bool {
    let Ok(text) = fs::read_to_string(openssh_known_hosts_path(data_dir)) else {
        return false;
    };
    let marker = openssh_host_token(host, port);
    text.lines().any(|line| {
        line.split_whitespace().next() == Some(marker.as_str())
            && line
                .split_whitespace()
                .nth(2)
                .is_some_and(|key| !key.is_empty())
    })
}

/// `debug1: Server host key: ssh-ed25519 SHA256:...`
pub fn parse_server_host_key(stderr: &str) -> Option<(String, String)> {
    for line in stderr.lines() {
        let Some((_, rest)) = line.split_once("Server host key:") else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let Some(key_type) = parts.next() else {
            continue;
        };
        let Some(fingerprint) = parts.next() else {
            continue;
        };
        let key_type = key_type.trim();
        let fingerprint = fingerprint.trim();
        if key_type.is_empty()
            || !fingerprint.starts_with("SHA256:")
            || fingerprint.len() <= "SHA256:".len()
        {
            continue;
        }
        return Some((key_type.to_string(), fingerprint.to_string()));
    }
    None
}

/// SHA256 fingerprint of an OpenSSH public key blob (the base64 from ssh-keyscan).
pub fn fingerprint_of_openssh_blob(key_b64: &str) -> Option<String> {
    use base64::Engine;
    use sha2::Digest;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(key_b64.trim())
        .ok()?;
    if bytes.is_empty() {
        return None;
    }
    let digest = sha2::Sha256::digest(&bytes);
    let encoded = base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest);
    Some(format!("SHA256:{encoded}"))
}

/// Pick the ssh-keyscan line whose fingerprint matches the probed key.
pub fn matching_keyscan_key(stdout: &str, fingerprint: &str, key_type: &str) -> Option<String> {
    let fingerprint = fingerprint.trim();
    let key_type = key_type.trim();
    if fingerprint.is_empty() {
        return None;
    }
    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let _host = parts.next()?;
        let kind = parts.next()?.trim();
        let key = parts.next()?.trim();
        if !key_type.is_empty() && kind != key_type {
            continue;
        }
        if fingerprint_of_openssh_blob(key).as_deref() == Some(fingerprint) {
            return Some(key.to_string());
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecRequest {
    pub cwd: String,
    pub command: String,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    /// Stdout before it was turned into text. A hosted frame is binary, so the string form drops bytes.
    pub stdout_bytes: Vec<u8>,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
}

/// One live connection. Channels are opened per call and are not reused.
pub trait SshSession: Send + Sync {
    fn exec_channel(&self, request: &ExecRequest) -> Result<ExecResult>;
    fn alive(&self) -> bool;
    /// Run a command whose stdout arrives as it is written. Stderr is kept until the end.
    fn exec_stream(
        &self,
        request: &ExecRequest,
        on_stdout: &mut dyn FnMut(&[u8]),
    ) -> Result<ExecResult> {
        let result = self.exec_channel(request)?;
        if !result.stdout.is_empty() {
            on_stdout(result.stdout.as_bytes());
        }
        Ok(result)
    }

    /// Run a command and feed its stdin. The default sends nothing, which is what a normal exec does.
    fn exec_with_stdin(
        &self,
        request: &ExecRequest,
        stdin: &[u8],
        on_sent: &mut dyn FnMut(u64),
    ) -> Result<ExecResult> {
        let _ = (stdin, on_sent);
        self.exec_channel(request)
    }

    /// What this connection knows about the remote system. `None` is always a Unix host.
    fn host_cache(&self) -> Option<&super::platform::HostCache> {
        None
    }
}

pub trait SshConnector: Send + Sync {
    fn connect(
        &self,
        machine: &Machine,
        secret: Option<&str>,
    ) -> Result<(Box<dyn SshSession>, KnownHost)>;
}

#[derive(Clone)]
struct Pooled {
    generation: u64,
    session: Arc<dyn SshSession>,
}

pub struct Pool {
    connector: Arc<dyn SshConnector>,
    sessions: Mutex<HashMap<String, Pooled>>,
}

impl Pool {
    pub fn new(connector: Arc<dyn SshConnector>) -> Self {
        Self {
            connector,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn exec(
        &self,
        machine: &Machine,
        secret: Option<&str>,
        request: &ExecRequest,
    ) -> Result<ExecResult> {
        let session = self.session(machine, secret)?;
        session.exec_channel(request)
    }

    /// Connect and return the presented host key without storing the session.
    pub fn probe(
        &self,
        machine: &Machine,
        secret: Option<&str>,
    ) -> Result<(Arc<dyn SshSession>, KnownHost)> {
        let (session, host) = self.connector.connect(machine, secret)?;
        Ok((Arc::from(session), host))
    }

    /// A connection that is not the shared one. A long copy must not sit on the channel that loads chats.
    pub fn fresh(&self, machine: &Machine, secret: Option<&str>) -> Result<Arc<dyn SshSession>> {
        let (session, _host) = self.connector.connect(machine, secret)?;
        Ok(Arc::from(session))
    }

    pub fn is_alive(&self, machine_id: &str) -> bool {
        let map = self.sessions.lock().unwrap_or_else(|err| err.into_inner());
        map.get(machine_id)
            .is_some_and(|pooled| pooled.session.alive())
    }

    pub fn session(&self, machine: &Machine, secret: Option<&str>) -> Result<Arc<dyn SshSession>> {
        {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pooled) = map.get(&machine.id) {
                if pooled.session.alive() {
                    return Ok(pooled.session.clone());
                }
            }
        }
        let (session, _host) = self.connector.connect(machine, secret)?;
        let session: Arc<dyn SshSession> = Arc::from(session);
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let generation = map.get(&machine.id).map(|row| row.generation).unwrap_or(0) + 1;
        map.insert(
            machine.id.clone(),
            Pooled {
                generation,
                session: session.clone(),
            },
        );
        Ok(session)
    }

    pub fn generations(&self) -> HashMap<String, u64> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(id, row)| (id.clone(), row.generation))
            .collect()
    }

    pub fn drop_machine(&self, id: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
}

/// Build a remote shell command that cds into the project and does not use the local mount.
pub fn remote_shell_command(cwd: &str, command: &str) -> Result<String> {
    if cwd == "/" {
        let command = command.trim();
        if command.is_empty() || command.contains('\0') {
            return Err(Error::Other("command is empty".into()));
        }
        return Ok(command.to_string());
    }
    let cwd = super::config::validate_remote_path(cwd)?;
    if super::config::is_windows_path(&cwd) {
        return Err(Error::Other("this action is not available for a project on Windows".into()));
    }
    let command = command.trim();
    if command.is_empty() {
        return Err(Error::Other("command is empty".into()));
    }
    if command.contains('\0') {
        return Err(Error::Other("command is invalid".into()));
    }
    Ok(format!("cd {} && {}", shell_single_quote(&cwd), command))
}

pub fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn auth_material<'a>(machine: &'a Machine, secret: Option<&'a str>) -> Result<AuthUse<'a>> {
    match machine.auth {
        AuthMethod::Agent => Ok(AuthUse::Agent),
        AuthMethod::PrivateKey => {
            let path = machine
                .key_path
                .as_deref()
                .filter(|p| !p.is_empty())
                .ok_or_else(|| Error::Other("private key path is required".into()))?;
            Ok(AuthUse::PrivateKey {
                path: PathBuf::from(path),
                passphrase: secret.filter(|s| !s.is_empty()),
            })
        }
        AuthMethod::Password => {
            let password = secret.filter(|s| !s.is_empty());
            if let Some(password) = password {
                return Ok(AuthUse::Password(password));
            }
            // Older rows were saved as password auth with no password. Use the key instead.
            if let Some(path) = machine.key_path.as_deref().filter(|path| !path.is_empty()) {
                return Ok(AuthUse::PrivateKey {
                    path: PathBuf::from(path),
                    passphrase: None,
                });
            }
            Ok(AuthUse::Agent)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthUse<'a> {
    Agent,
    PrivateKey {
        path: PathBuf,
        passphrase: Option<&'a str>,
    },
    Password(&'a str),
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeSession {
        id: usize,
        alive: bool,
        calls: Arc<AtomicUsize>,
    }

    impl SshSession for FakeSession {
        fn exec_channel(&self, request: &ExecRequest) -> Result<ExecResult> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(ExecResult {
                stdout: format!("{}:{}", self.id, request.command),
                stderr: String::new(),
                stdout_bytes: Vec::new(),
                exit_code: Some(0),
                timed_out: false,
            })
        }
        fn alive(&self) -> bool {
            self.alive
        }
    }

    struct FakeConnector {
        connects: Arc<AtomicUsize>,
        die_after: Option<usize>,
    }

    impl SshConnector for FakeConnector {
        fn connect(
            &self,
            machine: &Machine,
            _secret: Option<&str>,
        ) -> Result<(Box<dyn SshSession>, KnownHost)> {
            let n = self.connects.fetch_add(1, Ordering::SeqCst) + 1;
            let alive = self.die_after != Some(n);
            Ok((
                Box::new(FakeSession {
                    id: n,
                    alive,
                    calls: Arc::new(AtomicUsize::new(0)),
                }),
                KnownHost {
                    host: machine.host.clone(),
                    port: machine.port,
                    key_type: "ssh-ed25519".into(),
                    fingerprint: "SHA256:test".into(),
                },
            ))
        }
    }

    fn machine() -> Machine {
        Machine {
            id: "m1".into(),
            name: "Box".into(),
            user: "dev".into(),
            host: "example.com".into(),
            port: 22,
            auth: AuthMethod::Agent,
            key_path: None,
            secret_account: None,
            created_at: "now".into(),
        }
    }

    #[test]
    fn password_auth_without_a_secret_uses_the_key() {
        let mut row = machine();
        row.auth = AuthMethod::Password;
        row.key_path = Some("/Users/me/.ssh/id_ed25519".into());
        assert_eq!(
            auth_material(&row, None).unwrap(),
            AuthUse::PrivateKey {
                path: PathBuf::from("/Users/me/.ssh/id_ed25519"),
                passphrase: None,
            }
        );
        row.key_path = None;
        assert_eq!(auth_material(&row, None).unwrap(), AuthUse::Agent);
        assert_eq!(
            auth_material(&row, Some("secret")).unwrap(),
            AuthUse::Password("secret")
        );
    }

    #[test]
    fn a_live_session_is_alive_until_it_is_dropped() {
        let pool = Pool::new(Arc::new(FakeConnector {
            connects: Arc::new(AtomicUsize::new(0)),
            die_after: None,
        }));
        let machine = machine();
        assert!(!pool.is_alive(&machine.id));
        pool.session(&machine, None).unwrap();
        assert!(pool.is_alive(&machine.id));
        pool.drop_machine(&machine.id);
        assert!(!pool.is_alive(&machine.id));
    }

    #[test]
    fn two_execs_share_one_connection() {
        let connects = Arc::new(AtomicUsize::new(0));
        let pool = Pool::new(Arc::new(FakeConnector {
            connects: connects.clone(),
            die_after: None,
        }));
        let req = ExecRequest {
            cwd: "/srv/app".into(),
            command: "echo hi".into(),
            timeout_secs: 10,
        };
        let a = pool.exec(&machine(), None, &req).unwrap();
        let b = pool.exec(&machine(), None, &req).unwrap();
        assert_eq!(connects.load(Ordering::SeqCst), 1);
        assert!(a.stdout.starts_with("1:"));
        assert!(b.stdout.starts_with("1:"));
        assert_eq!(pool.generations().get("m1"), Some(&1));
    }

    #[test]
    fn a_dead_connection_reconnects_once() {
        let connects = Arc::new(AtomicUsize::new(0));
        let pool = Pool::new(Arc::new(FakeConnector {
            connects: connects.clone(),
            die_after: Some(1),
        }));
        let machine = machine();
        let _ = pool.session(&machine, None).unwrap();
        let again = pool.session(&machine, None).unwrap();
        assert!(again.alive());
        assert_eq!(connects.load(Ordering::SeqCst), 2);
        assert_eq!(pool.generations().get("m1"), Some(&2));
    }

    #[test]
    fn changed_fingerprint_is_rejected() {
        let mut hosts = KnownHosts::default();
        let first = KnownHost {
            host: "example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:one".into(),
        };
        assert!(matches!(hosts.decide(&first), HostKeyDecision::Unknown(_)));
        hosts.accept(first.clone());
        assert_eq!(hosts.decide(&first), HostKeyDecision::Trusted);
        let changed = KnownHost {
            fingerprint: "SHA256:two".into(),
            ..first
        };
        assert!(matches!(
            hosts.decide(&changed),
            HostKeyDecision::Changed { .. }
        ));
    }

    #[test]
    fn remote_command_quotes_the_directory_and_rejects_escapes() {
        assert_eq!(
            remote_shell_command("/srv/apps/billing", "npm test").unwrap(),
            "cd '/srv/apps/billing' && npm test"
        );
        assert_eq!(
            remote_shell_command("/srv/o'brien", "pwd").unwrap(),
            "cd '/srv/o'\\''brien' && pwd"
        );
        assert!(remote_shell_command("/srv/../etc", "pwd").is_err());
        assert!(remote_shell_command("relative", "pwd").is_err());
        assert!(remote_shell_command("/srv/app", "   ").is_err());
    }

    #[test]
    fn a_missing_status_is_not_success() {
        assert!(command_succeeded(Some(0), false));
        assert!(!command_succeeded(Some(0), true));
        assert!(!command_succeeded(None, false));
        assert!(!command_succeeded(None, true));
        assert!(!command_succeeded(Some(1), false));
    }

    #[test]
    fn accept_presented_rejects_a_webview_fingerprint() {
        let mut known = KnownHosts::default();
        let probed = KnownHost {
            host: "example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:real".into(),
        };
        assert!(accept_presented(&mut known, &probed, "SHA256:invented", "ssh-ed25519").is_err());
        assert!(known.rows.is_empty());
        accept_presented(&mut known, &probed, "SHA256:real", "ssh-ed25519").unwrap();
        assert_eq!(known.rows[0].fingerprint, "SHA256:real");
        assert_eq!(known.rows[0].key_type, "ssh-ed25519");
        assert!(matches!(known.decide(&probed), HostKeyDecision::Trusted));
        assert!(!presented_key_is_trusted(
            Some(&probed),
            &KnownHost {
                fingerprint: "SHA256:other".into(),
                ..probed.clone()
            }
        ));
        assert!(presented_key_is_trusted(Some(&probed), &probed));
        assert!(!presented_key_is_trusted(None, &probed));
    }

    #[test]
    fn an_empty_fingerprint_is_not_a_trusted_row() {
        let mut known = KnownHosts::default();
        known.accept(KnownHost {
            host: "example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: String::new(),
        });
        assert!(!known.stored_host_is_trusted("example.com", 22));
        known.accept(KnownHost {
            host: "example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:abc".into(),
        });
        assert!(known.stored_host_is_trusted("example.com", 22));
    }

    #[test]
    fn verbose_ssh_host_key_line_is_parsed() {
        let stderr = "\
debug1: identity file /dev/null\n\
debug1: Server host key: ssh-ed25519 SHA256:abcDEF+/=123\n\
Host key verification failed.\n";
        assert_eq!(
            parse_server_host_key(stderr).unwrap(),
            ("ssh-ed25519".into(), "SHA256:abcDEF+/=123".into())
        );
        assert!(parse_server_host_key("no key here").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn app_known_hosts_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        upsert_openssh_host_key(dir.path(), "example.com", 2222, "ssh-ed25519", "AAAA").unwrap();
        let path = openssh_known_hosts_path(dir.path());
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let text = fs::read_to_string(&path).unwrap();
        assert!(
            text.contains("[example.com]:2222 ssh-ed25519 AAAA"),
            "{text}"
        );
        assert!(openssh_file_has_host(dir.path(), "example.com", 2222));
    }

    #[test]
    fn ssh_looks_up_the_name_the_key_was_pinned_under() {
        let args = strict_host_key_args(Path::new("/data/ssh_known_hosts"), "devbox@orb", 22);
        assert!(args.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(args.contains(&"HostKeyAlias=devbox@orb".to_string()));
        assert_eq!(host_key_alias_args("example.com", 2222)[1], "HostKeyAlias=[example.com]:2222");
        assert!(host_key_alias_args("a,b", 22).is_empty());
    }

    #[test]
    fn a_pinned_key_only_counts_for_its_own_host_and_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let blob = "AAAAC3NzaC1lZDI1NTE5AAAAIA==";
        let expected = KnownHost {
            host: "devbox@orb".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: fingerprint_of_openssh_blob(blob).unwrap(),
        };
        assert!(pinned_openssh_key(dir.path(), "devbox@orb", 22, &expected).is_none());
        upsert_openssh_host_key(dir.path(), "devbox@orb", 22, "ssh-ed25519", blob).unwrap();
        assert_eq!(pinned_openssh_key(dir.path(), "devbox@orb", 22, &expected).as_deref(), Some(blob));
        assert!(pinned_openssh_key(dir.path(), "other@orb", 22, &expected).is_none());
        let other = KnownHost { fingerprint: "SHA256:other".into(), ..expected };
        assert!(pinned_openssh_key(dir.path(), "devbox@orb", 22, &other).is_none());
    }

    #[test]
    fn known_hosts_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let mut hosts = KnownHosts::default();
        hosts.accept(KnownHost {
            host: "example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint: "SHA256:abc".into(),
        });
        hosts.save(dir.path()).unwrap();
        let loaded = KnownHosts::load(dir.path());
        assert_eq!(loaded.rows.len(), 1);
        assert_eq!(loaded.rows[0].fingerprint, "SHA256:abc");
    }
}
