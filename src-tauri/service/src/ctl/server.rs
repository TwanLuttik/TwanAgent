//! Install, pairing, keys, identity, and lifecycle ops.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, install, keepalive, prepare_data, sha256_hex, Ctx, Done, Op};
use crate::error::{Error, Result};
use crate::keys::{KeyFile, ProviderKeys};

pub(super) const OPS: &[Op] = &[
    Op { name: "hello", run: hello },
    Op { name: "status", run: status },
    Op { name: "install", run: install_op },
    Op { name: "pair", run: pair },
    Op { name: "forget", run: forget },
    Op { name: "keys.set", run: keys_set },
    Op { name: "keys.list", run: keys_list },
    Op { name: "identity", run: identity },
    Op { name: "start", run: start },
    Op { name: "stop", run: stop },
    Op { name: "restart", run: restart },
    Op { name: "sample", run: sample },
    Op { name: "storage", run: storage },
    Op { name: "call", run: call },
    Op { name: "forward", run: forward },
    Op { name: "selftest", run: selftest },
];

fn version() -> &'static str {
    crate::VERSION.trim_end_matches('\0')
}

fn os_name() -> &'static str {
    match std::env::consts::OS {
        "windows" => "Windows",
        "macos" => "Darwin",
        "linux" => "Linux",
        other => other,
    }
}

/// The machine's architecture, also when this is an x64 build emulated on arm64.
fn arch() -> &'static str {
    let arm = cfg!(windows)
        && std::env::var("PROCESSOR_IDENTIFIER").is_ok_and(|id| id.to_ascii_uppercase().contains("ARM"));
    if arm { "aarch64" } else { std::env::consts::ARCH }
}

fn hostname() -> String {
    sysinfo::System::host_name().unwrap_or_default()
}

fn hello(ctx: &Ctx, _: Value) -> Result<Done> {
    let ops: Vec<&str> = super::ops().map(|op| op.name).collect();
    Ok(Done {
        text: format!("twanagent-server {}\n", version()),
        data: json!({
            "ctl": super::wire::CTL_VERSION,
            "version": version(),
            "protocol": crate::PROTOCOL_VERSION,
            "ops": ops,
            "os": os_name(),
            "arch": arch(),
            "home": crate::slash_path(&ctx.home),
            "data": crate::slash_path(&ctx.data),
        }),
    })
}

fn token_file(data: &Path) -> PathBuf {
    data.join("auth-token")
}

pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
    let wrote = open.open(&tmp).and_then(|mut file| file.write_all(bytes));
    let moved = wrote.and_then(|_| fs::rename(&tmp, path));
    if moved.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    Ok(moved?)
}

fn named(keys: &ProviderKeys) -> [(&'static str, &str); 5] {
    [
        ("xai", keys.xai.trim()),
        ("anthropic", keys.anthropic.trim()),
        ("minimax", keys.minimax.trim()),
        ("openai", keys.openai.trim()),
        ("deepseek", keys.deepseek.trim()),
    ]
}

fn present(keys: &ProviderKeys) -> Vec<&'static str> {
    named(keys).into_iter().filter(|(_, v)| !v.is_empty()).map(|(k, _)| k).collect()
}

fn stored_keys(data: &Path) -> ProviderKeys {
    KeyFile::in_dir(data).load().unwrap_or_default()
}

fn valid_identity(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn read_identity(data: &Path) -> String {
    let id = fs::read_to_string(data.join("server-id")).unwrap_or_default().trim().to_string();
    if valid_identity(&id) { id } else { String::new() }
}

fn count_projects(home: &Path) -> usize {
    if home.as_os_str().is_empty() {
        return 0;
    }
    [home.join("projects"), home.join("twanagent").join("projects")]
        .iter()
        .flat_map(|root| fs::read_dir(root).into_iter().flatten().flatten())
        .filter(|entry| {
            !entry.file_name().to_string_lossy().starts_with('.')
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
        })
        .count()
}

/// The lines of the Unix version check followed by those of the facts script.
fn status(ctx: &Ctx, _: Value) -> Result<Done> {
    let data = &ctx.data;
    let exe = install::installed_exe(data);
    let installed = exe.is_file();
    let hashes: Vec<String> = KeyFile::in_dir(data)
        .auth_tokens()
        .iter()
        .map(|token| sha256_hex(token.as_bytes()))
        .collect();
    let id = read_identity(data);
    let pid = keepalive::running(data);
    let has_data = ["projects", "host.db", "provider-keys.json", "serve.pid", "server-id"]
        .iter()
        .any(|name| data.join(name).exists());
    let projects = count_projects(&ctx.home);
    let providers = present(&stored_keys(data));
    let host = hostname();

    let mut text = String::new();
    let mut line = |row: String| {
        text.push_str(&row);
        text.push('\n');
    };
    if installed {
        line(format!("status installed twanagent-server {}", version()));
        line(format!("protocol {}", crate::PROTOCOL_VERSION));
    } else {
        line("status missing".into());
    }
    if hashes.is_empty() {
        line("none".into());
    }
    hashes.iter().for_each(|hash| line(format!("hash {hash}")));
    line(format!("os {}", os_name()));
    line(format!("arch {}", arch()));
    line(format!("hostname {host}"));
    if !id.is_empty() {
        line(format!("identity {id}"));
    }
    line(format!("running {}", if pid.is_some() { "yes" } else { "no" }));
    if has_data {
        line("data yes".into());
    }
    line(format!("projects {projects}"));
    providers.iter().for_each(|name| line(format!("provider {name}")));
    Ok(Done {
        text,
        data: json!({
            "installed": installed,
            "version": version(),
            "protocol": crate::PROTOCOL_VERSION,
            "path": crate::slash_path(&exe),
            "token_hashes": hashes,
            "os": os_name(),
            "arch": arch(),
            "hostname": host,
            "identity": id,
            "running": pid.is_some(),
            "pid": pid,
            "keepalive": keepalive::mode(data),
            "has_data": has_data,
            "projects": projects,
            "providers": providers,
        }),
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct InstallArgs {
    version: String,
    sha256: String,
    /// Empty installs the program that is running this op.
    source: String,
}

fn install_op(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: InstallArgs = args(request)?;
    let source = if req.source.is_empty() { std::env::current_exe()? } else { PathBuf::from(req.source) };
    prepare_data(&ctx.data)?;
    let done = install::install(&ctx.data, &source, &req.version, &req.sha256, &install::Live(&ctx.data))?;
    Ok(Done {
        text: "installed\n".into(),
        data: json!({"version": done.version, "keepalive": done.keepalive}),
    })
}

#[derive(Deserialize)]
struct PairArgs {
    token: String,
    #[serde(default)]
    mode: String,
}

fn pair(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: PairArgs = args(request)?;
    let token = req.token.trim();
    if token.len() < 32 || token.len() > 512 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Other("agent token is invalid".into()));
    }
    let mut tokens = match req.mode.as_str() {
        "add" | "" => KeyFile::in_dir(&ctx.data).auth_tokens(),
        "replace" => Vec::new(),
        _ => return Err(Error::Other("agent token mode is invalid".into())),
    };
    if !tokens.iter().any(|have| have == token) {
        tokens.push(token.to_string());
    }
    prepare_data(&ctx.data)?;
    write_private(&token_file(&ctx.data), format!("{}\n", tokens.join("\n")).as_bytes())?;
    Ok(Done { text: "installed\n".into(), data: json!({"clients": tokens.len()}) })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ForgetArgs {
    /// Empty forgets every client.
    token: String,
}

fn forget(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: ForgetArgs = args(request)?;
    let file = token_file(&ctx.data);
    let mut left = Vec::new();
    if !req.token.trim().is_empty() {
        left = KeyFile::in_dir(&ctx.data).auth_tokens();
        left.retain(|have| !crate::keys::token_matches(have, &req.token));
    }
    if !left.is_empty() {
        write_private(&file, format!("{}\n", left.join("\n")).as_bytes())?;
    } else {
        // With every desktop signed out, no phone keeps access either.
        crate::mobile::server::wipe(&ctx.data)?;
        if file.exists() {
            fs::remove_file(&file)?;
        }
    }
    Ok(Done { text: "removed\n".into(), data: json!({"clients": left.len()}) })
}

#[derive(Deserialize)]
struct KeysArgs {
    keys: ProviderKeys,
    #[serde(default)]
    keep: bool,
}

fn keys_set(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: KeysArgs = args(request)?;
    let old = stored_keys(&ctx.data).trimmed();
    let mut fresh = req.keys.trimmed();
    let mut replaced = Vec::new();
    let before = named(&old);
    let slots = [&mut fresh.xai, &mut fresh.anthropic, &mut fresh.minimax, &mut fresh.openai, &mut fresh.deepseek];
    for ((name, was), now) in before.into_iter().zip(slots) {
        if was.is_empty() {
            continue;
        }
        if now.is_empty() {
            if req.keep {
                *now = was.to_string();
            }
        } else if now != was {
            replaced.push(name);
        }
    }
    prepare_data(&ctx.data)?;
    KeyFile::in_dir(&ctx.data).save(&fresh)?;
    let kept = present(&fresh);
    let mut text = "copied\n".to_string();
    replaced.iter().for_each(|name| text.push_str(&format!("replaced {name}\n")));
    kept.iter().for_each(|name| text.push_str(&format!("kept {name}\n")));
    Ok(Done { text, data: json!({"replaced": replaced, "kept": kept}) })
}

fn keys_list(ctx: &Ctx, _: Value) -> Result<Done> {
    let names = present(&crate::provider_keys_from_env(&stored_keys(&ctx.data)));
    Ok(Done {
        text: names.iter().map(|name| format!("{name}\n")).collect(),
        data: json!({"providers": names}),
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdentityArgs {
    fresh: String,
}

/// Keep the id already here. Otherwise store `fresh`.
fn identity(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: IdentityArgs = args(request)?;
    let mut id = read_identity(&ctx.data);
    if id.is_empty() && !req.fresh.is_empty() {
        if !valid_identity(&req.fresh) {
            return Err(Error::Other("server identity is invalid".into()));
        }
        prepare_data(&ctx.data)?;
        let file = ctx.data.join("server-id");
        let _ = fs::remove_file(&file);
        match fs::OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(mut made) => made.write_all(format!("{}\n", req.fresh).as_bytes())?,
            // Another desktop got there first.
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => return Err(err.into()),
        }
        id = read_identity(&ctx.data);
    }
    Ok(Done { text: format!("identity {id}\n"), data: json!({"identity": id}) })
}

fn start(ctx: &Ctx, _: Value) -> Result<Done> {
    let exe = install::installed_exe(&ctx.data);
    let how = keepalive::start(&ctx.data, &exe)?;
    Ok(Done { text: "running yes\n".into(), data: json!({"running": true, "keepalive": how}) })
}

fn stop(ctx: &Ctx, _: Value) -> Result<Done> {
    let was = keepalive::stop(&ctx.data)?;
    Ok(Done { text: "running no\n".into(), data: json!({"running": false, "stopped": was}) })
}

fn restart(ctx: &Ctx, request: Value) -> Result<Done> {
    keepalive::stop(&ctx.data)?;
    start(ctx, request)
}

fn sample(ctx: &Ctx, _: Value) -> Result<Done> {
    let at = if ctx.data.is_dir() { &ctx.data } else { &ctx.home };
    let now = crate::host::capture(at);
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0);
    Ok(Done {
        text: format!(
            "cpus={cpus}\nmem_total_kb={}\nmem_avail_kb={}\ndisk={} {}\ncpu_pct={}\n",
            now.mem_total / 1024,
            now.mem_total.saturating_sub(now.mem_used) / 1024,
            now.disk_total,
            now.disk_used,
            now.cpu_pct
        ),
        data: json!({"cpus": cpus, "sample": now}),
    })
}

fn walk(dir: &Path, total: &mut u64, chats: &mut u64) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            walk(&entry.path(), total, chats);
        } else if kind.is_file() {
            let len = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            *total += len;
            if entry.file_name() == "store.db" {
                *chats += len;
            }
        }
    }
}

fn storage(ctx: &Ctx, _: Value) -> Result<Done> {
    let (mut total, mut chats) = (0, 0);
    walk(&ctx.data, &mut total, &mut chats);
    Ok(Done {
        text: format!("{}\n{}\n", total.div_ceil(1024), chats.div_ceil(1024)),
        data: json!({"bytes": total, "conversation_bytes": chats}),
    })
}

/// One store frame, answered like `--call`. The token stays off the command line.
fn call(ctx: &Ctx, request: Value) -> Result<Done> {
    let keys = KeyFile::in_dir(&ctx.data);
    let frame = crate::answer_call(&ctx.data, &keys, &request)?;
    Ok(Done { text: String::new(), data: serde_json::to_value(frame)? })
}

/// One frame for the resident process, through its inbox.
fn forward(ctx: &Ctx, request: Value) -> Result<Done> {
    if keepalive::running(&ctx.data).is_none() {
        return Err(Error::Other("the server is not running".into()));
    }
    let reply = crate::inbox::send(&ctx.data, &crate::encode_frame(&request)?, Duration::from_secs(30))?;
    let (frame, _) = crate::decode_frame::<Value>(&reply)?;
    Ok(Done { text: String::new(), data: frame })
}

/// Runs two fixed commands the way a turn does. It takes no command from the caller.
fn selftest(_: &Ctx, _: Value) -> Result<Done> {
    let dir = std::env::temp_dir().join(format!("twanagent-selftest-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir)?;
    let slow = if cfg!(windows) { "ping -n 30 127.0.0.1 >nul" } else { "sleep 30" };
    let ran = crate::files::run_command(&dir, "echo twanagent-ok");
    let late = crate::files::run_command_within(&dir, slow, Duration::from_secs(1));
    let _ = fs::remove_dir_all(&dir);
    let (ran, late) = (ran?, late?);
    if ran.trim() != "twanagent-ok" || !late.contains("timed out") {
        return Err(Error::Other(format!("run_command check failed: {ran} / {late}")));
    }
    Ok(Done { text: "selftest ok\n".into(), data: json!({"output": ran.trim(), "timeout": late}) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(ctx: &Ctx, op: &str, request: Value) -> super::super::wire::Reply {
        super::super::dispatch(ctx, op, request)
    }

    fn ctx(root: &Path) -> Ctx {
        Ctx { data: root.join(".twanagent"), home: root.into() }
    }

    #[test]
    fn pairing_adds_replaces_and_forgets_without_echoing() {
        let root = tempfile::tempdir().unwrap();
        let ctx = ctx(root.path());
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        assert!(run(&ctx, "pair", json!({"token": a, "mode": "add"})).ok);
        assert_eq!(run(&ctx, "pair", json!({"token": b, "mode": "add"})).data["clients"], 2);
        assert_eq!(run(&ctx, "pair", json!({"token": b})).data["clients"], 2);
        let seen = run(&ctx, "status", json!({}));
        assert!(seen.text.contains(&format!("hash {}", sha256_hex(a.as_bytes()))));
        assert!(!serde_json::to_string(&seen).unwrap().contains(&a));
        let mobile = ctx.data.join(crate::mobile::server::FILE);
        fs::write(&mobile, "{}").unwrap();
        assert_eq!(run(&ctx, "forget", json!({"token": a})).data["clients"], 1);
        assert!(mobile.exists());
        assert_eq!(run(&ctx, "pair", json!({"token": a, "mode": "replace"})).data["clients"], 1);
        assert_eq!(KeyFile::in_dir(&ctx.data).auth_tokens(), [a]);
        assert_eq!(run(&ctx, "forget", Value::Null).text, "removed\n");
        assert!(!token_file(&ctx.data).exists() && !mobile.exists());
        let bad = run(&ctx, "pair", json!({"token": 12345678}));
        assert_eq!(bad.code, "bad_request");
        assert!(!bad.error.contains("12345678"));
        assert_eq!(run(&ctx, "nope", json!({})).code, "unknown_op");
    }

    #[test]
    fn keys_merge_and_stay_private() {
        let root = tempfile::tempdir().unwrap();
        let ctx = ctx(root.path());
        assert!(run(&ctx, "keys.set", json!({"keys": {"xai": "one-secret", "openai": "two-secret"}})).ok);
        let again = run(&ctx, "keys.set", json!({"keys": {"xai": "three-secret"}, "keep": true}));
        assert_eq!(again.text, "copied\nreplaced xai\nkept xai\nkept openai\n");
        assert!(!serde_json::to_string(&again).unwrap().contains("secret"));
        assert!(run(&ctx, "keys.list", json!({})).text.contains("openai"));
        let last = run(&ctx, "keys.set", json!({"keys": {"xai": "three-secret"}}));
        assert_eq!(last.text, "copied\nkept xai\n");
    }

    #[test]
    fn the_first_identity_wins() {
        let root = tempfile::tempdir().unwrap();
        let ctx = ctx(root.path());
        let first = "0".repeat(32);
        assert_eq!(run(&ctx, "identity", json!({"fresh": first})).data["identity"], first);
        assert_eq!(run(&ctx, "identity", json!({"fresh": "1".repeat(32)})).data["identity"], first);
        fs::create_dir_all(root.path().join("projects").join("app")).unwrap();
        let seen = run(&ctx, "status", json!({}));
        assert!(seen.text.starts_with("status missing\nnone\n"));
        assert!(seen.text.contains("projects 1\n") && seen.text.contains("data yes\n"));
    }

    #[test]
    fn call_needs_the_token() {
        let root = tempfile::tempdir().unwrap();
        let ctx = ctx(root.path());
        let token = "c".repeat(64);
        run(&ctx, "pair", json!({"token": token}));
        let project = root.path().join("app").to_string_lossy().into_owned();
        let ask = |token: &str| json!({"project": project, "token": token, "frame": {"type": "list_conversations"}});
        assert!(!run(&ctx, "call", ask("nope")).ok);
        assert_eq!(run(&ctx, "call", ask(&token)).data["type"], "conversations");
        assert!(run(&ctx, "storage", json!({})).data["conversation_bytes"].as_u64().unwrap() > 0);
    }
}
