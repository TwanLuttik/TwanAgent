use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use russh::client::{self, AuthResult, Handler};
use russh::keys::{decode_secret_key, key::PrivateKeyWithHashAlg, load_secret_key};
use russh::ChannelMsg;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use super::config::Machine;
use super::ssh::{self, AuthUse, ExecRequest, ExecResult, KnownHost, SshConnector, SshSession};
use crate::error::{Error, Result};
use crate::process::WindowlessCommand;

struct AcceptHandler {
    presented: Arc<Mutex<Option<KnownHost>>>,
    expected: Option<KnownHost>,
}

impl Handler for AcceptHandler {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKey,
    ) -> impl std::future::Future<Output = std::result::Result<bool, Self::Error>> + Send {
        let slot = self.presented.clone();
        let host = host_from_key(server_public_key);
        // A refusal still keeps the fingerprint. Trust is the stored row, not this callback's default.
        let trusted = ssh::presented_key_is_trusted(self.expected.as_ref(), &host);
        async move {
            *slot.lock().await = Some(host);
            Ok(trusted)
        }
    }
}

struct ChildSlot {
    child: StdMutex<Option<tokio::process::Child>>,
    alive: Arc<AtomicBool>,
    /// The first bytes the server sent, which hold its SSH banner.
    greeting: StdMutex<Vec<u8>>,
}

impl Default for ChildSlot {
    fn default() -> Self {
        Self {
            child: StdMutex::new(None),
            alive: Arc::new(AtomicBool::new(true)),
            greeting: StdMutex::new(Vec::new()),
        }
    }
}

impl ChildSlot {
    fn kill(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let Ok(mut guard) = self.child.lock() else {
            return;
        };
        let Some(child) = guard.as_mut() else {
            return;
        };
        if let Some(pid) = child.id() {
            kill_pid(pid);
        }
        let _ = child.start_kill();
    }

    fn exited(&self) -> bool {
        let Ok(mut guard) = self.child.lock() else {
            return false;
        };
        let Some(child) = guard.as_mut() else {
            return true;
        };
        matches!(child.try_wait(), Ok(Some(_)))
    }
}

impl Drop for ChildSlot {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        let Ok(slot) = self.child.get_mut() else {
            return;
        };
        if let Some(child) = slot.as_mut() {
            if let Some(pid) = child.id() {
                kill_pid(pid);
            }
            let _ = child.start_kill();
        }
    }
}

pub(crate) fn kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status();
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

pub struct LiveSession {
    handle: Arc<Mutex<client::Handle<AcceptHandler>>>,
    /// russh allows one channel at a time on this handle. A write and a tree scan must not overlap.
    channel: Arc<StdMutex<()>>,
    alive: Arc<AtomicBool>,
    child: Arc<ChildSlot>,
    host: super::platform::HostCache,
}

impl Drop for LiveSession {
    fn drop(&mut self) {
        self.child.kill();
    }
}

impl SshSession for LiveSession {
    fn host_cache(&self) -> Option<&super::platform::HostCache> {
        Some(&self.host)
    }

    fn exec_channel(&self, request: &ExecRequest) -> Result<ExecResult> {
        self.exec_stream(request, &mut |_| {})
    }

    fn alive(&self) -> bool {
        if !self.alive.load(Ordering::SeqCst) || self.child.exited() {
            self.alive.store(false, Ordering::SeqCst);
            return false;
        }
        match self.handle.try_lock() {
            Ok(handle) => {
                if handle.is_closed() {
                    self.alive.store(false, Ordering::SeqCst);
                    return false;
                }
                true
            }
            // A command is using the handle. That session was alive when the call started.
            Err(_) => true,
        }
    }

    fn exec_stream(
        &self,
        request: &ExecRequest,
        on_stdout: &mut dyn FnMut(&[u8]),
    ) -> Result<ExecResult> {
        self.exec_with_stdin(request, &[], &mut |_| {})
            .map(|result| {
                if !result.stdout.is_empty() {
                    on_stdout(result.stdout.as_bytes());
                }
                result
            })
    }

    fn exec_with_stdin(
        &self,
        request: &ExecRequest,
        stdin: &[u8],
        on_sent: &mut dyn FnMut(u64),
    ) -> Result<ExecResult> {
        let command = ssh::remote_shell_command(&request.cwd, &request.command)?;
        // PowerShell can wait for the end of its input. Unix keeps stdin open as before.
        let close_stdin = !stdin.is_empty() || self.host.is_windows();
        let timeout = Duration::from_secs(request.timeout_secs.max(1));
        let handle = self.handle.clone();
        let alive = self.alive.clone();
        let _turn = self.channel.lock().unwrap_or_else(|err| err.into_inner());
        let (tx, rx) = std::sync::mpsc::channel();
        let body = stdin.to_vec();
        ssh_runtime().spawn(async move {
            let handle = handle.lock().await;
            if !run_exec_stream(&handle, &command, &body, close_stdin, timeout, tx).await {
                alive.store(false, Ordering::SeqCst);
            }
        });
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_code = None;
        let mut timed_out = false;
        while let Ok(piece) = rx.recv() {
            match piece {
                StreamPiece::Out(chunk) => stdout.extend_from_slice(&chunk),
                StreamPiece::Err(chunk) => stderr.extend_from_slice(&chunk),
                StreamPiece::Sent(bytes) => on_sent(bytes),
                StreamPiece::Exit(code) => exit_code = Some(code),
                StreamPiece::TimedOut => timed_out = true,
                StreamPiece::Failed(message) => return Err(Error::Other(message)),
            }
        }
        Ok(ExecResult {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            stdout_bytes: stdout,
            exit_code,
            timed_out,
        })
    }
}

enum StreamPiece {
    Out(Vec<u8>),
    Err(Vec<u8>),
    Sent(u64),
    Exit(i32),
    TimedOut,
    Failed(String),
}

/// A timeout or a missing status is not success. `None` means "do not emit Exit".
pub(crate) fn exit_to_report(status: Option<i32>, timed_out: bool) -> Option<i32> {
    if timed_out {
        None
    } else {
        status
    }
}

enum StreamNote {
    Exit(i32),
    Eof,
    Close,
    Gone,
}

/// `true` when this channel message is the end of the command.
/// OpenSSH sends EOF, then `exit-status`, then close. Stopping on EOF drops the
/// status, and a command that printed `status installed` is reported as a failure.
fn stream_note_ends(note: StreamNote, exit_code: &mut Option<i32>) -> bool {
    match note {
        StreamNote::Exit(code) => {
            *exit_code = Some(code);
            false
        }
        StreamNote::Eof => false,
        StreamNote::Close | StreamNote::Gone => true,
    }
}

async fn run_exec_stream(
    handle: &client::Handle<AcceptHandler>,
    command: &str,
    stdin: &[u8],
    close_stdin: bool,
    timeout: Duration,
    tx: std::sync::mpsc::Sender<StreamPiece>,
) -> bool {
    let channel = match handle.channel_open_session().await {
        Ok(channel) => channel,
        Err(err) => {
            let _ = tx.send(StreamPiece::Failed(format!(
                "could not open SSH channel: {err}"
            )));
            return false;
        }
    };
    if let Err(err) = channel.exec(true, command).await {
        let _ = tx.send(StreamPiece::Failed(format!("could not run command: {err}")));
        return false;
    }
    // The session handle is locked for this whole call, so nothing else can read window
    // updates. The channel has to be read on its own task or a multi-megabyte copy fills
    // the 2 MB window and the next write waits forever. That is the Update bar stopping
    // around 46% over Tailscale.
    let (mut reader, writer) = channel.split();
    let read_tx = tx.clone();
    let reading = tokio::spawn(async move {
        let mut exit_code = None;
        loop {
            let note = match reader.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    let _ = read_tx.send(StreamPiece::Out(data.to_vec()));
                    continue;
                }
                Some(ChannelMsg::ExtendedData { data, ext: _ }) => {
                    let _ = read_tx.send(StreamPiece::Err(data.to_vec()));
                    continue;
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    StreamNote::Exit(exit_status as i32)
                }
                Some(ChannelMsg::Eof) => StreamNote::Eof,
                Some(ChannelMsg::Close) => StreamNote::Close,
                None => StreamNote::Gone,
                _ => continue,
            };
            if stream_note_ends(note, &mut exit_code) {
                break;
            }
        }
        exit_code
    });
    let mut writer = writer.make_writer();
    let mut sent = 0usize;
    let started = std::time::Instant::now();
    while sent < stdin.len() {
        if started.elapsed() > timeout {
            let _ = tx.send(StreamPiece::TimedOut);
            reading.abort();
            return true;
        }
        let end = (sent + 32 * 1024).min(stdin.len());
        match tokio::time::timeout(Duration::from_secs(30), writer.write_all(&stdin[sent..end]))
            .await
        {
            Ok(Ok(())) => {
                sent = end;
                let _ = tx.send(StreamPiece::Sent(sent as u64));
            }
            Ok(Err(err)) => {
                let _ = tx.send(StreamPiece::Failed(format!(
                    "the copy stopped while sending the program: {err}"
                )));
                reading.abort();
                return true;
            }
            Err(_) => {
                let _ = tx.send(StreamPiece::Failed(
                    "the copy stopped while sending the program. The server stopped accepting it."
                        .into(),
                ));
                reading.abort();
                return true;
            }
        }
    }
    if close_stdin {
        let _ = tokio::time::timeout(Duration::from_secs(15), writer.shutdown()).await;
    }
    drop(writer);
    let (timed_out, status) = match tokio::time::timeout(timeout, reading).await {
        Ok(Ok(code)) => (false, code),
        Ok(Err(_)) => (false, None),
        Err(_) => (true, None),
    };
    if timed_out {
        let _ = tx.send(StreamPiece::TimedOut);
    }
    // Do not invent 0. A missing status stays missing so callers can fail it.
    if let Some(code) = exit_to_report(status, timed_out) {
        let _ = tx.send(StreamPiece::Exit(code));
    }
    true
}

pub struct LiveConnector;

impl SshConnector for LiveConnector {
    fn connect(
        &self,
        machine: &Machine,
        secret: Option<&str>,
    ) -> Result<(Box<dyn SshSession>, KnownHost)> {
        if super::identity::shared_host_key(&machine.host) {
            return connect_direct(&crate::state::app_data_dir(), machine);
        }
        let machine = machine.clone();
        let secret = secret.map(str::to_string);
        block_on(async move {
            let auth = ssh::auth_material(&machine, secret.as_deref())?;
            connect_live(&machine, auth).await
        })
    }
}

fn ssh_endpoint(machine: &Machine) -> Result<(String, String)> {
    let user = super::config::validate_user(&machine.user)?;
    let host = super::config::validate_host(&machine.host)?;
    Ok(super::config::ssh_login(&user, &host))
}

/// One connection to a host key that is not saved as trusted. Only `expected` is accepted,
/// and nothing is written to the app's known hosts.
pub fn connect_once(
    machine: &Machine,
    secret: Option<&str>,
    expected: &KnownHost,
) -> Result<Box<dyn SshSession>> {
    let public_key = raw_public_key(machine, expected)
        .ok_or_else(|| Error::Other(format!("could not read the host key for {}", machine.host)))?;
    let scratch = ScratchDir::new()?;
    ssh::upsert_openssh_host_key(&scratch.0, &machine.host, machine.port, &expected.key_type, &public_key)?;
    let known_path = ssh::ensure_openssh_known_hosts(&scratch.0)?;
    if super::identity::shared_host_key(&machine.host) {
        return Ok(Box::new(super::direct::connect(machine, &known_path)?));
    }
    let machine = machine.clone();
    let secret = secret.map(str::to_string);
    let expected = expected.clone();
    let (session, _) = block_on(async move {
        let auth = ssh::auth_material(&machine, secret.as_deref())?;
        open_live(&machine, auth, Some(expected), &known_path, &ONCE_OPTIONS).await
    })?;
    Ok(session)
}

/// A fresh connection that lends the host nothing from `~/.ssh/config`.
const ONCE_OPTIONS: [&str; 3] = ["ForwardAgent=no", "ForwardX11=no", "ControlPath=none"];

/// A private folder that goes away with this value.
struct ScratchDir(std::path::PathBuf);

impl ScratchDir {
    fn new() -> Result<Self> {
        let dir = std::env::temp_dir().join(format!("twanagent-ssh-{}", uuid::Uuid::new_v4().simple()));
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut std::fs::DirBuilder::new(), 0o700).create(&dir)?;
        #[cfg(not(unix))]
        std::fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The raw key through `ssh` itself, in one connection and the way `~/.ssh/config` routes it.
/// No login is attempted.
fn probed_public_key(machine: &Machine, expected: &KnownHost) -> Option<String> {
    let (user, host) = ssh_endpoint(machine).ok()?;
    let scratch = ScratchDir::new().ok()?;
    let path = scratch.0.join("seen");
    let mut args = ssh_probe_args(&user, &host, machine.port);
    for arg in &mut args {
        if arg == "UserKnownHostsFile=/dev/null" {
            *arg = format!("UserKnownHostsFile={}", ssh::openssh_config_token(&path.display().to_string()));
        }
    }
    std::process::Command::new("ssh")
        .hide_console_window()
        .args(&args)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = std::fs::read_to_string(&path).ok()?;
    ssh::matching_keyscan_key(&text, &expected.fingerprint, &expected.key_type)
}

/// The raw key for a trusted fingerprint. `ssh -v` only prints the fingerprint.
/// `ssh` goes first because it follows `~/.ssh/config`, which `ssh-keyscan` ignores.
/// Neither signs in, and a key with another fingerprint is never returned.
fn raw_public_key(machine: &Machine, expected: &KnownHost) -> Option<String> {
    if super::identity::shared_host_key(&machine.host) {
        let text = super::host_check::orb_known_hosts();
        return ssh::matching_keyscan_key(&text, &expected.fingerprint, &expected.key_type)
            .or_else(|| probed_public_key(machine, expected));
    }
    probed_public_key(machine, expected).or_else(|| keyscan_public_key(machine, expected))
}

fn trusted_key(data_dir: &Path, machine: &Machine) -> Option<KnownHost> {
    let known = ssh::KnownHosts::load(data_dir);
    known
        .find(&machine.host, machine.port)
        .filter(|row| known.stored_host_is_trusted(&row.host, row.port))
        .cloned()
}

/// OrbStack signs in with its own key, so the login chosen in the app is not used.
fn connect_direct(data_dir: &Path, machine: &Machine) -> Result<(Box<dyn SshSession>, KnownHost)> {
    let (_, ssh_host) = ssh_endpoint(machine)?;
    let refused = || Error::Other(friendly_ssh_error(&ssh_host, "host key verification failed"));
    let expected = trusted_key(data_dir, machine).ok_or_else(refused)?;
    pin_openssh_key(data_dir, machine, &expected)?;
    // `ssh` alone checks the key here, so an older pin must not stand in for this one.
    ssh::pinned_openssh_key(data_dir, &machine.host, machine.port, &expected).ok_or_else(refused)?;
    let known_path = ssh::ensure_openssh_known_hosts(data_dir)?;
    let session = super::direct::connect(machine, &known_path)?;
    Ok((Box::new(session), expected))
}

async fn connect_live(
    machine: &Machine,
    auth: AuthUse<'_>,
) -> Result<(Box<dyn SshSession>, KnownHost)> {
    let data_dir = crate::state::app_data_dir();
    let expected = trusted_key(&data_dir, machine);
    if let Some(expected) = &expected {
        // A mismatch is ignored so a changed key is not written over the pin.
        let _ = pin_openssh_key(&data_dir, machine, expected);
    }
    let known_path = ssh::ensure_openssh_known_hosts(&data_dir)?;
    open_live(machine, auth, expected, &known_path, &[]).await
}

async fn open_live(
    machine: &Machine,
    auth: AuthUse<'_>,
    expected: Option<KnownHost>,
    known_path: &Path,
    options: &[&str],
) -> Result<(Box<dyn SshSession>, KnownHost)> {
    let config = Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(60)),
        keepalive_interval: Some(Duration::from_secs(30)),
        ..client::Config::default()
    });
    let (ssh_user, ssh_host) = ssh_endpoint(machine)?;
    let presented_slot = Arc::new(Mutex::new(None));
    let alive = Arc::new(AtomicBool::new(true));
    let child = Arc::new(ChildSlot::default());
    let handler = AcceptHandler {
        presented: presented_slot.clone(),
        expected: expected.clone(),
    };
    // System ssh applies ~/.ssh/config, keys, and ProxyJump. A raw TCP connect does not.
    let mut handle = connect_with_system_ssh(
        config,
        ssh_transport_args(known_path, &machine.host, &ssh_user, &ssh_host, machine.port),
        &ssh_host,
        options,
        alive.clone(),
        child.clone(),
        handler,
    )
    .await?;
    let presented = presented_slot
        .lock()
        .await
        .clone()
        .ok_or_else(|| Error::Other("server did not present a host key".into()))?;
    if !ssh::presented_key_is_trusted(expected.as_ref(), &presented) {
        alive.store(false, Ordering::SeqCst);
        child.kill();
        return Err(Error::Other("host key is not trusted".into()));
    }
    authenticate(&mut handle, machine, &auth).await?;
    let host = KnownHost {
        host: machine.host.clone(),
        port: machine.port,
        key_type: presented.key_type,
        fingerprint: presented.fingerprint,
    };
    let banner = super::platform::banner_in(&child.greeting.lock().unwrap_or_else(|err| err.into_inner()));
    Ok((
        Box::new(LiveSession {
            handle: Arc::new(Mutex::new(handle)),
            channel: Arc::new(StdMutex::new(())),
            alive,
            child,
            host: super::platform::HostCache::new(banner, &machine.id),
        }),
        host,
    ))
}

fn ssh_transport_args(known_hosts: &Path, saved_host: &str, user: &str, host: &str, port: u16) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-W".into(),
        format!("{host}:{port}"),
        "-p".into(),
        port.to_string(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=8".into(),
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        format!(
            "UserKnownHostsFile={}",
            ssh::openssh_config_token(&known_hosts.display().to_string())
        ),
        "-o".into(),
        "GlobalKnownHostsFile=/dev/null".into(),
        "-o".into(),
        "UpdateHostKeys=no".into(),
    ];
    args.extend(ssh::host_key_alias_args(saved_host, port));
    args.extend(["--".to_string(), format!("{user}@{host}")]);
    args
}

/// Fingerprint only. No password, no agent key, and the key is not written anywhere.
fn ssh_probe_args(user: &str, host: &str, port: u16) -> Vec<String> {
    vec![
        "-v".into(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "PreferredAuthentications=none".into(),
        "-o".into(),
        "NumberOfPasswordPrompts=0".into(),
        "-o".into(),
        "StrictHostKeyChecking=no".into(),
        "-o".into(),
        "UserKnownHostsFile=/dev/null".into(),
        "-o".into(),
        "GlobalKnownHostsFile=/dev/null".into(),
        "-o".into(),
        "UpdateHostKeys=no".into(),
        "-o".into(),
        "ConnectTimeout=8".into(),
        "-p".into(),
        port.to_string(),
        "--".into(),
        format!("{user}@{host}"),
    ]
}

/// Fingerprint only. `PreferredAuthentications=none` sends no password and no agent key.
pub fn probe_host_key(machine: &Machine) -> Result<KnownHost> {
    let (ssh_user, ssh_host) = ssh_endpoint(machine)?;
    let args = ssh_probe_args(&ssh_user, &ssh_host, machine.port);
    let output = std::process::Command::new("ssh")
        .args(&args)
        .output()
        .map_err(|err| Error::Other(format!("could not start ssh: {err}")))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let Some((key_type, fingerprint)) = ssh::parse_server_host_key(&stderr) else {
        return Err(Error::Other(format!(
            "could not read the host key for {}",
            machine.host
        )));
    };
    Ok(KnownHost {
        host: machine.host.clone(),
        port: machine.port,
        key_type,
        fingerprint,
    })
}

/// Write the raw OpenSSH key for a fingerprint we already trust.
pub fn pin_openssh_key(data_dir: &Path, machine: &Machine, expected: &KnownHost) -> Result<()> {
    if ssh::pinned_openssh_key(data_dir, &machine.host, machine.port, expected).is_some() {
        return Ok(());
    }
    let Some(public_key) = raw_public_key(machine, expected) else {
        return Ok(());
    };
    ssh::upsert_openssh_host_key(
        data_dir,
        &machine.host,
        machine.port,
        &expected.key_type,
        &public_key,
    )
}

/// Fingerprints of every host key at an address. No login is attempted.
pub fn scan_host_keys(host: &str, port: u16) -> Vec<KnownHost> {
    let Ok(host) = super::config::validate_host(host) else {
        return Vec::new();
    };
    if host.starts_with('-') {
        return Vec::new();
    }
    let Ok(output) = std::process::Command::new("ssh-keyscan")
        .hide_console_window()
        .args(["-T", "3", "-p", &port.to_string(), "--", &host])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| {
            let mut parts = line.split_whitespace().skip(1);
            let key_type = parts.next()?;
            Some(KnownHost {
                host: host.clone(),
                port,
                key_type: key_type.to_string(),
                fingerprint: ssh::fingerprint_of_openssh_blob(parts.next()?)?,
            })
        })
        .collect()
}

/// The raw key straight from the address, only when its fingerprint matches the key
/// we already trust. ssh-keyscan does not use ProxyJump and does not authenticate.
fn keyscan_public_key(machine: &Machine, expected: &KnownHost) -> Option<String> {
    let host = super::config::validate_host(&machine.host).ok()?;
    if host.starts_with('-') {
        return None;
    }
    let output = std::process::Command::new("ssh-keyscan")
        .args(["-T", "5", "-p", &machine.port.to_string(), "--", &host])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    ssh::matching_keyscan_key(&text, &expected.fingerprint, &expected.key_type)
}

/// Use the system `ssh` as the transport so `~/.ssh/config`, keys, and the agent apply.
async fn connect_with_system_ssh(
    config: Arc<client::Config>,
    args: Vec<String>,
    host: &str,
    options: &[&str],
    alive: Arc<AtomicBool>,
    child_slot: Arc<ChildSlot>,
    handler: AcceptHandler,
) -> Result<client::Handle<AcceptHandler>> {
    let mut command = tokio::process::Command::new("ssh");
    command.hide_console_window();
    command
        .args(options.iter().flat_map(|option| ["-o", *option]))
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| Error::Other(format!("could not start ssh: {e}")))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| Error::Other("ssh did not provide a connection".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::Other("ssh did not provide a connection".into()))?;
    let stderr = child.stderr.take();
    {
        let mut slot = child_slot
            .child
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        *slot = Some(child);
    }
    let stream = SshProcess {
        child: child_slot.clone(),
        alive,
        read: stdout,
        write: stdin,
    };
    match client::connect_stream(config, stream, handler).await {
        Ok(handle) => Ok(handle),
        Err(err) => {
            child_slot.kill();
            let note = ssh_failure_note(stderr).await;
            let detail = match note {
                Some(line) => format!("{err}: {line}"),
                None => err.to_string(),
            };
            Err(Error::Other(friendly_ssh_error(host, &detail)))
        }
    }
}

async fn ssh_failure_note(stderr: Option<tokio::process::ChildStderr>) -> Option<String> {
    let mut stderr = stderr?;
    let mut buf = Vec::new();
    let _ = tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut buf).await;
    let text = String::from_utf8_lossy(&buf);
    text.lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
}

struct SshProcess {
    child: Arc<ChildSlot>,
    alive: Arc<AtomicBool>,
    read: tokio::process::ChildStdout,
    write: tokio::process::ChildStdin,
}

impl Drop for SshProcess {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        self.child.kill();
    }
}

impl tokio::io::AsyncRead for SshProcess {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut self.read).poll_read(cx, buf);
        let got = &buf.filled()[before..];
        if !got.is_empty() {
            let mut greeting = self.child.greeting.lock().unwrap_or_else(|err| err.into_inner());
            let room = 1024usize.saturating_sub(greeting.len());
            greeting.extend_from_slice(&got[..got.len().min(room)]);
        }
        polled
    }
}

impl tokio::io::AsyncWrite for SshProcess {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.write).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.write).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.write).poll_shutdown(cx)
    }
}

fn host_key_rejected(lower: &str) -> bool {
    lower.contains("host key")
        || lower.contains("known_hosts")
        || lower.contains("verification failed")
}

pub(super) fn friendly_ssh_error(host: &str, raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    // russh says "disconnected" when ssh exits. A host-key refusal is not the machine being off.
    if host_key_rejected(&lower) {
        return format!("The host key for {host} was not accepted.");
    }
    if ssh_down(&lower) {
        format!("{host} did not answer. It may be offline or on another network.")
    } else if lower.contains("permission denied") || lower.contains("auth") {
        format!("SSH rejected the login for {host}. Your existing key was tried.")
    } else {
        format!("could not connect to {host}: {raw}")
    }
}

fn ssh_down(lower: &str) -> bool {
    lower.contains("no route")
        || lower.contains("os error 65")
        || lower.contains("disconnected")
        || lower.contains("connection refused")
        || lower.contains("timed out")
        || lower.contains("network is unreachable")
        || lower.contains("did not answer")
}

/// The machine never completed an SSH login. Callers that only needed "is it up"
/// should report offline instead of failing the screen that is talking to another host.
pub fn host_did_not_answer(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if host_key_rejected(&lower) {
        return false;
    }
    ssh_down(&lower)
}

async fn authenticate(
    handle: &mut client::Handle<AcceptHandler>,
    machine: &Machine,
    auth: &AuthUse<'_>,
) -> Result<()> {
    let result = match auth {
        AuthUse::Password(password) => handle
            .authenticate_password(&machine.user, *password)
            .await
            .map_err(|e| Error::Other(format!("SSH login failed: {e}")))?,
        AuthUse::PrivateKey { path, passphrase } => {
            let key = if let Some(pass) = passphrase {
                decode_secret_key(&std::fs::read_to_string(path)?, Some(pass))
                    .map_err(|e| Error::Other(format!("could not read private key: {e}")))?
            } else {
                load_secret_key(path, None)
                    .map_err(|e| Error::Other(format!("could not read private key: {e}")))?
            };
            handle
                .authenticate_publickey(
                    &machine.user,
                    PrivateKeyWithHashAlg::new(Arc::new(key), None),
                )
                .await
                .map_err(|e| Error::Other(format!("SSH login failed: {e}")))?
        }
        AuthUse::Agent => {
            let key = default_private_key()?;
            handle
                .authenticate_publickey(
                    &machine.user,
                    PrivateKeyWithHashAlg::new(Arc::new(key), None),
                )
                .await
                .map_err(|e| Error::Other(format!("SSH login failed: {e}")))?
        }
    };
    match result {
        AuthResult::Success => Ok(()),
        AuthResult::Failure { .. } => Err(Error::Other("SSH login was rejected".into())),
    }
}

fn default_private_key() -> Result<russh::keys::PrivateKey> {
    let home = crate::workspace::paths::home_dir()
        .ok_or_else(|| Error::Other("home folder is unknown".into()))?;
    for name in ["id_ed25519", "id_rsa", "id_ecdsa"] {
        let path = home.join(".ssh").join(name);
        if path.is_file() {
            return load_secret_key(&path, None)
                .map_err(|e| Error::Other(format!("could not read {}: {e}", path.display())));
        }
    }
    Err(Error::Other(
        "No SSH key was found in ~/.ssh. Add one or type a password.".into(),
    ))
}

fn host_from_key(key: &russh::keys::PublicKey) -> KnownHost {
    // Hash the SSH wire blob (algorithm, then key), the same bytes OpenSSH fingerprints.
    let fingerprint = key.fingerprint(russh::keys::HashAlg::Sha256).to_string();
    KnownHost {
        host: String::new(),
        port: 0,
        key_type: key.algorithm().as_str().to_string(),
        fingerprint,
    }
}

fn ssh_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("twanagent-ssh")
            .build()
            .expect("ssh runtime")
    })
}

/// SSH sessions are background tasks. They have to live on a runtime that outlasts this call.
fn block_on<T: Send + 'static>(work: impl std::future::Future<Output = T> + Send + 'static) -> T {
    ssh_runtime().block_on(work)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_sha256_of_the_key_bytes() {
        let key = russh::keys::PrivateKey::random(
            &mut rand::rngs::OsRng,
            russh::keys::Algorithm::Ed25519,
        )
        .unwrap();
        let host = host_from_key(&key.public_key());
        assert!(host.fingerprint.starts_with("SHA256:"));
        assert!(!host.key_type.is_empty());
    }

    fn orb_machine(user: &str, host: &str) -> Machine {
        Machine {
            id: "m1".into(),
            name: host.into(),
            user: user.into(),
            host: host.into(),
            port: 22,
            auth: super::super::config::AuthMethod::Agent,
            key_path: None,
            secret_account: None,
            created_at: String::new(),
        }
    }

    #[test]
    fn an_untrusted_orbstack_machine_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let err = connect_direct(dir.path(), &orb_machine("dev", "devbox@orb")).err().unwrap();
        assert_eq!(err.to_string(), "The host key for orb was not accepted.");
    }

    /// `TWANAGENT_ORB_LOGIN=<user>@<machine>@orb cargo test --lib live_orbstack -- --ignored`
    #[test]
    #[ignore]
    fn live_orbstack() {
        let login = std::env::var("TWANAGENT_ORB_LOGIN").expect("TWANAGENT_ORB_LOGIN");
        let (user, host) = login.split_once('@').unwrap();
        let machine = orb_machine(user, host);
        let dir = tempfile::tempdir().unwrap();
        let presented = probe_host_key(&machine).unwrap();
        assert!(probed_public_key(&machine, &presented).is_some());

        // Trusted before, with no raw key pinned.
        let mut known = ssh::KnownHosts::default();
        known.accept(presented.clone());
        known.save(dir.path()).unwrap();
        let (session, seen) = connect_direct(dir.path(), &machine).unwrap();
        assert_eq!(seen, presented);
        assert!(crate::remote::commands::machine_reachable(host, 22));

        let ask = |command: &str, timeout_secs| ExecRequest { cwd: "/".into(), command: command.into(), timeout_secs };
        let made = session.exec_channel(&ask("hostname; id -un; exit 5", 10)).unwrap();
        let name = host.trim_end_matches("@orb");
        assert_eq!(made.stdout, format!("{name}\n{user}\n"));
        assert_eq!(made.exit_code, Some(5));
        let made = session.exec_channel(&ask(&crate::remote::agent_server::version_check_script(), 20)).unwrap();
        assert_eq!(made.exit_code, Some(0), "{}", made.stderr);
        let made = session.exec_channel(&ask(&crate::remote::identity::facts_script(), 15)).unwrap();
        assert_eq!(made.exit_code, Some(0), "{}", made.stderr);
        assert!(!crate::remote::identity::parse_facts(&made.stdout).os.is_empty());
        let body: Vec<u8> = (0..8_000_000u32).map(|n| (n % 251) as u8).collect();
        let made = session.exec_with_stdin(&ask("cat", 30), &body, &mut |_| {}).unwrap();
        assert!(made.stdout_bytes == body);
        assert!(session.exec_channel(&ask("sleep 5", 1)).unwrap().timed_out);
        assert!(connect_once(&machine, None, &presented).is_ok());

        let wrong = KnownHost { fingerprint: "SHA256:wrong".into(), ..presented };
        known.accept(wrong);
        known.save(dir.path()).unwrap();
        let err = connect_direct(dir.path(), &machine).err().unwrap();
        assert_eq!(err.to_string(), "The host key for orb was not accepted.");
    }

    #[test]
    fn a_dead_host_is_not_a_login_failure() {
        let message = friendly_ssh_error("100.68.3.112", "connect timed out");
        assert!(host_did_not_answer(&message));
        assert!(!host_did_not_answer(
            "SSH rejected the login for 100.127.137.60. Your existing key was tried."
        ));
    }

    #[test]
    fn a_host_key_refusal_is_not_an_offline_machine() {
        let message = friendly_ssh_error(
            "100.127.137.60",
            "Disconnected: Host key verification failed.",
        );
        assert!(!host_did_not_answer(&message));
        assert!(message.contains("host key"));
    }

    #[test]
    fn eof_before_exit_status_still_keeps_the_status() {
        let mut exit_code = None;
        let mut ended = false;
        for note in [StreamNote::Eof, StreamNote::Exit(0), StreamNote::Close] {
            if stream_note_ends(note, &mut exit_code) {
                ended = true;
                break;
            }
        }
        assert!(ended);
        assert_eq!(exit_code, Some(0));
    }

    #[test]
    fn the_ssh_transport_quotes_a_known_hosts_path_that_contains_a_space() {
        let path = std::path::Path::new(
            "/Users/twanluttik/Library/Application Support/app.twanagent.desktop-dev/ssh_known_hosts",
        );
        let args = ssh_transport_args(path, "100.127.137.60", "twanluttik", "100.127.137.60", 22);
        let file = args
            .iter()
            .find(|arg| arg.starts_with("UserKnownHostsFile="))
            .expect("known hosts option");
        assert_eq!(
            file,
            "UserKnownHostsFile=\"/Users/twanluttik/Library/Application Support/app.twanagent.desktop-dev/ssh_known_hosts\""
        );
    }
}
