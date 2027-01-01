//! `twanagent-server ctl <op> [--data <dir>]`: manage an install without a shell script.
//!
//! The desktop uses this on Windows hosts. See `wire` for the framing.
//! To add ops, write a module with an `OPS` table and list it in `GROUPS`. Name new ops
//! `<area>.<verb>`, such as `fs.list` or `git.status`. `hello` reports every op this build has.

mod caps;
mod fs;
mod github;
mod install;
mod keepalive;
pub(crate) mod run;
mod server;
pub mod wire;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::error::{Error, Result};
use wire::Reply;

/// Keeps the mark in the linked program.
#[used]
static MARK: [u8; wire::CTL_MARK.len()] = {
    let mut out = [0u8; wire::CTL_MARK.len()];
    let mut i = 0;
    while i < out.len() {
        out[i] = wire::CTL_MARK.as_bytes()[i];
        i += 1;
    }
    out
};

pub(crate) struct Ctx {
    pub data: PathBuf,
    pub home: PathBuf,
}

#[derive(Default)]
pub(crate) struct Done {
    pub text: String,
    pub data: Value,
}

pub(crate) struct Op {
    pub name: &'static str,
    pub run: fn(&Ctx, Value) -> Result<Done>,
}

const GROUPS: &[&[Op]] = &[server::OPS, fs::OPS, run::OPS, caps::OPS, github::OPS];

pub(crate) use server::write_private;

/// True when the server was stopped on purpose and the scheduled task should not start it.
pub fn keepalive_held(data: &Path) -> bool {
    keepalive::held(data)
}

fn ops() -> impl Iterator<Item = &'static Op> {
    GROUPS.iter().flat_map(|group| group.iter())
}

/// Read an op's arguments. The error leaves out the values, which may be secrets.
pub(crate) fn args<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| Error::Other(BAD_ARGS.into()))
}

const BAD_ARGS: &str = "ctl arguments are invalid";

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Full control for the user and SYSTEM, inherited by everything inside, cut off from the parent.
#[cfg(any(windows, test))]
pub(crate) fn private_sddl(sid: &str) -> String {
    format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)")
}

/// Create the data folder and close it to other users.
pub fn prepare_data(data: &Path) -> Result<()> {
    std::fs::create_dir_all(data)?;
    #[cfg(windows)]
    crate::win::protect_dir(data)
        .map_err(|err| Error::Other(format!("could not protect the data folder: {err}")))?;
    crate::private_dir(data);
    Ok(())
}

pub fn default_data() -> Result<PathBuf> {
    crate::paths::home_dir()
        .map(|home| home.join(".twanagent"))
        .ok_or_else(|| Error::Other("could not find the home folder".into()))
}

fn failed(code: &str, error: impl ToString) -> Reply {
    Reply { ok: false, error: error.to_string(), code: code.into(), ..Reply::default() }
}

fn dispatch(ctx: &Ctx, name: &str, request: Value) -> Reply {
    let Some(op) = ops().find(|op| op.name == name) else {
        return failed("unknown_op", format!("this twanagent-server has no ctl op {name}"));
    };
    let request = if request.is_null() { json!({}) } else { request };
    match (op.run)(ctx, request) {
        Ok(done) => Reply { ok: true, text: done.text, data: done.data, ..Reply::default() },
        Err(Error::NotFound(why)) => failed("not_found", why),
        Err(Error::Other(why)) if why == BAD_ARGS => failed("bad_request", why),
        Err(err) => failed("failed", err),
    }
}

/// Answer one request held in memory. The desktop's tests use this against the real ops.
pub fn answer(data: &Path, home: &Path, name: &str, request: Value) -> Reply {
    dispatch(&Ctx { data: data.into(), home: home.into() }, name, request)
}

/// Entry for the arguments after `ctl`. Returns the exit code.
pub fn main(mut argv: impl Iterator<Item = String>) -> u8 {
    std::hint::black_box(&MARK);
    let reply = (|| {
        let name = argv.next().unwrap_or_default();
        let mut data = None;
        while let Some(arg) = argv.next() {
            match arg.as_str() {
                "--data" => data = argv.next().map(|raw| crate::paths::expand_home(&raw)),
                _ => return failed("bad_request", "usage: twanagent-server ctl <op> [--data <dir>]"),
            }
        }
        // Read first, so a sender is never left writing into a closed pipe.
        let request = match wire::read_request(&mut std::io::stdin().lock()) {
            Ok(request) => request,
            Err(err) => return failed("bad_request", err),
        };
        let data = match data.map(Ok).unwrap_or_else(default_data) {
            Ok(data) => std::path::absolute(&data).unwrap_or(data),
            Err(err) => return failed("failed", err),
        };
        let home = crate::paths::home_dir().unwrap_or_default();
        crate::github::serve_from(&data);
        dispatch(&Ctx { data, home }, &name, request)
    })();
    let bytes = wire::encode_reply(&reply)
        .or_else(|err| wire::encode_reply(&failed("failed", err)))
        .unwrap_or_default();
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(&bytes);
    let _ = out.flush();
    u8::from(!reply.ok)
}

/// Run a helper with no input and a time limit. Returns stdout, or stderr as the error.
fn run_quiet(mut cmd: Command, limit: Duration) -> Result<String> {
    use std::io::Read;
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::win::CREATE_NO_WINDOW);
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let drain = |mut pipe: Box<dyn Read + Send>| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            let _ = tx.send(String::from_utf8_lossy(&bytes).into_owned());
        });
        rx
    };
    let out = child.stdout.take().map(|p| drain(Box::new(p)));
    let err = child.stderr.take().map(|p| drain(Box::new(p)));
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if started.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::Other("a helper program timed out".into()));
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    let take = |rx: Option<std::sync::mpsc::Receiver<String>>| {
        rx.and_then(|rx| rx.recv_timeout(Duration::from_secs(2)).ok()).unwrap_or_default()
    };
    let (out, err) = (take(out), take(err));
    if status.success() {
        return Ok(out);
    }
    let why: String = if err.trim().is_empty() { out } else { err }.trim().chars().take(300).collect();
    Err(Error::Other(if why.is_empty() { format!("exited with {status}") } else { why }))
}

#[cfg(test)]
mod tests {
    #[test]
    fn op_names_are_unique_and_shell_safe() {
        let mut seen = std::collections::HashSet::new();
        for op in super::ops() {
            assert!(seen.insert(op.name), "{}", op.name);
            assert!(op.name.bytes().all(|b| b.is_ascii_lowercase() || b == b'.' || b == b'_'));
        }
        assert_eq!(super::private_sddl("S-1-5-21-1"), "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)");
    }
}
