//! A TwanAgent server is an SSH login plus an installed `twanagent-server` and a shared token.
//! The token is stored beside the server row so a reload still shows Paired. It is not sent to the UI.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::config::{validate_host, validate_name, validate_port, validate_user};
use crate::error::{Error, Result};

pub const TOKEN_PREFIX: &str = "agent-token:";
pub const BINARY_PATH: &str = "$HOME/.twanagent/bin/twanagent-server";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInstallStatus {
    pub installed: bool,
    pub version: String,
    pub path: String,
    /// SSH port answered. False when the machine is off or unreachable, before any program check.
    pub online: bool,
    /// This Mac has a newer `twanagent-server` than the one on that machine.
    #[serde(default)]
    pub update: bool,
    /// The version this Mac would copy. Empty when no newer build is ready.
    #[serde(default)]
    pub available: String,
    /// `~/.twanagent/auth-token` is a pairing token. The token itself stays on the machine.
    #[serde(default)]
    pub paired: bool,
    /// SHA-256 of each token on the machine. Empty when the file is missing. Never the token.
    #[serde(default)]
    pub token_hashes: Vec<String>,
    /// The protocol baked into the binary. 0 when this build does not carry the mark.
    #[serde(default)]
    pub protocol: u32,
    /// The protocol this desktop speaks. The row is behind when `protocol` is lower and not 0.
    #[serde(default = "desktop_protocol")]
    pub desktop_protocol: u32,
}

fn desktop_protocol() -> u32 {
    twanagent_service::PROTOCOL_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentServer {
    pub id: String,
    pub name: String,
    pub user: String,
    pub host: String,
    pub port: u16,
    pub machine_id: Option<String>,
    pub installed_at: String,
    /// True when this client has a token for the server. The token itself is never sent to the UI.
    pub paired: bool,
}

#[derive(Debug, Clone)]
pub struct NewAgentServer {
    pub name: String,
    pub user: String,
    pub host: String,
    pub port: u16,
    pub machine_id: Option<String>,
}

pub fn token_account(server_id: &str) -> String {
    format!("{TOKEN_PREFIX}{server_id}")
}

/// True when the login keychain holds this server's pairing token.
/// Tests skip the keychain so a missing column does not prompt.
fn keychain_has_pairing_token(server_id: &str) -> bool {
    if cfg!(test) {
        return false;
    }
    crate::secrets::get_agent_token(server_id).is_some_and(|token| valid_token(&token))
}

/// 32 random bytes, hex. Long enough that a guess is not the threat. SSH still has to land the install.
pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("token entropy");
    hex::encode(bytes)
}

/// Ask the remote machine which binary it can run before the copy starts.
pub fn target_probe_script() -> String {
    "uname -m; uname -s".into()
}

/// The version string baked into a built `twanagent-server`, or empty when it cannot be read.
/// The binary also contains "twanagent-server live", which is not a version. A digit has to follow.
pub fn binary_version(bytes: &[u8]) -> String {
    let marker = b"twanagent-server ";
    let mut from = 0;
    while let Some(at) = bytes[from..]
        .windows(marker.len())
        .position(|window| window == marker)
    {
        let start = from + at + marker.len();
        let rest = &bytes[start..];
        let end = rest
            .iter()
            .position(|byte| !(byte.is_ascii_alphanumeric() || *byte == b'.' || *byte == b'-'))
            .unwrap_or(rest.len());
        let text = String::from_utf8_lossy(&rest[..end])
            .trim_matches('-')
            .trim()
            .to_string();
        if text.starts_with(|ch: char| ch.is_ascii_digit()) {
            return text;
        }
        from = start;
        if from >= bytes.len() {
            break;
        }
    }
    String::new()
}

/// The server build a Linux machine with this `uname -m` runs.
pub fn linux_triple(arch: &str) -> Option<&'static str> {
    match arch.trim() {
        "aarch64" | "arm64" => Some("aarch64-unknown-linux-gnu"),
        "x86_64" | "amd64" => Some("x86_64-unknown-linux-gnu"),
        _ => None,
    }
}

/// Pick the server binary that matches `uname`. On Linux arm64 and x86_64 are supported.
pub fn binary_for_target(arch: &str, os: &str) -> Result<std::path::PathBuf> {
    let os = os.trim().to_ascii_lowercase();
    let arch = arch.trim();
    if os.contains("darwin") || os == "macos" {
        let found = newest_binary(&[
            candidate_path(&["target", "debug", "twanagent-server"]),
            candidate_path(&["target", "release", "twanagent-server"]),
        ]);
        if let Some(path) = found {
            return Ok(path);
        }
        return Err(Error::Other(
            "twanagent-server is not built on this Mac yet. Build it, then install.".into(),
        ));
    }
    if os.contains("windows") || os.contains("mingw") || os.contains("msys") {
        if matches!(arch.to_ascii_lowercase().as_str(), "aarch64" | "arm64") {
            let triple = "aarch64-pc-windows-msvc";
            let native = newest_ctl_binary(&[
                candidate_path(&["target", triple, "release", "twanagent-server.exe"]),
                candidate_path(&["service", "target", triple, "release", "twanagent-server.exe"]),
            ]);
            // Without a native build, Windows 11 on arm64 runs the x64 one.
            if let Some(path) = native {
                return Ok(path);
            }
        }
        let found = newest_ctl_binary(&[
            candidate_path(&["target", "release", "twanagent-server.exe"]),
            candidate_path(&[
                "target",
                "x86_64-pc-windows-msvc",
                "release",
                "twanagent-server.exe",
            ]),
            candidate_path(&["service", "target", "release", "twanagent-server.exe"]),
            candidate_path(&[
                "service",
                "target",
                "x86_64-pc-windows-msvc",
                "release",
                "twanagent-server.exe",
            ]),
            candidate_path(&["target", "debug", "twanagent-server.exe"]),
        ]);
        if let Some(path) = found {
            return Ok(path);
        }
        return Err(Error::Other(
            "twanagent-server is not built for Windows yet. Build it, then install.".into(),
        ));
    }
    if os.contains("linux") {
        let Some(triple) = linux_triple(arch) else {
            return Err(Error::Other(format!(
                "this machine is Linux {arch}. Install supports arm64 and x86_64 on Linux."
            )));
        };
        // Cargo only honours `target-dir` from the workspace root. A build that missed that
        // config wrote the binary under the service crate instead, so check both.
        let found = newest_binary(&[
            candidate_path(&["target", triple, "release", "twanagent-server"]),
            candidate_path(&["service", "target", triple, "release", "twanagent-server"]),
            candidate_path(&["target", triple, "debug", "twanagent-server"]),
            candidate_path(&["service", "target", triple, "debug", "twanagent-server"]),
        ]);
        return found.ok_or_else(|| {
            Error::Other(format!(
                "the Linux server program is not built yet. Build twanagent-server for {triple}, then install."
            ))
        });
    }
    Err(Error::Other(format!(
        "this machine is {os} {arch}. Install supports macOS, Windows, and Linux."
    )))
}

fn candidate_path(parts: &[&str]) -> std::path::PathBuf {
    parts.iter().fold(
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        |path, part| path.join(part),
    )
}

/// Prefer the highest baked version, then the newest file. A release build of the current
/// version must beat an older one left behind in the other target folder.
fn newest_binary(paths: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let mut found: Vec<&std::path::PathBuf> = paths.iter().filter(|path| path.is_file()).collect();
    found.sort_by(|left, right| binary_rank(right).cmp(&binary_rank(left)));
    found.first().map(|path| (*path).clone())
}

/// Windows hosts need `ctl`, so a build without it is passed over.
fn newest_ctl_binary(paths: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let usable: Vec<std::path::PathBuf> = paths
        .iter()
        .filter(|path| std::fs::read(path).is_ok_and(|bytes| twanagent_service::ctl::wire::mark_in(&bytes).is_some()))
        .cloned()
        .collect();
    newest_binary(&usable)
}

#[cfg(test)]
#[test]
fn windows_builds_without_ctl_are_passed_over() {
    let dir = tempfile::tempdir().unwrap();
    let (old, new) = (dir.path().join("old.exe"), dir.path().join("new.exe"));
    std::fs::write(&old, "twanagent-server 9.0.0\0").unwrap();
    std::fs::write(&new, format!("twanagent-server 1.0.0\0{}", twanagent_service::ctl::wire::CTL_MARK)).unwrap();
    assert_eq!(newest_ctl_binary(&[old.clone(), new.clone()]), Some(new));
    assert_eq!(newest_ctl_binary(&[old]), None);
}

fn binary_rank(path: &std::path::Path) -> (Vec<u64>, u8, u64, bool, std::time::SystemTime) {
    let version = std::fs::read(path)
        .map(|bytes| binary_version(&bytes))
        .unwrap_or_default();
    let (numbers, pre) = split_version(&version);
    // A release with no prerelease tag is newer than any beta of the same numbers.
    let (pre_rank, pre_num) = match pre {
        Some(num) => (0u8, num),
        None if version.is_empty() => (0u8, 0),
        None => (1u8, 0),
    };
    let release = path.components().any(|part| part.as_os_str() == "release");
    let modified = path
        .metadata()
        .and_then(|meta| meta.modified())
        .unwrap_or(std::time::UNIX_EPOCH);
    (numbers, pre_rank, pre_num, release, modified)
}

/// The program this Mac would copy. `twanagent-server --version` prints `twanagent-server <this>`.
/// This is the service crate version, not the desktop app version.
/// The trailing null keeps the next string in the binary from being read as part of the version.
/// It is not part of the version, so a comparison has to drop it or the installed copy looks older.
pub const SERVER_VERSION: &str = twanagent_service::VERSION;

pub fn server_version() -> &'static str {
    SERVER_VERSION.trim_end_matches('\0')
}

/// `installed` is the text from `--version`, such as `twanagent-server 1.0.0-beta.1`.
/// `offer` is the version this Mac can actually copy, not the crate version compiled into the app.
/// A crate that moved ahead of its last build must not promise an update it cannot deliver.
pub fn server_update_available(installed: &str) -> bool {
    update_against(installed, server_version())
}

pub fn update_against(installed: &str, offer: &str) -> bool {
    let installed = installed
        .trim()
        .strip_prefix("twanagent-server")
        .unwrap_or(installed)
        .trim();
    let offer = offer
        .trim()
        .strip_prefix("twanagent-server")
        .unwrap_or(offer)
        .trim();
    if installed.is_empty() || installed == "unknown" || offer.is_empty() {
        return false;
    }
    version_is_older(installed, offer)
}

/// Numeric pieces, then the prerelease tag. `1.0.0-beta.1` is older than `1.0.0-beta.2`.
fn version_is_older(installed: &str, current: &str) -> bool {
    let (installed_num, installed_pre) = split_version(installed);
    let (current_num, current_pre) = split_version(current);
    let len = installed_num.len().max(current_num.len());
    for i in 0..len {
        let left = installed_num.get(i).copied().unwrap_or(0);
        let right = current_num.get(i).copied().unwrap_or(0);
        if left != right {
            return left < right;
        }
    }
    match (installed_pre, current_pre) {
        (Some(left), Some(right)) => left < right,
        (Some(_), None) => true,
        _ => false,
    }
}

fn split_version(raw: &str) -> (Vec<u64>, Option<u64>) {
    let (head, tail) = raw.split_once('-').unwrap_or((raw, ""));
    let numbers = head
        .split('.')
        .filter_map(|part| part.parse::<u64>().ok())
        .collect();
    let pre = tail
        .rsplit(|ch: char| !ch.is_ascii_digit())
        .next()
        .filter(|part| !part.is_empty())
        .and_then(|part| part.parse().ok());
    (numbers, pre)
}

/// Ask the remote shell whether `twanagent-server` is on disk, what version it prints,
/// and whether a pairing token is already there.
/// A file that exists but is not marked executable still counts. The copy step sets the bit.
/// `-x` alone hid a real install when the bit was missing or the shell could not see it.
/// Put the program on `PATH` as `twanagent-server`. Silent, and a failure here does not fail the check.
/// `~/.local/bin` is the usual per-user bin. The shell files are updated only when they do not mention it yet.
pub fn path_setup_script() -> &'static str {
    "mkdir -p \"$HOME/.local/bin\" && ln -sfn \"$HOME/.twanagent/bin/twanagent-server\" \"$HOME/.local/bin/twanagent-server\"; \
path_line='export PATH=\"$HOME/.local/bin:$PATH\"'; \
for rc in \"$HOME/.bashrc\" \"$HOME/.profile\"; do \
  if [ -f \"$rc\" ] && grep -Fqs '.local/bin' \"$rc\"; then continue; fi; \
  printf '\\n%s\\n' \"$path_line\" >> \"$rc\"; \
done; \
if [ -f \"$HOME/.zshrc\" ] && ! grep -Fqs '.local/bin' \"$HOME/.zshrc\"; then printf '\\n%s\\n' \"$path_line\" >> \"$HOME/.zshrc\"; fi"
}

/// Read the install. This does not chmod, symlink, or edit shell rc files. Those belong to the copy.
/// The version comes out of the binary itself. The `.version` sidecar is a hint, and only used when
/// the marker cannot be read, because a file next to the program can be changed without replacing it.
/// Pairing is reported as a hash of each token. `paired yes` only means a token-shaped file exists.
pub fn version_check_script() -> String {
    version_script(
        "if [ -z \"$ver\" ] && [ -x \"$bin\" ]; then ver=$(\"$bin\" --version 2>/dev/null | tr -d '\\n' || true); fi; ",
        token_hash_script(),
    )
}

/// The same read for a machine that is not trusted yet. It runs nothing found there and reads no token.
pub fn version_preview_script() -> String {
    format!(
        "printf 'os %s\\narch %s\\n' \"$(uname -s 2>/dev/null)\" \"$(uname -m 2>/dev/null)\"; {}",
        version_script("", "true")
    )
}

fn version_script(run_binary: &str, hash: &str) -> String {
    format!(
        "bin={BINARY_PATH}; \
if [ -f \"$bin\" ] || [ -x \"$bin\" ]; then \
  bytes=$(wc -c < \"$bin\" 2>/dev/null | tr -d '[:space:]'); \
  case \"$bytes\" in ''|*[!0-9]*) bytes=0 ;; esac; \
  if [ \"$bytes\" -lt 5000000 ]; then \
    printf 'status broken\\n'; \
  else \
    ver=$(tr -d '\\000' < \"$bin\" | grep -a -o -m 1 'twanagent-server [0-9][0-9A-Za-z.-]*' | head -n 1); \
    if [ -z \"$ver\" ]; then ver=$(tr -cd '0-9A-Za-z.-\\n' < \"$bin.version\" 2>/dev/null | head -n 1 | tr -d '[:space:]'); fi; \
    {run_binary}\
    case \"$ver\" in \
      twanagent-server*) printf 'status installed %s\\n' \"$ver\" ;; \
      '') printf 'status installed unknown\\n' ;; \
      *) printf 'status installed twanagent-server %s\\n' \"$ver\" ;; \
    esac; \
    proto=$(tr -d '\\000' < \"$bin\" | grep -a -o -m 1 'protocol-version [0-9][0-9]*' | awk '{{print $2}}' | head -n 1); \
    [ -n \"$proto\" ] && printf 'protocol %s\\n' \"$proto\"; \
  fi; \
else printf 'status missing\\n'; fi; \
{hash}; \
exit 0",
    )
}

pub fn parse_version_check(stdout: &str) -> ServerInstallStatus {
    let path = "~/.twanagent/bin/twanagent-server".into();
    let status = stdout
        .lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("status "))
        .unwrap_or("")
        .trim();
    let token_hashes = token_hashes_from(stdout);
    // A file that merely looks like a token is not paired with this desktop. The hashes say
    // whether our own token is one of them. `paired` stays the old shape check for a caller
    // that has not compared yet, so a row still shows something before that compare runs.
    let paired = stdout.lines().any(|line| {
        let line = line.trim();
        line == "paired yes" || line == "token yes"
    }) || !token_hashes.is_empty();
    let protocol = stdout
        .lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("protocol "))
        .and_then(|rest| rest.trim().parse().ok())
        .unwrap_or(0);
    if let Some(rest) = status.strip_prefix("installed") {
        let version = rest.trim().to_string();
        // Filled in once the caller knows which binary it can copy. The crate version is a
        // fallback so a check that has not probed the target still has something to compare.
        let update = server_update_available(&version);
        return ServerInstallStatus {
            installed: true,
            available: if update {
                server_version().into()
            } else {
                String::new()
            },
            update,
            version,
            path,
            online: true,
            paired,
            token_hashes,
            protocol,
            desktop_protocol: desktop_protocol(),
        };
    }
    ServerInstallStatus {
        installed: false,
        version: String::new(),
        available: String::new(),
        path,
        online: true,
        update: false,
        paired,
        token_hashes,
        protocol,
        desktop_protocol: desktop_protocol(),
    }
}

/// Digests the hash script printed. `none` and `unreadable` are not digests.
fn token_hashes_from(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| line.trim().strip_prefix("hash "))
        .map(str::trim)
        .filter(|line| line.len() == 64 && line.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(str::to_string)
        .collect()
}

/// Read the version out of the file without starting it. A running copy keeps the old bytes in memory,
/// so `--version` would still print the version from before the file was replaced.
/// The marker is written on its own line at the end of the copy, so this does not scan the program.
pub fn file_version_script() -> String {
    format!("tail -c 80 {BINARY_PATH}.version 2>/dev/null || true")
}

/// Stop the running program, then decode one base64 stream into a new file and swap it into place.
/// The old file stays until the new one is complete. A failed copy does not leave a half-written program.
/// Hundreds of separate SSH commands dropped the copy when the server was busy, so the version never changed.
///
/// `base64 -d` exits 0 when the stream ends early. A short file still loads, then segfaults on
/// `--version`. The byte count is the decoded length, so a cut-off copy is refused before it replaces
/// the program that is already there.
///
/// `version` is the string baked into the file being copied, not the crate version compiled into
/// this app. A binary built before the crate moved to a newer beta still prints the old one.
/// Writing the crate version beside that file made the check say the copy had the wrong version.
pub fn binary_install_command(bytes: u64, version: &str) -> String {
    install_command(bytes, version, false)
}

/// The same copy, but the new program has to start before it replaces the old one.
/// A Linux with an older glibc than the build needs keeps the server it has.
pub fn checked_install_command(bytes: u64, version: &str) -> String {
    install_command(bytes, version, true)
}

fn install_command(bytes: u64, version: &str, check: bool) -> String {
    let stop = "pkill -x twanagent-server >/dev/null 2>&1 || true; ";
    let (before, swap) = if check {
        (
            "",
            format!(
                "chmod 755 {BINARY_PATH}.tmp && \
if ! why=$({BINARY_PATH}.tmp --version 2>&1 >/dev/null); then rm -f {BINARY_PATH}.tmp; \
echo \"twanagent-server {v} cannot run on this machine, so the server there was left alone. ${{why:-It did not start.}}\" >&2; exit 1; fi && \
{{ {stop}}} && ",
                v = clean_version(version)
            ),
        )
    } else {
        (stop, String::new())
    };
    let version = clean_version(version);
    format!(
        "{before}\
mkdir -p \"$HOME/.twanagent\" \"$HOME/.twanagent/bin\" && chmod 700 \"$HOME/.twanagent\" && \
base64 -d > {BINARY_PATH}.tmp && \
got=$(wc -c < {BINARY_PATH}.tmp | tr -d '[:space:]') && \
if [ \"$got\" != '{bytes}' ]; then echo \"copied $got of {bytes} bytes\" >&2; rm -f {BINARY_PATH}.tmp; exit 1; fi && \
{swap}mv {BINARY_PATH}.tmp {BINARY_PATH} && chmod 755 {BINARY_PATH} && \
printf 'twanagent-server {version}\\n' > {BINARY_PATH}.version && \
{setup}; \
nohup {BINARY_PATH} --serve --data \"$HOME/.twanagent\" >/dev/null 2>&1 & \
echo installed",
        bytes = bytes,
        version = version,
        setup = path_setup_script(),
    )
}

fn clean_version(version: &str) -> String {
    version
        .trim()
        .trim_end_matches('\0')
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '-')
        .collect()
}

/// Write `~/.twanagent/provider-keys.json` from the chosen providers. Unchecked providers are cleared.
/// The program and the keys arrive on stdin, split by a blank line. Neither is part of the command.
/// The reply is `copied`, then one line per provider that already had a different key: `replaced <id>`.
/// The key text never comes back.
pub fn provider_keys_script() -> &'static str {
    "f=$(mktemp) && awk 'NR==1{print > (f \".b64\"); next} {print > (f \".json\")}' f=\"$f\" && \
base64 -d < \"$f.b64\" > \"$f.py\" && python3 \"$f.py\" < \"$f.json\"; s=$?; rm -f \"$f\" \"$f.b64\" \"$f.py\" \"$f.json\"; exit $s"
}

/// The stdin for `provider_keys_script`: the program on the first line, a blank line, then the keys.
#[cfg(test)]
pub fn provider_keys_payload(keys: &twanagent_service::ProviderKeys) -> Result<Vec<u8>> {
    provider_keys_payload_with(keys, false)
}

/// `keep` leaves the keys of providers that were not chosen on the server.
pub fn provider_keys_payload_with(
    keys: &twanagent_service::ProviderKeys,
    keep: bool,
) -> Result<Vec<u8>> {
    let trimmed = keys.trimmed();
    let program = provider_keys_program(&trimmed, keep);
    let program_b64 = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        program.as_bytes(),
    );
    let body = serde_json::to_vec_pretty(&trimmed).map_err(|err| Error::Other(err.to_string()))?;
    let mut out = program_b64.into_bytes();
    out.extend_from_slice(b"\n\n");
    out.extend_from_slice(&body);
    out.push(b'\n');
    Ok(out)
}

fn provider_keys_program(keys: &twanagent_service::ProviderKeys, keep: bool) -> String {
    let fingerprints = provider_key_fingerprints(keys);
    let keep = if keep { "True" } else { "False" };
    format!(
        r#"import hashlib, json, os, sys
path = os.path.expanduser("~/.twanagent/provider-keys.json")
fresh = json.loads(sys.stdin.read())
previous = {{}}
if os.path.isfile(path):
    try:
        loaded = json.load(open(path, encoding="utf-8"))
        if isinstance(loaded, dict):
            previous = loaded
    except (OSError, ValueError):
        previous = {{}}
want = json.loads({fingerprints:?})
replaced = []
for name, digest in want.items():
    old = previous.get(name)
    old = old.strip() if isinstance(old, str) else ""
    if old and hashlib.sha256(old.encode()).hexdigest() != digest:
        replaced.append(name)
if {keep}:
    for name, old in previous.items():
        if isinstance(old, str) and old.strip() and name not in want:
            fresh[name] = old
kept = [name for name, value in fresh.items() if isinstance(value, str) and value.strip()]
os.makedirs(os.path.dirname(path), exist_ok=True)
os.chmod(os.path.dirname(path), 0o700)
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(fresh, handle, indent=2)
    handle.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
print("copied")
for name in replaced:
    print("replaced " + name)
for name in kept:
    print("kept " + name)
"#
    )
}

/// SHA-256 of each non-empty key. The remote script compares these and never prints a key.
fn provider_key_fingerprints(keys: &twanagent_service::ProviderKeys) -> String {
    use sha2::{Digest, Sha256};
    let mut map = serde_json::Map::new();
    for (name, value) in [
        ("xai", &keys.xai),
        ("anthropic", &keys.anthropic),
        ("minimax", &keys.minimax),
        ("openai", &keys.openai),
        ("deepseek", &keys.deepseek),
    ] {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        map.insert(
            name.into(),
            hex::encode(Sha256::digest(value.as_bytes())).into(),
        );
    }
    serde_json::Value::Object(map).to_string()
}

/// `replaced xai` lines from a successful copy. Anything else is ignored. Order follows the providers.
pub fn parse_replaced_providers(stdout: &str) -> Vec<String> {
    const ORDER: &[&str] = &["xai", "anthropic", "minimax", "openai", "deepseek"];
    let found: std::collections::HashSet<&str> = stdout
        .lines()
        .filter_map(|line| line.trim().strip_prefix("replaced "))
        .map(str::trim)
        .filter(|name| ORDER.contains(name))
        .collect();
    ORDER
        .iter()
        .copied()
        .filter(|name| found.contains(name))
        .map(str::to_string)
        .collect()
}

pub fn valid_token(token: &str) -> bool {
    let token = token.trim();
    token.len() >= 32 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Write the pairing token that arrives on stdin. It is not part of the command, so it does not
/// land in the process list or the shell history.
/// `replace` is the first client, or a rotation. `add` keeps every token already there, so a
/// second desktop pairs without logging the first one out.
pub fn install_script(mode: &str) -> Result<String> {
    let add = match mode {
        "replace" => false,
        "add" => true,
        _ => return Err(Error::Other("agent token mode is invalid".into())),
    };
    let keep = if add { "1" } else { "0" };
    Ok(format!(
        "mkdir -p \"$HOME/.twanagent\" && chmod 700 \"$HOME/.twanagent\" && umask 077 && \
tok=$(tr -d '[:space:]') && \
case \"$tok\" in ''|*[!0-9A-Fa-f]*) echo 'agent token is invalid' >&2; exit 1 ;; esac && \
if [ ${{#tok}} -lt 32 ]; then echo 'agent token is invalid' >&2; exit 1; fi && \
file=\"$HOME/.twanagent/auth-token\" && \
if [ {keep} = 1 ] && [ -s \"$file\" ]; then \
  if ! grep -Fqx \"$tok\" \"$file\"; then \
    if [ -n \"$(tail -c 1 \"$file\")\" ]; then printf '\\n' >> \"$file\"; fi; \
    printf '%s\\n' \"$tok\" >> \"$file\"; fi; \
else printf '%s\\n' \"$tok\" > \"$file\"; fi && \
chmod 600 \"$file\" && echo installed"
    ))
}

/// Drop the pairing file and mobile ownership, or write a fresh token that replaces every client.
pub fn forget_token_script(rotate: bool) -> String {
    if rotate {
        return install_script("replace").unwrap_or_default();
    }
    // Removing the mobile file also stops a running gateway.
    format!("rm -f \"$HOME/.twanagent/{}\" \"$HOME/.twanagent/auth-token\" && echo removed", twanagent_service::mobile::server::FILE)
}

/// SHA-256 of each token on the machine, one digest per line. The token itself is not printed.
/// A missing file prints `none`, so a check can tell "not paired" from "the hash tool is missing".
pub fn token_hash_script() -> &'static str {
    "file=\"$HOME/.twanagent/auth-token\"; \
if [ ! -f \"$file\" ]; then echo none; exit 0; fi; \
if command -v sha256sum >/dev/null 2>&1; then tool=sha256sum; \
elif command -v shasum >/dev/null 2>&1; then tool='shasum -a 256'; \
elif command -v openssl >/dev/null 2>&1; then tool='openssl dgst -sha256'; \
else echo unreadable; exit 0; fi; \
blank=1; \
while IFS= read -r line || [ -n \"$line\" ]; do \
  tok=$(printf '%s' \"$line\" | tr -d '[:space:]'); \
  [ -z \"$tok\" ] && continue; \
  blank=0; \
  printf 'hash %s\\n' \"$(printf '%s' \"$tok\" | $tool | awk '{print $NF}')\"; \
done < \"$file\"; \
[ \"$blank\" = 1 ] && echo hash none; \
exit 0"
}

pub fn insert_server(conn: &Connection, draft: NewAgentServer) -> Result<AgentServer> {
    let name = draft.name.trim();
    if name.is_empty() || name.chars().any(|c| c.is_control()) {
        return Err(Error::Other("server name is empty".into()));
    }
    let user = validate_user(&draft.user)?;
    let host = validate_host(&draft.host)?;
    let port = validate_port(draft.port)?;
    if server_by_host(conn, &host, port)?.is_some() {
        return Err(Error::Conflict(format!(
            "{host} is already a TwanAgent server"
        )));
    }
    let id = Uuid::new_v4().to_string();
    let installed_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    conn.execute(
        "INSERT INTO agent_servers (id, name, user, host, port, machine_id, installed_at, token)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
        params![
            id,
            name,
            user,
            host,
            port as i64,
            draft.machine_id,
            installed_at
        ],
    )?;
    Ok(AgentServer {
        id,
        name: name.to_string(),
        user,
        host,
        port,
        machine_id: draft.machine_id,
        installed_at,
        paired: true,
    })
}

pub fn list_servers(conn: &Connection, paired: impl Fn(&str) -> bool) -> Result<Vec<AgentServer>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, user, host, port, machine_id, installed_at, token
         FROM agent_servers ORDER BY name COLLATE NOCASE ASC, id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        let port: i64 = row.get(4)?;
        let token: Option<String> = row.get(7)?;
        Ok((
            AgentServer {
                id: row.get(0)?,
                name: row.get(1)?,
                user: row.get(2)?,
                host: row.get(3)?,
                port: port.clamp(0, u16::MAX as i64) as u16,
                machine_id: row.get(5)?,
                installed_at: row.get(6)?,
                paired: false,
            },
            token,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (mut server, token) = row?;
        let stored = token.filter(|value| !value.trim().is_empty());
        server.paired = stored.is_some()
            || paired(&token_account(&server.id))
            || keychain_has_pairing_token(&server.id);
        out.push(server);
    }
    Ok(out)
}

/// Save the pairing token next to the server. A reload reads this, not the keychain.
/// The label shown in the server list. The host and login stay as they were.
pub fn rename_server(conn: &Connection, id: &str, name: &str) -> Result<()> {
    let name = validate_name(name)?;
    let changed = conn.execute(
        "UPDATE agent_servers SET name = ?1 WHERE id = ?2",
        params![name, id],
    )?;
    if changed == 0 {
        return Err(Error::NotFound("server not found".into()));
    }
    Ok(())
}

pub fn set_server_token(conn: &Connection, id: &str, token: &str) -> Result<()> {
    let token = token.trim();
    if token.len() < 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Other("agent token is invalid".into()));
    }
    let changed = conn.execute(
        "UPDATE agent_servers SET token = ?1 WHERE id = ?2",
        params![token, id],
    )?;
    if changed == 0 {
        return Err(Error::NotFound("server not found".into()));
    }
    Ok(())
}

/// Drop the plaintext pairing token. The keychain copy is the one this desktop uses.
pub fn clear_server_token(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("UPDATE agent_servers SET token = NULL WHERE id = ?1", [id])?;
    Ok(())
}

pub fn server_by_host(conn: &Connection, host: &str, port: u16) -> Result<Option<AgentServer>> {
    conn.query_row(
        "SELECT id, name, user, host, port, machine_id, installed_at, token
         FROM agent_servers WHERE host = ?1 COLLATE NOCASE AND port = ?2",
        params![host, port as i64],
        |row| {
            let stored_port: i64 = row.get(4)?;
            let token: Option<String> = row.get(7)?;
            let id: String = row.get(0)?;
            let column = token.is_some_and(|value| !value.trim().is_empty());
            Ok(AgentServer {
                id: id.clone(),
                name: row.get(1)?,
                user: row.get(2)?,
                host: row.get(3)?,
                port: stored_port.clamp(0, u16::MAX as i64) as u16,
                machine_id: row.get(5)?,
                installed_at: row.get(6)?,
                paired: column || keychain_has_pairing_token(&id),
            })
        },
    )
    .optional()
    .map_err(Error::from)
}

/// Ask the server which providers have a key. Prints one id per line. The key text stays there.
pub fn provider_keys_present_script() -> &'static str {
    r#"python3 - <<'PY'
import json, os
path = os.path.expanduser("~/.twanagent/provider-keys.json")
keys = {}
if os.path.isfile(path):
    try:
        loaded = json.load(open(path, encoding="utf-8"))
        if isinstance(loaded, dict):
            keys = loaded
    except (OSError, ValueError):
        keys = {}
for name, env in (("xai", "XAI_API_KEY"), ("anthropic", "ANTHROPIC_API_KEY"), ("minimax", "MINIMAX_API_KEY"), ("openai", "OPENAI_API_KEY"), ("deepseek", "DEEPSEEK_API_KEY")):
    value = keys.get(name)
    value = value.strip() if isinstance(value, str) else ""
    if not value:
        value = os.environ.get(env, "").strip()
    if value:
        print(name)
PY"#
}

/// Which provider keys were copied to this server. The key text is not stored here.
pub fn server_provider_keys(conn: &Connection, id: &str) -> Result<Vec<String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT provider_keys FROM agent_servers WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(parse_provider_keys(raw.as_deref()))
}

pub fn set_server_provider_keys(
    conn: &Connection,
    id: &str,
    providers: &[String],
) -> Result<Vec<String>> {
    let names = normalize_provider_keys(providers);
    let stored = if names.is_empty() {
        None
    } else {
        Some(names.join(","))
    };
    let changed = conn.execute(
        "UPDATE agent_servers SET provider_keys = ?1 WHERE id = ?2",
        params![stored, id],
    )?;
    if changed == 0 {
        return Err(Error::NotFound("server not found".into()));
    }
    Ok(names)
}

pub fn parse_provider_keys(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else { return Vec::new() };
    // The database stores `xai,anthropic`. The server prints one id per line.
    let names: Vec<String> = raw
        .split(|ch: char| ch == ',' || ch == '\n' || ch.is_whitespace())
        .map(str::to_string)
        .collect();
    normalize_provider_keys(&names)
}

fn normalize_provider_keys(providers: &[String]) -> Vec<String> {
    const ORDER: &[&str] = &["xai", "anthropic", "minimax", "openai", "deepseek"];
    let wanted: std::collections::HashSet<&str> =
        providers.iter().map(|name| name.trim()).collect();
    ORDER
        .iter()
        .filter(|name| wanted.contains(**name))
        .map(|name| (*name).to_string())
        .collect()
}

pub fn delete_server(conn: &Connection, id: &str) -> Result<Option<String>> {
    let existing = conn
        .query_row("SELECT id FROM agent_servers WHERE id = ?1", [id], |row| {
            row.get::<_, String>(0)
        })
        .optional()?;
    let Some(id) = existing else {
        return Ok(None);
    };
    super::conv_cache::clear_server(conn, &id);
    conn.execute("DELETE FROM agent_servers WHERE id = ?1", [&id])?;
    conn.execute("DELETE FROM agent_server_identity WHERE server_id = ?1", [&id])?;
    Ok(Some(token_account(&id)))
}

/// A frame is accepted only when the token matches. Empty and wrong tokens fail the same way.
#[cfg_attr(not(test), allow(dead_code))]
pub fn token_matches(stored: Option<&str>, presented: &str) -> bool {
    let Some(stored) = stored.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    let presented = presented.trim();
    if stored.len() != presented.len() {
        return false;
    }
    stored
        .bytes()
        .zip(presented.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb;

    #[test]
    fn version_check_tells_missing_from_installed() {
        let script = version_check_script();
        // A status read does not change the machine. The symlink and the rc edit belong to install.
        assert!(!script.contains("$HOME/.local/bin/twanagent-server"));
        assert!(!script.contains("chmod"));
        assert!(script.contains("$HOME/.twanagent/bin/twanagent-server"));
        assert!(script.contains("hash "));
        assert!(!parse_version_check("status missing\n").installed);
        // A cut-off copy is a few megabytes and segfaults. It must not count as installed.
        let broken = parse_version_check("status broken\npaired yes\n");
        assert!(!broken.installed);
        assert!(broken.paired);
        assert!(broken.online);
        let found =
            parse_version_check(" status installed twanagent-server 1.0.0-beta.1\npaired no\n");
        assert!(found.installed);
        assert!(found.online);
        assert!(!found.paired);
        assert_eq!(found.version, "twanagent-server 1.0.0-beta.1");
        let paired =
            parse_version_check("status installed twanagent-server 1.0.0-beta.3\npaired yes\n");
        assert!(paired.installed);
        assert!(paired.paired);
        let token_only = parse_version_check("status missing\npaired yes\n");
        assert!(!token_only.installed);
        assert!(token_only.paired);
        // The raw `--version` line is not a status. It must not be shown as an error or a version.
        let leaked = parse_version_check("installed twanagent-server 1.0.0-beta.3\ntoken yes\n");
        assert!(!leaked.installed);
        assert!(leaked.paired);
        assert_eq!(
            binary_version(b"prefix twanagent-server 1.0.0-beta.2\0tail"),
            "1.0.0-beta.2"
        );
        assert_eq!(
            binary_version(b"twanagent-server live on 127.0.0.1 twanagent-server 1.0.0-beta.4\0"),
            "1.0.0-beta.4"
        );
        assert!(binary_version(b"twanagent-server live").is_empty());
        assert!(server_update_available("twanagent-server 1.0.0-beta.0"));
        assert!(!server_update_available(&format!(
            "twanagent-server {}",
            server_version()
        )));
        assert!(!server_version().contains('\0'));
        let current = parse_version_check(&format!(
            "status installed twanagent-server {}\n",
            server_version()
        ));
        assert!(!current.update);
        assert!(current.available.is_empty());
        assert_ne!(SERVER_VERSION, env!("CARGO_PKG_VERSION"));
        assert!(!server_update_available("unknown"));
        assert!(!version_is_older("1.0.0", "1.0.0-beta.2"));
        let missing = parse_version_check("status missing\n");
        assert!(!missing.installed);
        assert!(missing.online);
    }

    #[test]
    fn linux_does_not_ask_for_the_mac_binary() {
        for (arch, triple) in [
            ("aarch64", "aarch64-unknown-linux-gnu"),
            ("arm64", "aarch64-unknown-linux-gnu"),
            ("x86_64", "x86_64-unknown-linux-gnu"),
            ("amd64", "x86_64-unknown-linux-gnu"),
        ] {
            let seen = match binary_for_target(arch, "Linux") {
                Ok(path) => path.display().to_string(),
                Err(err) => err.to_string(),
            };
            assert!(seen.contains(triple), "{seen}");
        }
        let err = binary_for_target("armv7l", "Linux")
            .unwrap_err()
            .to_string();
        assert!(err.contains("arm64 and x86_64 on Linux"));
        let other = binary_for_target("aarch64", "FreeBSD")
            .unwrap_err()
            .to_string();
        assert!(other.contains("macOS, Windows, and Linux."));
    }

    #[test]
    fn binary_install_decodes_onto_the_server_path() {
        let script = binary_install_command(6171176, "1.0.0-beta.3");
        assert!(script.contains("pkill -x twanagent-server"));
        assert!(!script.contains("pkill -f"));
        assert!(script.contains("base64 -d"));
        assert!(script.contains("chmod 755"));
        assert!(script.contains("$HOME/.twanagent/bin/twanagent-server"));
        assert!(script.contains(".version"));
        assert!(script.contains("6171176"));
        assert!(script.contains("twanagent-server 1.0.0-beta.3"));
        assert!(script.contains("--serve"));
        assert!(script.contains("chmod 700"));
        assert!(!script.contains("beta.5"));
        assert!(script.contains("rm -f"));
        let read = file_version_script();
        assert!(read.contains(".version"));
        assert!(!read.contains("grep"));
    }

    #[test]
    fn checked_install_starts_the_new_program_before_stopping_the_old() {
        let script = checked_install_command(6171176, "1.0.0-beta.3");
        let tried = script.find(".tmp --version").unwrap();
        let stopped = script.find("pkill -x twanagent-server").unwrap();
        let swapped = script.find("mv ").unwrap();
        assert!(tried < stopped && stopped < swapped);
        assert!(script.contains("|| true; } && mv "));
    }

    #[test]
    fn install_writes_a_private_token_file() {
        let token = new_token();
        let script = install_script("replace").unwrap();
        // The token arrives on stdin. The command must not contain it.
        assert!(script.contains("mkdir -p \"$HOME/.twanagent\""));
        assert!(script.contains("chmod 600"));
        assert!(script.contains("chmod 700"));
        assert!(!script.contains(&token));
        assert!(install_script("short").is_err());
        let add = install_script("add").unwrap();
        assert!(add.contains(">> \"$file\""));
        let hashed = parse_version_check(
            "status missing\nhash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nhash none\n",
        );
        assert_eq!(hashed.token_hashes.len(), 1);
        assert!(hashed.paired);
    }

    #[test]
    fn a_saved_token_stays_paired_after_reload() {
        let dir = tempfile::tempdir().unwrap();
        let conn = appdb::open(dir.path()).unwrap();
        let saved = insert_server(
            &conn,
            NewAgentServer {
                name: "Office Mac".into(),
                user: "twan".into(),
                host: "10.0.0.219".into(),
                port: 22,
                machine_id: Some("machine-1".into()),
            },
        )
        .unwrap();
        assert!(saved.paired);
        set_server_token(&conn, &saved.id, &new_token()).unwrap();
        let listed = list_servers(&conn, |_| false).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].paired);
        let found = server_by_host(&conn, "10.0.0.219", 22).unwrap().unwrap();
        assert!(found.paired);
        let wire = serde_json::to_string(&listed[0]).unwrap();
        assert!(!wire.contains("token"));
        let again = insert_server(
            &conn,
            NewAgentServer {
                name: "Again".into(),
                user: "twan".into(),
                host: "10.0.0.219".into(),
                port: 22,
                machine_id: None,
            },
        );
        assert!(again.is_err());
        let account = delete_server(&conn, &saved.id).unwrap().unwrap();
        assert_eq!(account, token_account(&saved.id));
        assert!(list_servers(&conn, |_| true).unwrap().is_empty());
    }

    #[test]
    fn rename_changes_the_label_and_keeps_the_host() {
        let dir = tempfile::tempdir().unwrap();
        let conn = appdb::open(dir.path()).unwrap();
        let saved = insert_server(
            &conn,
            NewAgentServer {
                name: "10.0.0.5".into(),
                user: "root".into(),
                host: "10.0.0.5".into(),
                port: 22,
                machine_id: None,
            },
        )
        .unwrap();
        rename_server(&conn, &saved.id, "  Office  ").unwrap();
        let found = server_by_host(&conn, "10.0.0.5", 22).unwrap().unwrap();
        assert_eq!(found.name, "Office");
        assert_eq!(found.host, "10.0.0.5");
        assert!(rename_server(&conn, &saved.id, "   ").is_err());
        assert!(rename_server(&conn, "missing", "Office").is_err());
        assert_eq!(
            server_by_host(&conn, "10.0.0.5", 22).unwrap().unwrap().name,
            "Office"
        );
    }

    #[test]
    fn key_copy_reports_a_replaced_provider_without_the_secret() {
        let keys = twanagent_service::ProviderKeys {
            xai: "xai-secret".into(),
            anthropic: String::new(),
            minimax: "mini-secret".into(),
            openai: String::new(),
            deepseek: String::new(),
        };
        let script = provider_keys_script();
        let payload = String::from_utf8(provider_keys_payload(&keys).unwrap()).unwrap();
        assert!(script.contains("python3 \"$f.py\""));
        assert!(script.contains("mktemp"));
        assert!(!script.contains("TWAN_KEYS"));
        // The command is fixed. The secret rides in the stdin payload, not the command.
        assert!(!script.contains("xai-secret"));
        assert!(payload.contains("xai-secret"));
        assert!(!script.contains("print(\"replaced \" + name)"));
        assert_eq!(
            parse_replaced_providers("copied\nreplaced minimax\nreplaced nope\nreplaced xai\n"),
            vec!["xai", "minimax"]
        );
        assert!(parse_replaced_providers("copied\n").is_empty());
    }

    #[test]
    fn provider_keys_record_presence_and_drop_unknown_names() {
        let dir = tempfile::tempdir().unwrap();
        let conn = appdb::open(dir.path()).unwrap();
        let saved = insert_server(
            &conn,
            NewAgentServer {
                name: "Box".into(),
                user: "twan".into(),
                host: "10.0.0.8".into(),
                port: 22,
                machine_id: None,
            },
        )
        .unwrap();
        assert!(server_provider_keys(&conn, &saved.id).unwrap().is_empty());
        let stored = set_server_provider_keys(
            &conn,
            &saved.id,
            &["minimax".into(), "nope".into(), "xai".into(), "xai".into()],
        )
        .unwrap();
        assert_eq!(stored, vec!["xai", "minimax"]);
        assert_eq!(
            server_provider_keys(&conn, &saved.id).unwrap(),
            vec!["xai", "minimax"]
        );
        assert_eq!(
            parse_provider_keys(Some("anthropic,ssh")),
            vec!["anthropic"]
        );
        assert_eq!(
            parse_provider_keys(Some("minimax\nxai\n")),
            vec!["xai", "minimax"]
        );
    }

    #[test]
    fn the_wrong_token_does_not_match() {
        let token = new_token();
        assert!(token_matches(Some(&token), &token));
        assert!(!token_matches(Some(&token), &new_token()));
        assert!(!token_matches(None, &token));
        assert!(!token_matches(Some(""), &token));
    }
}
