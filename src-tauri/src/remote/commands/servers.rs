use rusqlite::OptionalExtension;
use tauri::{AppHandle, Emitter, Manager, State};

use super::super::config::{self, AuthMethod, Machine, NewMachine};
use super::super::ssh::KnownHosts;
use super::super::winproj::Host as WinHost;
use super::super::{platform, windows};
use super::ServerWork;
use crate::error::{Error, Result};
use crate::state::AppState;

/// Run a command and give it bytes on stdin. The bytes are not part of the command line.
fn require_stdin(
    work: &ServerWork,
    machine: &Machine,
    command: &str,
    stdin: &[u8],
    timeout_secs: u64,
) -> Result<String> {
    let secret = super::machine_secret(machine);
    let session = work.ssh_pool.session(machine, secret.as_deref())?;
    let made = session.exec_with_stdin(
        &super::super::ssh::ExecRequest {
            cwd: "/".into(),
            command: command.to_string(),
            timeout_secs,
        },
        stdin,
        &mut |_| {},
    )?;
    if !super::super::ssh::command_succeeded(made.exit_code, made.timed_out) {
        if made.timed_out {
            return Err(Error::Other(format!(
                "timed out talking to {}",
                machine.host
            )));
        }
        let detail = made.stderr.trim();
        return Err(Error::Other(if detail.is_empty() {
            format!("command failed on {}", machine.host)
        } else {
            detail.chars().take(240).collect()
        }));
    }
    Ok(made.stdout)
}

pub(crate) fn agent_server_by_id(
    conn: &rusqlite::Connection,
    id: &str,
) -> Result<super::super::agent_server::AgentServer> {
    let rows = super::super::agent_server::list_servers(conn, |_| false)?;
    rows.into_iter()
        .find(|row| row.id == id)
        .ok_or_else(|| Error::NotFound("server not found".into()))
}

fn offline_status() -> super::super::agent_server::ServerInstallStatus {
    super::super::agent_server::ServerInstallStatus {
        installed: false,
        version: String::new(),
        available: String::new(),
        path: "~/.twanagent/bin/twanagent-server".into(),
        online: false,
        update: false,
        paired: false,
        token_hashes: Vec::new(),
        protocol: 0,
        desktop_protocol: twanagent_service::PROTOCOL_VERSION,
    }
}

fn status_for(
    work: &ServerWork,
    server: &super::super::agent_server::AgentServer,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    // Port 22 first. A pairing or version read is SSH, and it only runs when the machine answers.
    if !super::machine_reachable(&server.host, server.port) {
        return Ok(offline_status());
    }
    let machine = super::machine_for_server(work, server)?;
    let stdout = match super::version_check(work, &machine) {
        Ok(text) => text,
        // Tailscale can accept the TCP check and then drop the login. That is still "down",
        // not a failure of whatever other server the dialog is showing.
        Err(err) if crate::remote::client::host_did_not_answer(&err.to_string()) => {
            return Ok(offline_status());
        }
        Err(err) => return Err(err),
    };
    let mut status = super::super::agent_server::parse_version_check(&stdout);
    // The offer is the program this app would copy, probed from `uname`: a local build or the
    // one on GitHub. A crate that is newer than both must not tell the row an update is ready.
    if status.installed {
        let probed = super::either_exec(
            work,
            &machine,
            &super::super::agent_server::target_probe_script(),
            15,
            // `ctl status` already named the system.
            |_, _| {
                let facts = super::super::identity::parse_facts(&stdout);
                Ok(format!("{}\n{}", facts.arch, facts.os))
            },
        )
        .unwrap_or_default();
        let mut lines = probed.lines();
        let arch = lines.next().unwrap_or("").trim();
        let os = lines.next().unwrap_or("").trim();
        if !arch.is_empty() && !os.is_empty() {
            let offer = super::super::server_release::update_offer(&work.data_dir, arch, os, &status.version)
                .unwrap_or_default();
            status.update = super::super::agent_server::update_against(&status.version, &offer);
            status.available = if status.update { offer } else { String::new() };
        }
    }
    // The saved token is what this desktop will send. A file on the server only counts as paired
    // when one of its hashes is that token. The row can show this before any chat is opened.
    let conn = super::work_db(work)?;
    let ours = stored_token(&conn, &server.id).ok();
    if ours
        .as_deref()
        .is_some_and(|token| token_hash_matches(&status.token_hashes, token))
    {
        // Only a machine holding our token is surely this server, so only then is its id recorded.
        let _ = super::setup::record_identity(&work, &conn, &machine, &server.id);
    }
    status.paired = match ours {
        Some(token) => token_hash_matches(&status.token_hashes, &token),
        None => false,
    };
    Ok(status)
}

pub(super) fn stored_token(conn: &rusqlite::Connection, server_id: &str) -> Result<String> {
    if let Some(token) = keychain_pairing_token(server_id) {
        let _ = super::super::agent_server::clear_server_token(conn, server_id);
        return Ok(token);
    }
    let token: Option<String> = conn
        .query_row(
            "SELECT token FROM agent_servers WHERE id = ?1",
            [server_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if let Some(token) = token.filter(|value| super::super::agent_server::valid_token(value)) {
        // The column is only the fallback from a keychain write that failed.
        // Once the keychain accepts it, the plaintext copy is removed.
        if !cfg!(test) && crate::secrets::set_agent_token(server_id, &token).is_ok() {
            let _ = super::super::agent_server::clear_server_token(conn, server_id);
        }
        return Ok(token);
    }
    Err(Error::Other(
        "Pair this server before sending a message.".into(),
    ))
}

fn keychain_pairing_token(server_id: &str) -> Option<String> {
    if cfg!(test) {
        return None;
    }
    crate::secrets::get_agent_token(server_id)
        .filter(|token| super::super::agent_server::valid_token(token))
}

fn token_hash_matches(hashes: &[String], token: &str) -> bool {
    use sha2::{Digest, Sha256};
    let digest = hex::encode(Sha256::digest(token.trim().as_bytes()));
    hashes.iter().any(|hash| hash.eq_ignore_ascii_case(&digest))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct InstallProgress {
    pub id: String,
    pub phase: String,
    pub sent: u64,
    pub total: u64,
}

/// `1.0.0-beta.3` matches a sidecar that says `twanagent-server 1.0.0-beta.3`.
fn version_matches(reported: &str, built: &str) -> bool {
    let reported = reported
        .trim()
        .strip_prefix("twanagent-server")
        .unwrap_or(reported)
        .trim();
    let built = built
        .trim()
        .strip_prefix("twanagent-server")
        .unwrap_or(built)
        .trim();
    !built.is_empty() && reported == built
}

fn emit_install(app: &AppHandle, id: &str, phase: &str, sent: u64, total: u64) {
    let _ = app.emit(
        "dev-install-progress",
        super::InstallProgress {
            id: id.to_string(),
            phase: phase.to_string(),
            sent,
            total,
        },
    );
}

fn copy_binary(
    app: &AppHandle,
    work: &ServerWork,
    server_id: &str,
    machine: &Machine,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    let session = super::session_on(work, machine)?;
    let mut on_windows = None;
    let probe = platform::either(
        session.as_ref(),
        || {
            super::require_exec(
                work,
                machine,
                &super::super::agent_server::target_probe_script(),
                15,
            )
        },
        |out| !platform::looks_like_windows_layer(out),
        |host| {
            on_windows = Some(host);
            let (arch, os) = windows::target(session.as_ref())?;
            Ok(format!("{arch}\n{os}"))
        },
    )?;
    drop(session);
    let mut lines = probe.lines();
    let arch = lines.next().unwrap_or("").trim();
    let os = lines.next().unwrap_or("").trim();
    emit_install(app, server_id, "reading", 0, 0);
    let (bytes, built) = super::super::server_release::program(&work.data_dir, arch, os, |got, total| {
        emit_install(app, server_id, "downloading", got, total)
    })?;
    if on_windows.is_some() {
        windows::require_ctl(&bytes, &built)?;
    }
    let current = super::super::agent_server::parse_version_check(&super::version_check(work, machine)?);
    if let Some(host) = on_windows {
        return copy_windows_binary(app, work, server_id, machine, host, &current, &bytes, &built);
    }
    if current.installed && version_matches(&current.version, &built) {
        return Err(Error::Other(format!(
            "{built} is already on {}, and no newer twanagent-server is available.",
            machine.host
        )));
    }
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
    let payload = encoded.into_bytes();
    let wire = payload.len() as u64;
    let total = bytes.len() as u64;
    emit_install(app, server_id, "copying", 0, total);
    let secret = super::machine_secret(machine);
    // A second SSH login stalls the shared connection on this Tailscale host, so the status check
    // stays on Checking. The copy uses the one connection and gives it back when the send finishes.
    let session = work.ssh_pool.session(machine, secret.as_deref())?;
    let copied = session.exec_with_stdin(
        &super::super::ssh::ExecRequest {
            cwd: "/".into(),
            command: if super::super::server_release::is_linux(arch, os) {
                super::super::agent_server::checked_install_command(total, &built)
            } else {
                super::super::agent_server::binary_install_command(total, &built)
            },
            timeout_secs: 180,
        },
        &payload,
        &mut |sent| {
            let file_sent = if wire == 0 {
                0
            } else {
                sent.saturating_mul(total) / wire
            };
            emit_install(app, server_id, "copying", file_sent.min(total), total);
        },
    )?;
    if copied.timed_out {
        return Err(Error::Other(format!(
            "timed out copying the program to {}",
            machine.host
        )));
    }
    if copied.exit_code != Some(0) || !copied.stdout.contains("installed") {
        let detail = copied.stderr.trim();
        return Err(Error::Other(if detail.is_empty() {
            format!("the copy to {} did not finish", machine.host)
        } else {
            detail.to_string()
        }));
    }
    emit_install(app, server_id, "installing", total, total);
    // `--version` runs the program that is already in memory. Replacing the file does not change it.
    let on_disk = super::require_exec(
        work,
        machine,
        &super::super::agent_server::file_version_script(),
        20,
    )
    .unwrap_or_default();
    let reported = on_disk
        .split_whitespace()
        .nth(1)
        .unwrap_or("")
        .trim_matches(|ch: char| ch == '\'' || ch == '"')
        .trim_end_matches(|ch: char| !ch.is_ascii_alphanumeric());
    if !version_matches(reported, &built) {
        return Err(Error::Other(format!(
            "copied {built} to {}, but the file there reads {}. Rebuild twanagent-server, then update again.",
            machine.host,
            if reported.is_empty() { "nothing" } else { reported }
        )));
    }
    let status = installed_status(&built);
    // The file is new. The process that already has the socket is not, until it is replaced.
    drop(session);
    let _ = crate::remote::hosted::restart_resident(&work.ssh_pool, machine, secret.as_deref());
    Ok(status)
}

fn installed_status(built: &str) -> super::super::agent_server::ServerInstallStatus {
    let mut status = super::super::agent_server::parse_version_check(&format!(
        "status installed twanagent-server {built}\n"
    ));
    status.protocol = twanagent_service::PROTOCOL_VERSION;
    let wanted = super::super::agent_server::server_version();
    // The file copied is the newest build on this Mac. When that build is older than this app,
    // the server is updated as far as the file allows, and the row still offers a newer build.
    if super::super::agent_server::server_update_available(&format!("twanagent-server {built}")) {
        status.update = true;
        status.available = wanted.to_string();
    } else {
        status.update = false;
        status.available.clear();
    }
    status
}

/// `ctl install` swaps the program and starts it. Pairing waited for this, because only
/// the installed program can store a token on Windows.
#[allow(clippy::too_many_arguments)]
fn copy_windows_binary(
    app: &AppHandle,
    work: &ServerWork,
    server_id: &str,
    machine: &Machine,
    host: platform::Platform,
    current: &super::super::agent_server::ServerInstallStatus,
    bytes: &[u8],
    built: &str,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    let conn = super::work_db(work)?;
    let paired = stored_token(&conn, server_id)
        .is_ok_and(|token| token_hash_matches(&current.token_hashes, &token));
    let total = bytes.len() as u64;
    let session = super::session_on(work, machine)?;
    if current.installed && version_matches(&current.version, built) {
        if paired {
            return Err(Error::Other(format!(
                "{built} is already on {}, and no newer twanagent-server is available.",
                machine.host
            )));
        }
        // An earlier install landed but its pairing did not. Finish that.
        windows::start(session.as_ref(), host)?;
    } else {
        emit_install(app, server_id, "copying", 0, total);
        let reported = windows::install(
            session.as_ref(),
            host,
            bytes,
            built,
            &mut |sent| emit_install(app, server_id, "copying", sent, total),
            &mut || emit_install(app, server_id, "installing", total, total),
        )?;
        if !version_matches(&reported, built) {
            return Err(Error::Other(format!(
                "copied {built} to {}, but the server there reports {reported}.",
                machine.host
            )));
        }
        crate::remote::hosted::drop_live_tunnel(&machine.id);
    }
    if !paired {
        write_token_mode(work, machine, server_id, "add")?;
    }
    let _ = super::setup::record_identity(work, &conn, machine, server_id);
    let mut status = installed_status(built);
    status.paired = true;
    Ok(status)
}

fn write_token(work: &ServerWork, machine: &Machine, server_id: &str) -> Result<()> {
    write_token_mode(work, machine, server_id, "replace")
}

/// `replace` is a first pairing or a rotation. `add` keeps the tokens already on the machine.
pub(super) fn write_token_mode(
    work: &ServerWork,
    machine: &Machine,
    server_id: &str,
    mode: &str,
) -> Result<()> {
    let conn = super::work_db(work)?;
    let token = super::super::agent_server::new_token();
    let script = super::super::agent_server::install_script(mode)?;
    let session = super::session_on(work, machine)?;
    platform::either(
        session.as_ref(),
        || require_stdin(work, machine, &script, token.as_bytes(), 20),
        |_| true,
        |host| {
            let request = serde_json::json!({"token": token, "mode": mode});
            windows::ctl_text(session.as_ref(), host, "pair", request, 20)
        },
    )?;
    let keychain_saved = crate::secrets::set_agent_token(server_id, &token).is_ok();
    match crate::secrets::secret_plaintext(keychain_saved, &token) {
        Some(fallback) => {
            super::super::agent_server::set_server_token(&conn, server_id, fallback)?;
        }
        None => {
            super::super::agent_server::clear_server_token(&conn, server_id)?;
        }
    }
    Ok(())
}

/// Providers with a key on that machine. Falls back to the last copy this Mac recorded.
pub(super) fn provider_keys_on_server(
    work: &ServerWork,
    machine: &Machine,
    server: Option<&super::super::agent_server::AgentServer>,
    conn: &rusqlite::Connection,
) -> Result<Vec<String>> {
    let saved = server
        .map(|server| super::super::agent_server::server_provider_keys(conn, &server.id))
        .transpose()?
        .unwrap_or_default();
    if !super::machine_reachable(&machine.host, machine.port) {
        return Ok(saved);
    }
    // A failed login is not "this project is local". The last keys we stored still describe the machine.
    let stdout = match super::either_exec(
        work,
        machine,
        super::super::agent_server::provider_keys_present_script(),
        15,
        |session, host| windows::ctl_text(session, host, "keys.list", serde_json::json!({}), 15),
    ) {
        Ok(text) => text,
        Err(_) => return Ok(saved),
    };
    let names = super::super::agent_server::parse_provider_keys(Some(stdout.trim()));
    if let Some(server) = server {
        if names != saved {
            let _ = super::super::agent_server::set_server_provider_keys(conn, &server.id, &names);
        }
    }
    Ok(names)
}

fn provider_keys_for(work: &ServerWork, providers: &[String]) -> twanagent_service::ProviderKeys {
    let wanted: std::collections::HashSet<&str> =
        providers.iter().map(|name| name.trim()).collect();
    let pick = |name: &str, value: Option<String>| {
        if wanted.contains(name) {
            value.unwrap_or_default()
        } else {
            String::new()
        }
    };
    twanagent_service::ProviderKeys {
        xai: pick(
            "xai",
            crate::secrets::resolve_xai_key_on_disk(&work.data_dir),
        ),
        anthropic: pick(
            "anthropic",
            crate::secrets::resolve_anthropic_key_on_disk(&work.data_dir),
        ),
        minimax: pick(
            "minimax",
            crate::secrets::resolve_minimax_key_on_disk(&work.data_dir),
        ),
        openai: pick(
            "openai",
            crate::secrets::resolve_openai_key_on_disk(&work.data_dir),
        ),
        deepseek: pick(
            "deepseek",
            crate::secrets::resolve_deepseek_key_on_disk(&work.data_dir),
        ),
    }
}

fn keys_view(names: &[String]) -> super::ServerProviderKeys {
    keys_view_with(names, &[])
}

fn keys_view_with(names: &[String], replaced: &[String]) -> super::ServerProviderKeys {
    let has = |name: &str| names.iter().any(|item| item == name);
    let was_replaced = |name: &str| replaced.iter().any(|item| item == name);
    super::ServerProviderKeys {
        xai: has("xai"),
        anthropic: has("anthropic"),
        minimax: has("minimax"),
        openai: has("openai"),
        deepseek: has("deepseek"),
        replaced: super::ServerKeyReplaced {
            xai: was_replaced("xai"),
            anthropic: was_replaced("anthropic"),
            minimax: was_replaced("minimax"),
            openai: was_replaced("openai"),
            deepseek: was_replaced("deepseek"),
        },
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct ServerProviderKeys {
    pub xai: bool,
    pub anthropic: bool,
    pub minimax: bool,
    #[serde(default)]
    pub openai: bool,
    #[serde(default)]
    pub deepseek: bool,
    /// True when this copy replaced a different key already on the server. Absent on older replies.
    #[serde(default)]
    pub replaced: super::ServerKeyReplaced,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct ServerKeyReplaced {
    #[serde(default)]
    pub xai: bool,
    #[serde(default)]
    pub anthropic: bool,
    #[serde(default)]
    pub minimax: bool,
    #[serde(default)]
    pub openai: bool,
    #[serde(default)]
    pub deepseek: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ServerStorage {
    pub bytes: u64,
    pub conversation_bytes: u64,
}

/// CPU, memory, and disk already stored on the server. `latest` is absent when
/// that build does not record them yet.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ServerHost {
    pub latest: Option<twanagent_service::host::HostSample>,
    pub history: Vec<twanagent_service::host::HostSample>,
    /// Machine details and finer history. Absent from older servers.
    #[serde(flatten)]
    pub extra: twanagent_service::host::HostExtra,
}

impl ServerHost {
    fn empty() -> Self {
        Self {
            latest: None,
            history: Vec::new(),
            extra: Default::default(),
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_agent_servers(
    state: State<'_, AppState>,
) -> Result<Vec<super::super::agent_server::AgentServer>> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        super::super::agent_server::list_servers(&conn, |_| false)
    })
    .await
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ServerGit {
    pub installed: bool,
    /// A Windows host. Git is installed there by hand.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub windows: bool,
}

/// A folder that already exists on the server. It may not be in this Mac's sidebar yet.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ServerProject {
    pub name: String,
    pub remote_path: String,
    /// True when this Mac already saved the folder. Opening it again reuses that row.
    pub saved: bool,
}

/// Folders under the home projects directories on this machine.
/// The sidebar list only has projects this Mac created, so a folder from another client would be missing.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_projects(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<super::ServerProject>> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        let saved = config::list_remote_projects(&conn)?;
        let session = super::session_on(&work, &machine)?;
        platform::either(
            session.as_ref(),
            || {
                let stdout = super::require_exec(
                    &work,
                    &machine,
                    &super::super::files::remote_projects_command(),
                    20,
                )?;
                Ok(super::server_projects_from(&stdout, &machine.id, &saved))
            },
            |_| true,
            |host| {
                let paths = WinHost::new(session.as_ref(), host).projects()?;
                Ok(server_project_rows(paths, &machine.id, &saved))
            },
        )
    })
    .await
}

pub(crate) fn server_projects_from(
    stdout: &str,
    machine_id: &str,
    saved: &[config::RemoteProject],
) -> Vec<super::ServerProject> {
    server_project_rows(super::super::files::parse_remote_projects(stdout), machine_id, saved)
}

fn server_project_rows(
    paths: Vec<String>,
    machine_id: &str,
    saved: &[config::RemoteProject],
) -> Vec<super::ServerProject> {
    paths
        .into_iter()
        .filter_map(|path| {
            let name = path.rsplit('/').find(|part| !part.is_empty())?.to_string();
            let known = saved
                .iter()
                .any(|row| row.machine_id == machine_id && config::same_remote_path(&row.remote_path, &path));
            Some(super::ServerProject {
                name,
                remote_path: path,
                saved: known,
            })
        })
        .collect()
}

/// `git --version` on the paired machine. A missing binary is not an error.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_git(state: State<'_, AppState>, id: String) -> Result<super::ServerGit> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        git_on(&work, &machine)
    })
    .await
}

/// Install git with the server's package manager. Does nothing when git is already there.
#[tauri::command(rename_all = "snake_case")]
pub async fn install_server_git(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::ServerGit> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        let current = git_on(&work, &machine)?;
        if current.installed {
            return Ok(current);
        }
        let script = "if command -v apt-get >/dev/null 2>&1; then sudo -n DEBIAN_FRONTEND=noninteractive apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y git; elif command -v dnf >/dev/null 2>&1; then sudo -n dnf install -y git; elif command -v yum >/dev/null 2>&1; then sudo -n yum install -y git; elif command -v apk >/dev/null 2>&1; then sudo -n apk add git; elif command -v pacman >/dev/null 2>&1; then sudo -n pacman -Sy --noconfirm git; elif command -v brew >/dev/null 2>&1; then brew install git; else echo 'no package manager found' >&2; exit 1; fi";
        let _ = super::either_exec(&work, &machine, script, 180, |_, _| {
            Err(Error::Other("Install Git for Windows on that machine, then check again.".into()))
        })?;
        git_on(&work, &machine)
    })
    .await
}

/// Whether a Windows server holds a GitHub token. `token` replaces it, and an empty one
/// removes it. The token itself is never read back or kept here.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_github_token(state: State<'_, AppState>, id: String, token: Option<String>) -> Result<bool> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        let session = super::session_on(&work, &machine)?;
        let host = platform::detect(session.as_ref())?;
        if !host.is_windows() {
            return Err(Error::Other("a GitHub token is only kept on Windows servers".into()));
        }
        WinHost::new(session.as_ref(), host).github_token(token.as_deref())
    })
    .await
}

fn git_on(work: &ServerWork, machine: &Machine) -> Result<super::ServerGit> {
    let mut on_windows = false;
    let stdout = super::either_exec(
        work,
        machine,
        "command -v git >/dev/null 2>&1 && git --version || true",
        15,
        |session, host| {
            on_windows = true;
            WinHost::new(session, host).git_version()
        },
    )?;
    Ok(super::ServerGit {
        installed: stdout.to_ascii_lowercase().contains("git version"),
        windows: on_windows,
    })
}

/// SSH in and report whether `twanagent-server` is on that machine. Does not copy or pair.
#[tauri::command(rename_all = "snake_case")]
pub async fn probe_agent_server(
    state: State<'_, AppState>,
    host: String,
    port: Option<u16>,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    let work = super::server_work(&state);
    let port = port.unwrap_or(22);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let machine = config::list_machines(&conn)?
            .into_iter()
            .find(|row| row.host.eq_ignore_ascii_case(host.trim()) && row.port == port)
            .ok_or_else(|| {
                Error::NotFound("sign in to this server again before checking".into())
            })?;
        if !super::machine_reachable(&machine.host, machine.port) {
            return Ok(offline_status());
        }
        let stdout = match super::version_check(&work, &machine) {
            Ok(text) => text,
            Err(err) if crate::remote::client::host_did_not_answer(&err.to_string()) => {
                return Ok(offline_status());
            }
            Err(err) => return Err(err),
        };
        Ok(super::super::agent_server::parse_version_check(&stdout))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn agent_server_status(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        status_for(&work, &server)
    })
    .await
}

/// Up or down, without SSH. The project picker only draws a reach dot. A full status
/// logs in, and that reads the key passphrase from the login keychain.
#[tauri::command(rename_all = "snake_case")]
pub async fn agent_server_online(state: State<'_, AppState>, id: String) -> Result<bool> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        Ok(super::machine_reachable(&server.host, server.port))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn install_agent_binary(
    app: AppHandle,
    id: String,
) -> Result<super::super::agent_server::ServerInstallStatus> {
    let state = app.state::<AppState>();
    let work = super::server_work(&state);
    let server_id = id.clone();
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        copy_binary(&app, &work, &server_id, &machine)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn install_agent_server(
    state: State<'_, AppState>,
    name: String,
    user: String,
    host: String,
    port: Option<u16>,
    auth: String,
    key_path: Option<String>,
    secret: Option<String>,
) -> Result<super::super::agent_server::AgentServer> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        install_agent_on_host(&work, name, user, host, port, auth, key_path, secret)
    })
    .await
}

fn install_agent_on_host(
    work: &ServerWork,
    name: String,
    user: String,
    host: String,
    port: Option<u16>,
    auth: String,
    key_path: Option<String>,
    secret: Option<String>,
) -> Result<super::super::agent_server::AgentServer> {
    let method = AuthMethod::parse(if auth.trim().is_empty() {
        "agent"
    } else {
        &auth
    })?;
    let secret = secret.filter(|value| !value.trim().is_empty());
    let conn = super::work_db(work)?;
    let port = port.unwrap_or(22);
    let host_key = config::validate_host(&host).unwrap_or_else(|_| host.clone());
    let machine_name = if port == 22 {
        host_key.clone()
    } else {
        format!("{host_key}:{port}")
    };
    let existing = config::machine_by_host(&conn, &host_key, port)?
        .or(config::machine_by_name(&conn, &machine_name)?);
    let method = config::auth_for_update(
        existing.as_ref(),
        method,
        key_path.as_deref(),
        secret.is_some(),
    );
    let created = existing.is_none();
    let keep_secret = secret.is_some() || existing.as_ref().is_some_and(|row| row.auth == method);
    let previous_secret = existing.and_then(|row| row.secret_account);
    // The machine stays under its address. A friendly name is only the server label,
    // so two servers can both be called Office without one login replacing the other.
    // The machine name is also a lookup key. Reusing the bare host would retarget
    // a different port that was already saved under that name.
    let machine = config::upsert_machine_keeping_secret(
        &conn,
        NewMachine {
            name: machine_name,
            user,
            host: host.clone(),
            port,
            auth: method,
            key_path,
        },
        keep_secret,
    )?;
    if let Some(secret) = secret {
        let account = machine
            .secret_account
            .clone()
            .ok_or_else(|| Error::Other("this login does not take a secret".into()))?;
        if let Err(err) = crate::secrets::set_ssh_secret(&account, &secret) {
            if created {
                let _ = config::delete_machine(&conn, &machine.id);
            }
            return Err(err);
        }
    } else if machine.secret_account.is_none() {
        if let Some(account) = previous_secret {
            let _ = crate::secrets::delete_ssh_secret(&account);
        }
    }
    let known = KnownHosts::load(&work.data_dir);
    let trusted = known.stored_host_is_trusted(&machine.host, machine.port);
    if !trusted {
        return Err(Error::Other(
            "Confirm the host key before installing on this server.".into(),
        ));
    }
    // Connecting saves the machine. The program is copied only when it is missing.
    // A token already on the machine is the pairing. Replacing it would drop the one the server uses.
    let already = super::super::agent_server::server_by_host(&conn, &machine.host, machine.port)?;
    let created = already.is_none();
    let label = name.trim();
    let server = if let Some(already) = already {
        // A blank name on a second connect keeps the label they already set.
        if !label.is_empty() && label != already.name {
            super::super::agent_server::rename_server(&conn, &already.id, label)?;
            agent_server_by_id(&conn, &already.id)?
        } else {
            already
        }
    } else {
        super::super::agent_server::insert_server(
            &conn,
            super::super::agent_server::NewAgentServer {
                name: if label.is_empty() {
                    host
                } else {
                    label.to_string()
                },
                user: machine.user.clone(),
                host: machine.host.clone(),
                port: machine.port,
                machine_id: Some(machine.id.clone()),
            },
        )?
    };
    let present = super::super::agent_server::parse_version_check(&super::version_check(work, &machine)?);
    if !present.installed
        && platform::known(super::session_on(work, &machine)?.as_ref()).is_some_and(platform::Platform::is_windows)
    {
        // Windows pairs once the program is installed.
        return agent_server_by_id(&conn, &server.id);
    }
    if present.paired {
        // A row just inserted reports paired before any token exists.
        if created || !server.paired {
            // The machine already has clients. Add this desktop instead of replacing them,
            // and keep a copy of one existing token so a later call still matches.
            if let Err(err) = write_token_mode(work, &machine, &server.id, "add") {
                if created {
                    let _ = super::super::agent_server::delete_server(&conn, &server.id);
                }
                return Err(err);
            }
        }
        return agent_server_by_id(&conn, &server.id);
    }
    if let Err(err) = write_token(work, &machine, &server.id) {
        if created {
            let _ = super::super::agent_server::delete_server(&conn, &server.id);
        }
        return Err(err);
    }
    agent_server_by_id(&conn, &server.id)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn rename_agent_server(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<super::super::agent_server::AgentServer> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        super::super::agent_server::rename_server(&conn, &id, &name)?;
        agent_server_by_id(&conn, &id)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pair_agent_server(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::super::agent_server::AgentServer> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        write_token(&work, &machine, &server.id)?;
        agent_server_by_id(&conn, &server.id)
    })
    .await
}

/// Drop the server from this desktop. `wipe` deletes the token file on the machine, which logs
/// every paired desktop out, then forgets the server here. `rotate` writes a fresh token that
/// only this desktop keeps, so the other clients stop working and this one stays paired.
/// Neither touches the program or the provider keys.
#[tauri::command(rename_all = "snake_case")]
pub async fn remove_agent_server(
    state: State<'_, AppState>,
    id: String,
    wipe: Option<bool>,
    rotate: Option<bool>,
) -> Result<()> {
    let work = super::server_work(&state);
    let wipe = wipe.unwrap_or(false);
    let rotate = rotate.unwrap_or(false);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        if rotate {
            let server = agent_server_by_id(&conn, &id)?;
            let machine = super::machine_for_server(&work, &server)?;
            write_token_mode(&work, &machine, &id, "replace")?;
            return Ok(());
        }
        if wipe {
            if let Ok(server) = agent_server_by_id(&conn, &id) {
                if let Ok(machine) = super::machine_for_server(&work, &server) {
                    let _ = super::either_exec(
                        &work,
                        &machine,
                        &super::super::agent_server::forget_token_script(false),
                        20,
                        |session, host| windows::ctl_text(session, host, "forget", serde_json::json!({}), 20),
                    );
                }
            }
        }
        let _ = super::super::agent_server::delete_server(&conn, &id)?;
        let _ = crate::secrets::delete_agent_token(&id);
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn server_storage(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::ServerStorage> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        query_server_storage(&work, &machine)
    })
    .await
}

/// Read the samples the server process already stored, and keep the live socket.
/// Later samples arrive as `dev-server-host` events. This does not measure the machine.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_host(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<super::ServerHost> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || query_server_host(&app, &work, &id)).await
}

fn query_server_host(app: &AppHandle, work: &ServerWork, id: &str) -> Result<super::ServerHost> {
    let conn = super::work_db(work)?;
    let server = agent_server_by_id(&conn, id)?;
    if !server.paired || !super::machine_reachable(&server.host, server.port) {
        return Ok(super::ServerHost::empty());
    }
    let machine = match super::machine_for_server(work, &server) {
        Ok(machine) => machine,
        Err(_) => return Ok(super::ServerHost::empty()),
    };
    let token = match crate::remote::hosted::server_token_for(&conn, id) {
        Ok(token) => token,
        Err(_) => return Ok(super::ServerHost::empty()),
    };
    drop(conn);
    let secret = super::machine_secret(&machine);
    spawn_host_watch(app.clone(), machine.clone(), secret.clone(), token.clone());
    match read_host(work, &machine, secret.as_deref(), &token) {
        Ok(host) => Ok(host),
        Err(err) if process_lacks_host_stats(&err.to_string()) => {
            // The version on the card is the file. This reply is from the process that
            // was already running, which still has the previous binary in memory.
            let _ = crate::remote::hosted::restart_resident(
                &work.ssh_pool,
                &machine,
                secret.as_deref(),
            );
            // That connection closes when the process exits. Wait until the link drops it,
            // or the retry is sent into the socket that just died.
            std::thread::sleep(std::time::Duration::from_millis(800));
            match read_host(work, &machine, secret.as_deref(), &token) {
                Ok(host) => Ok(host),
                Err(err) if link_just_closed(&err.to_string()) => {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    Ok(read_host(work, &machine, secret.as_deref(), &token)
                        .unwrap_or_else(|_| super::ServerHost::empty()))
                }
                _ => Ok(super::ServerHost::empty()),
            }
        }
        Err(_) => Ok(super::ServerHost::empty()),
    }
}

fn read_host(
    work: &ServerWork,
    machine: &Machine,
    secret: Option<&str>,
    token: &str,
) -> Result<super::ServerHost> {
    match crate::remote::hosted::exec_resident_frame(
        &work.ssh_pool,
        machine,
        secret,
        token,
        "",
        &twanagent_service::ClientFrame::HostStats,
        12,
    )? {
        twanagent_service::ServerFrame::HostStats {
            latest,
            history,
            extra,
        } => Ok(super::ServerHost {
            latest,
            history,
            extra: extra.map(|extra| *extra).unwrap_or_default(),
        }),
        _ => Err(Error::Other("the server reply was not host stats".into())),
    }
}

#[derive(Clone, serde::Serialize)]
struct ServerHostPush {
    machine_id: String,
    sample: twanagent_service::host::HostSample,
    details: Option<twanagent_service::host::HostDetails>,
}

/// One watcher per machine. It stays up while the app does, and forwards each pushed sample.
fn spawn_host_watch(app: AppHandle, machine: Machine, secret: Option<String>, token: String) {
    static WATCHING: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    let watching = WATCHING.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    {
        let mut guard = watching.lock().unwrap_or_else(|err| err.into_inner());
        if !guard.insert(machine.id.clone()) {
            return;
        }
    }
    let _ = std::thread::Builder::new()
        .name("twanagent-host-watch".into())
        .spawn(move || {
            let target = crate::remote::socket::Target {
                machine: machine.clone(),
                secret,
                token,
            };
            let listen = crate::remote::socket::listen_host(&target);
            loop {
                match listen.recv_timeout(std::time::Duration::from_secs(30)) {
                    Ok(incoming) => {
                        let Some(sample) = crate::remote::socket::parse_host_push(&incoming.text)
                        else {
                            continue;
                        };
                        let _ = app.emit(
                            "dev-server-host",
                            ServerHostPush {
                                machine_id: machine.id.clone(),
                                sample,
                                details: crate::remote::socket::parse_host_details(&incoming.text),
                            },
                        );
                        let _ = app.emit(
                            "dev-live-socket",
                            crate::workspace::types::DevLiveSocketEvent {
                                stream_id: machine.id.clone(),
                                conversation_id: "host".into(),
                                port: incoming.port,
                                direction: "in".into(),
                                text: incoming.text,
                            },
                        );
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
}

/// The running process was started before this frame existed. The file may already be newer.
fn process_lacks_host_stats(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("unknown variant") && lower.contains("host_stats")
}

fn link_just_closed(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("live socket closed")
        || lower.contains("live socket is closed")
        || lower.contains("did not answer")
}

fn query_server_storage(work: &ServerWork, machine: &Machine) -> Result<super::ServerStorage> {
    let script = "data=\"$HOME/.twanagent\"; \
if [ -d \"$data\" ]; then du -sk \"$data\" | awk '{print $1}'; else echo 0; fi; \
find \"$data\" -name 'store.db' -type f -exec du -sk {} + 2>/dev/null | awk '{s+=$1} END {print s+0}'";
    let stdout = super::either_exec(work, machine, script, 20, |session, host| {
        windows::ctl_text(session, host, "storage", serde_json::json!({}), 20)
    })?;
    let mut lines = stdout.lines();
    let total_kb: u64 = lines.next().unwrap_or("0").trim().parse().unwrap_or(0);
    let conv_kb: u64 = lines.next().unwrap_or("0").trim().parse().unwrap_or(0);
    Ok(super::ServerStorage {
        bytes: total_kb.saturating_mul(1024),
        conversation_bytes: conv_kb.saturating_mul(1024),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub fn server_provider_keys(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::ServerProviderKeys> {
    let conn = super::open_db(&state)?;
    let names = super::super::agent_server::server_provider_keys(&conn, &id)?;
    Ok(keys_view(&names))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn copy_server_provider_keys(
    state: State<'_, AppState>,
    id: String,
    providers: Vec<String>,
    keep: Option<bool>,
) -> Result<super::ServerProviderKeys> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        copy_provider_keys(&work, &conn, &machine, &id, &providers, keep.unwrap_or(false))
    })
    .await
}

fn copy_provider_keys(
    work: &ServerWork,
    conn: &rusqlite::Connection,
    machine: &Machine,
    id: &str,
    providers: &[String],
    keep: bool,
) -> Result<super::ServerProviderKeys> {
    let keys = provider_keys_for(work, providers);
    let payload = super::super::agent_server::provider_keys_payload_with(&keys, keep)?;
    let session = super::session_on(work, machine)?;
    let stdout = platform::either(
        session.as_ref(),
        || {
            require_stdin(
                work,
                machine,
                super::super::agent_server::provider_keys_script(),
                &payload,
                20,
            )
        },
        |_| true,
        |host| {
            let request = serde_json::json!({"keys": keys.trimmed(), "keep": keep});
            windows::ctl_text(session.as_ref(), host, "keys.set", request, 20)
        },
    )?;
    if !stdout.lines().any(|line| line.trim() == "copied") {
        let detail = stdout.trim();
        return Err(Error::Other(if detail.is_empty() {
            format!("the keys did not land on {}", machine.host)
        } else {
            format!(
                "the keys did not land on {}: {}",
                machine.host,
                detail.chars().take(240).collect::<String>()
            )
        }));
    }
    let replaced = super::super::agent_server::parse_replaced_providers(&stdout);
    let mut stored = providers.to_vec();
    if keep {
        stored.extend(
            stdout
                .lines()
                .filter_map(|line| line.trim().strip_prefix("kept "))
                .map(str::to_string),
        );
    }
    let names = super::super::agent_server::set_server_provider_keys(&conn, &id, &stored)?;
    Ok(keys_view_with(&names, &replaced))
}

/// One model CLI on the server. `update` is the newer release, or empty when it is current.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ServerCli {
    pub id: String,
    pub installed: bool,
    pub version: String,
    pub update: String,
}

const CLI_PATH: &str = "export PATH=\"$HOME/.grok/bin:$HOME/.local/bin:$HOME/.claude/local:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH\"";

const CLI_PROBE: &str = r#"
one() {
  id="$1"
  cmd="$2"
  bin=$(command -v "$cmd" 2>/dev/null || true)
  if [ -z "$bin" ]; then
    printf '%s\tmissing\n' "$id"
    return
  fi
  line=$("$bin" --version 2>/dev/null | head -n 1 | tr '\t\r' '  ')
  printf '%s\t%s\t%s\n' "$id" "$bin" "$line"
}
one xai grok
one anthropic claude
one minimax mmx
"#;

/// `id`, installed, and the version parsed from `program --version`. A missing binary is not installed.
pub fn parse_cli_probe(text: &str) -> Vec<(String, bool, String)> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(id) = parts.next().map(str::trim).filter(|id| !id.is_empty()) else {
            continue;
        };
        let path = parts.next().unwrap_or("").trim();
        if path.is_empty() || path == "missing" {
            rows.push((id.to_string(), false, String::new()));
            continue;
        }
        let raw = parts.next().unwrap_or("").trim();
        let version = crate::grok_cli::parse_cli_version(raw).unwrap_or_default();
        rows.push((id.to_string(), true, version));
    }
    rows
}

fn cli_probe_script() -> String {
    format!("{CLI_PATH}\n{CLI_PROBE}")
}

fn cli_update_script(provider: &str) -> Result<String> {
    let (cmd, args) = match provider {
        "xai" => ("grok", "update"),
        "anthropic" => ("claude", "update"),
        "minimax" => ("mmx", "update --non-interactive"),
        _ => return Err(Error::Other(format!("{provider} has no CLI to update."))),
    };
    Ok(format!(
        "{CLI_PATH}\nbin=$(command -v {cmd} 2>/dev/null || true)\nif [ -z \"$bin\" ]; then echo '{cmd} is not installed'; exit 1; fi\n\"$bin\" {args}\n"
    ))
}

fn probe_server_clis(work: &ServerWork, machine: &Machine) -> Result<Vec<(String, bool, String)>> {
    let stdout = super::either_exec(work, machine, &cli_probe_script(), 20, |session, host| {
        WinHost::new(session, host).cli_probe()
    })?;
    Ok(parse_cli_probe(&stdout))
}

async fn cli_update_available(
    data_dir: &std::path::Path,
    server_id: &str,
    provider: &str,
    version: &str,
) -> String {
    if version.trim().is_empty() {
        return String::new();
    }
    let key = format!("server.{server_id}.{provider}");
    let row = match provider {
        "xai" => {
            crate::model_providers::cli_update::cached_update(
                data_dir,
                &key,
                Some(version),
                crate::model_providers::cli_update::grok_latest(),
            )
            .await
        }
        "anthropic" => {
            crate::model_providers::cli_update::cached_update(
                data_dir,
                &key,
                Some(version),
                crate::model_providers::cli_update::claude_latest(),
            )
            .await
        }
        "minimax" => {
            crate::model_providers::cli_update::cached_update(
                data_dir,
                &key,
                Some(version),
                crate::model_providers::cli_update::minimax_latest(),
            )
            .await
        }
        _ => return String::new(),
    };
    row.map(|found| found.available).unwrap_or_default()
}

async fn with_updates(
    data_dir: &std::path::Path,
    server_id: &str,
    probed: Vec<(String, bool, String)>,
) -> Vec<ServerCli> {
    let mut rows = Vec::with_capacity(probed.len());
    for (id, installed, version) in probed {
        let update = if installed {
            cli_update_available(data_dir, server_id, &id, &version).await
        } else {
            String::new()
        };
        rows.push(ServerCli {
            id,
            installed,
            version,
            update,
        });
    }
    rows
}

/// Versions of the model CLIs on this server, and a newer release when one exists.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_clis(state: State<'_, AppState>, id: String) -> Result<Vec<ServerCli>> {
    let work = super::server_work(&state);
    let data_dir = state.data_dir.clone();
    let server_id = id.clone();
    let probed = crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        probe_server_clis(&work, &machine)
    })
    .await?;
    Ok(with_updates(&data_dir, &server_id, probed).await)
}

/// Run that CLI's own updater on the server, then read the version that is there now.
#[tauri::command(rename_all = "snake_case")]
pub async fn update_server_cli(
    state: State<'_, AppState>,
    id: String,
    provider: String,
) -> Result<ServerCli> {
    let provider = provider.trim().to_string();
    let script = cli_update_script(&provider)?;
    let work = super::server_work(&state);
    let data_dir = state.data_dir.clone();
    let server_id = id.clone();
    let provider_id = provider.clone();
    crate::state::run_blocking({
        let work = ServerWork {
            data_dir: work.data_dir.clone(),
            ssh_pool: work.ssh_pool.clone(),
        };
        let id = id.clone();
        let script = script.clone();
        let provider = provider.clone();
        move || {
            let conn = super::work_db(&work)?;
            let server = agent_server_by_id(&conn, &id)?;
            let machine = super::machine_for_server(&work, &server)?;
            let secret = super::machine_secret(&machine);
            // A chat can hold the shared session for the whole turn. The updater gets its own.
            let session = work.ssh_pool.fresh(&machine, secret.as_deref())?;
            let made = windows::script_or_ctl(
                session.as_ref(),
                &script,
                180,
                "cli.update",
                serde_json::json!({"provider": provider}),
                190,
            )?;
            if !super::super::ssh::command_succeeded(made.exit_code, made.timed_out) {
                if made.timed_out {
                    return Err(Error::Other(format!(
                        "timed out updating the CLI on {}",
                        machine.host
                    )));
                }
                return Err(Error::Other(
                    crate::model_providers::cli_update::update_output_tail(
                        &made.stdout,
                        &made.stderr,
                    ),
                ));
            }
            Ok(())
        }
    })
    .await?;
    crate::model_providers::cli_update::forget_cache(
        &data_dir,
        &format!("server.{server_id}.{provider_id}"),
    );
    let work = super::server_work(&state);
    let probed = crate::state::run_blocking({
        let id = server_id.clone();
        move || {
            let conn = super::work_db(&work)?;
            let server = agent_server_by_id(&conn, &id)?;
            let machine = super::machine_for_server(&work, &server)?;
            probe_server_clis(&work, &machine)
        }
    })
    .await?;
    let rows = with_updates(&data_dir, &server_id, probed).await;
    rows.into_iter()
        .find(|row| row.id == provider)
        .ok_or_else(|| Error::Other(format!("{provider} did not answer after the update")))
}

#[cfg(test)]
mod cli_probe_tests {
    use super::parse_cli_probe;

    #[test]
    fn reads_installed_versions_and_a_missing_cli() {
        let text = "\
xai\t/home/twan/.grok/bin/grok\tgrok 1.0.31 (abc)\n\
anthropic\tmissing\n\
minimax\t/usr/local/bin/mmx\t2.4.0\n";
        assert_eq!(
            parse_cli_probe(text),
            vec![
                ("xai".into(), true, "1.0.31".into()),
                ("anthropic".into(), false, String::new()),
                ("minimax".into(), true, "2.4.0".into()),
            ]
        );
    }
}

#[cfg(test)]
mod host_stats_tests {
    use super::process_lacks_host_stats;

    #[test]
    fn an_unknown_host_stats_frame_means_the_running_process_is_old() {
        let message = "unknown variant `host_stats`, expected `hello` or `list_conversations`";
        assert!(process_lacks_host_stats(message));
        assert!(!process_lacks_host_stats("the server did not answer"));
        assert!(!process_lacks_host_stats("unknown variant `list_widgets`"));
    }
}
