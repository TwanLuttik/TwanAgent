//! Commands run straight through the system `ssh`, for OrbStack.
//!
//! OrbStack picks the machine and signs in through `~/.orbstack/ssh/config`. A second SSH
//! connection inside a tunnel would lose both, so each command is one `ssh` call.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use super::client::friendly_ssh_error;
use super::config::Machine;
use super::ssh::{self, ExecRequest, ExecResult, SshSession};
use crate::error::{Error, Result};
use crate::process::WindowlessCommand;

pub struct DirectSession {
    host: String,
    args: Vec<String>,
    alive: AtomicBool,
}

/// `known_hosts` must hold exactly the trusted key for this machine. `ssh` is the only check.
pub fn connect(machine: &Machine, known_hosts: &Path) -> Result<DirectSession> {
    let user = super::config::validate_user(&machine.user)?;
    let host = super::config::validate_host(&machine.host)?;
    let (ssh_user, ssh_host) = super::config::ssh_login(&user, &host);
    if ssh::host_key_alias_args(&machine.host, machine.port).is_empty() {
        return Err(Error::Other("SSH host is invalid".into()));
    }
    let session = DirectSession {
        args: direct_args(known_hosts, &machine.host, machine.port, &ssh_user, &ssh_host),
        host: ssh_host,
        alive: AtomicBool::new(true),
    };
    let made = run_process(session.command("true"), &[], Duration::from_secs(20), &mut |_| {})?;
    if ssh::command_succeeded(made.exit_code, made.timed_out) {
        return Ok(session);
    }
    let last = made.stderr.lines().rev().map(str::trim).find(|line| !line.is_empty());
    Err(Error::Other(match last {
        _ if made.timed_out => friendly_ssh_error(&session.host, "connect timed out"),
        Some(line) => friendly_ssh_error(&session.host, line),
        // OrbStack exits with 1 and says nothing when the machine or the user does not exist.
        None => {
            let name = super::machine_card::orb_name(&host).unwrap_or(&host);
            format!("OrbStack could not sign in to {name} as {user}. Check the machine name and the user.")
        }
    }))
}

fn direct_args(known_hosts: &Path, host: &str, port: u16, ssh_user: &str, ssh_host: &str) -> Vec<String> {
    let mut args: Vec<String> = vec!["-T".into(), "-p".into(), port.to_string()];
    args.extend(ssh::strict_host_key_args(known_hosts, host, port));
    for option in [
        "ConnectTimeout=8",
        "ServerAliveInterval=30",
        "ServerAliveCountMax=2",
        "LogLevel=ERROR",
        // Nothing but the pinned file may vouch for the key, and no shared connection may skip the check.
        "VerifyHostKeyDNS=no",
        "ControlPath=none",
        "ForwardAgent=no",
        "ForwardX11=no",
        "ClearAllForwardings=yes",
    ] {
        args.extend(["-o".to_string(), option.to_string()]);
    }
    args.extend(["--".to_string(), format!("{ssh_user}@{ssh_host}")]);
    args
}

impl DirectSession {
    fn command(&self, script: &str) -> Command {
        let mut command = Command::new("ssh");
        command.hide_console_window().args(&self.args).arg(script);
        command
    }
}

impl SshSession for DirectSession {
    fn exec_channel(&self, request: &ExecRequest) -> Result<ExecResult> {
        self.exec_with_stdin(request, &[], &mut |_| {})
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn exec_with_stdin(
        &self,
        request: &ExecRequest,
        stdin: &[u8],
        on_sent: &mut dyn FnMut(u64),
    ) -> Result<ExecResult> {
        let script = ssh::remote_shell_command(&request.cwd, &request.command)?;
        let timeout = Duration::from_secs(request.timeout_secs.max(1));
        let made = run_process(self.command(&script), stdin, timeout, on_sent)?;
        if let Some(line) = transport_failure(&made) {
            self.alive.store(false, Ordering::SeqCst);
            return Err(Error::Other(friendly_ssh_error(&self.host, line)));
        }
        Ok(made)
    }
}

/// `ssh` exits with 255 when the connection itself failed. A remote command may use 255 too.
fn transport_failure(made: &ExecResult) -> Option<&str> {
    if made.exit_code != Some(255) {
        return None;
    }
    let line = made.stderr.lines().rev().map(str::trim).find(|line| !line.is_empty())?;
    let lower = line.to_ascii_lowercase();
    let ours = [
        "host key verification failed",
        "kex_exchange_identification",
        "ssh_dispatch_run_fatal",
        "client_loop:",
        "connection closed by",
        "connection reset by",
        "closed by remote host",
        "ssh: connect to host",
        "received disconnect from",
        "ssh: could not resolve",
    ]
    .iter()
    .any(|sign| lower.contains(sign))
        || lower.contains("permission denied (")
        || (lower.starts_with("timeout, server") && lower.contains("not responding"));
    ours.then_some(line)
}

enum Piece {
    Out(Vec<u8>),
    Err(Vec<u8>),
    Sent(u64),
    SendFailed,
    Done,
}

fn drain(mut pipe: impl Read + Send + 'static, tx: Sender<Piece>, wrap: fn(Vec<u8>) -> Piece) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(wrap(buf[..n].to_vec())).is_err() {
                        return;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        let _ = tx.send(Piece::Done);
    });
}

fn run_process(
    mut command: Command,
    stdin: &[u8],
    timeout: Duration,
    on_sent: &mut dyn FnMut(u64),
) -> Result<ExecResult> {
    let deadline = Instant::now() + timeout;
    let mut child = command
        .stdin(if stdin.is_empty() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| Error::Other(format!("could not start ssh: {err}")))?;
    let (tx, rx) = mpsc::channel();
    let mut open = 0;
    if let Some(pipe) = child.stdout.take() {
        drain(pipe, tx.clone(), Piece::Out);
        open += 1;
    }
    if let Some(pipe) = child.stderr.take() {
        drain(pipe, tx.clone(), Piece::Err);
        open += 1;
    }
    if let Some(mut pipe) = child.stdin.take() {
        let body = stdin.to_vec();
        let tx = tx.clone();
        open += 1;
        std::thread::spawn(move || {
            let mut sent = 0u64;
            for chunk in body.chunks(32 * 1024) {
                if pipe.write_all(chunk).is_err() {
                    let _ = tx.send(Piece::SendFailed);
                    break;
                }
                sent += chunk.len() as u64;
                let _ = tx.send(Piece::Sent(sent));
            }
            drop(pipe);
            let _ = tx.send(Piece::Done);
        });
    }
    drop(tx);

    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let (mut timed_out, mut send_failed) = (false, false);
    while open > 0 {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            timed_out = true;
            break;
        }
        match rx.recv_timeout(left) {
            Ok(Piece::Out(chunk)) => stdout.extend(chunk),
            Ok(Piece::Err(chunk)) => stderr.extend(chunk),
            Ok(Piece::Sent(bytes)) => on_sent(bytes),
            Ok(Piece::SendFailed) => send_failed = true,
            Ok(Piece::Done) => open -= 1,
            Err(RecvTimeoutError::Timeout) => {
                timed_out = true;
                break;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    let mut exit_code = None;
    while !timed_out {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) => timed_out = true,
            Err(_) => break,
        }
    }
    if timed_out {
        let _ = child.kill();
        let _ = child.wait();
    } else if send_failed && exit_code == Some(0) {
        // A command that failed early explains itself. One that claims success did not take the data.
        return Err(Error::Other("the copy stopped while sending the program".into()));
    }
    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        stdout_bytes: stdout,
        exit_code,
        timed_out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_goes_to_the_named_machine_and_checks_its_pin() {
        let args = direct_args(Path::new("/data/ssh_known_hosts"), "devbox@orb", 22, "dev@devbox", "orb");
        for want in ["StrictHostKeyChecking=yes", "BatchMode=yes", "HostKeyAlias=devbox@orb", "ControlPath=none"] {
            assert!(args.iter().any(|arg| arg == want), "{want}");
        }
        assert!(!args.iter().any(|arg| arg == "-W"));
        assert_eq!(args[args.len() - 2..], ["--", "dev@devbox@orb"]);
    }

    #[test]
    fn only_an_ssh_failure_counts_as_a_lost_connection() {
        let made = |code, stderr: &str| ExecResult {
            stdout: String::new(),
            stderr: stderr.into(),
            stdout_bytes: Vec::new(),
            exit_code: Some(code),
            timed_out: false,
        };
        assert!(transport_failure(&made(255, "Host key verification failed.\r\n")).is_some());
        assert!(transport_failure(&made(255, "dev@devbox@orb: Permission denied (publickey).")).is_some());
        assert!(transport_failure(&made(255, "error: script failed")).is_none());
        assert!(transport_failure(&made(1, "Connection closed by 127.0.0.1")).is_none());
    }

    #[cfg(unix)]
    fn sh(script: &str) -> Command {
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        command
    }

    #[cfg(unix)]
    #[test]
    fn output_status_and_stdin_come_through() {
        let made = run_process(sh("cat; echo hi; echo no >&2; exit 7"), &[], Duration::from_secs(10), &mut |_| {}).unwrap();
        assert_eq!((made.stdout.as_str(), made.stderr.as_str(), made.exit_code), ("hi\n", "no\n", Some(7)));

        let body: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
        let mut sent = 0;
        let made = run_process(sh("cat"), &body, Duration::from_secs(20), &mut |n| sent = n).unwrap();
        assert!(made.stdout_bytes == body);
        assert_eq!(sent, body.len() as u64);

        let made = run_process(sh("echo refused >&2; exit 3"), &body, Duration::from_secs(10), &mut |_| {}).unwrap();
        assert_eq!((made.stderr.as_str(), made.exit_code), ("refused\n", Some(3)));
        assert!(run_process(sh("exit 0"), &body, Duration::from_secs(10), &mut |_| {}).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_command_times_out_with_what_it_printed() {
        let started = Instant::now();
        let made = run_process(sh("echo early; exec sleep 30"), &[], Duration::from_millis(500), &mut |_| {}).unwrap();
        assert!(made.timed_out);
        assert_eq!(made.exit_code, None);
        assert_eq!(made.stdout, "early\n");
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
