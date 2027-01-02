//! Adding a server and moving a saved one. Checking an address saves nothing.

use std::sync::Arc;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::State;

use super::servers::{agent_server_by_id, stored_token, write_token_mode};
use super::ServerWork;
use crate::error::{Error, Result};
use crate::remote::agent_server::{self, AgentServer, NewAgentServer, ServerInstallStatus};
use crate::remote::client;
use crate::remote::config::{self, AuthMethod, Machine, NewMachine};
use crate::remote::host_check::{self, Access, KeyCheck, KeyVerdict};
use crate::remote::identity::{self, Evidence, Facts, Remembered, Seen, Verdict};
use crate::remote::{platform, windows};
use crate::remote::ssh::{self, ExecRequest, HostKeyDecision, HostPrompt, KnownHost, KnownHosts, SshSession};
use crate::state::AppState;

#[derive(Clone, Deserialize)]
pub struct ServerLogin {
    pub user: String,
    pub host: String,
    pub port: u16,
    /// A typed SSH password. Empty uses the saved login or this computer's key.
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub key_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerMatch {
    pub server: AgentServer,
    pub evidence: Evidence,
    /// The saved entry already uses this address.
    pub same_address: bool,
    /// The address saved for it still answers.
    pub saved_online: bool,
}

/// How the machine compares with the saved server being moved.
#[derive(Debug, Clone, Serialize)]
pub struct ServerCheck {
    /// `same`, `different`, or `unknown`.
    pub verdict: &'static str,
    pub evidence: Option<Evidence>,
    pub needs_confirmation: bool,
    /// This desktop's pairing token is still on the machine.
    pub paired: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerInspection {
    pub status: ServerInstallStatus,
    /// `running`, `stopped`, `broken`, `elsewhere`, `leftover`, or `missing`.
    pub presence: &'static str,
    pub os: String,
    pub arch: String,
    pub hostname: String,
    pub identity: String,
    pub fingerprint: String,
    pub elsewhere: String,
    pub projects: u32,
    pub providers: Vec<String>,
    /// Pairing tokens on the machine, from any computer.
    pub clients: usize,
    /// The version this computer can install. Empty when it cannot.
    pub installable: String,
    pub install_blocker: String,
    pub known: Option<ServerMatch>,
    /// Another saved server that uses this address.
    pub occupant: Option<AgentServer>,
    pub check: Option<ServerCheck>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InspectResult {
    pub host_prompt: Option<HostPrompt>,
    /// Name of a saved server that uses the host key in `host_prompt`.
    pub prompt_known: Option<String>,
    pub inspection: Option<ServerInspection>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HostAddress {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecognizedHost {
    pub host: String,
    pub port: u16,
    pub server_id: String,
}

struct Login {
    machine: Machine,
    secret: Option<String>,
}

fn run(session: &Arc<dyn SshSession>, host: &str, command: &str, timeout_secs: u64) -> Result<String> {
    let made = session.exec_channel(&ExecRequest {
        cwd: "/".into(),
        command: command.to_string(),
        timeout_secs,
    })?;
    if ssh::command_succeeded(made.exit_code, made.timed_out) {
        return Ok(made.stdout);
    }
    if made.timed_out {
        return Err(Error::Other(format!("timed out talking to {host}")));
    }
    let detail: String = made.stderr.trim().chars().take(240).collect();
    Err(Error::Other(if detail.is_empty() {
        format!("command failed on {host}")
    } else {
        detail
    }))
}

fn draft(login: &ServerLogin) -> Result<Machine> {
    let host = config::validate_host(&login.host)?;
    if host.starts_with('-') {
        return Err(Error::Other("SSH host is invalid".into()));
    }
    Ok(Machine {
        id: String::new(),
        name: host.clone(),
        user: config::validate_user(&login.user)?,
        host,
        port: config::validate_port(login.port)?,
        auth: AuthMethod::Agent,
        key_path: None,
        secret_account: None,
        created_at: String::new(),
    })
}

fn machine_of(conn: &Connection, server: &AgentServer) -> Result<Option<Machine>> {
    if let Some(id) = server.machine_id.as_deref() {
        if let Some(machine) = config::machine_by_id(conn, id)? {
            return Ok(Some(machine));
        }
    }
    config::machine_by_host(conn, &server.host, server.port)
}

fn filled(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Pick the credentials for an address. A saved password only goes to a machine
/// that proves it holds the host key it was saved for.
fn resolve_login(
    conn: &Connection,
    known: &KnownHosts,
    login: &ServerLogin,
    presented: &KnownHost,
    moving: Option<&AgentServer>,
) -> Result<Login> {
    let mut machine = draft(login)?;
    if let Some(secret) = filled(&login.secret) {
        machine.auth = AuthMethod::Password;
        return Ok(Login { machine, secret: Some(secret) });
    }
    let here = config::machine_by_host(conn, &machine.host, machine.port)?;
    let source = match moving {
        Some(server) => machine_of(conn, server)?,
        None if here.is_some() => here.clone(),
        None => {
            let servers = agent_server::list_servers(conn, |_| false)?;
            let twin = identity::servers_with_host_key(known, &servers, presented)
                .into_iter()
                .find(|server| server.user == machine.user)
                .cloned();
            match twin {
                Some(server) => machine_of(conn, &server)?,
                None => None,
            }
        }
    };
    if let Some(source) = source {
        let proven = known
            .find(&source.host, source.port)
            .is_some_and(|key| ssh::presented_key_is_trusted(Some(key), presented));
        let same_place = source.host.eq_ignore_ascii_case(&machine.host) && source.port == machine.port;
        let secret = super::machine_secret(&source);
        if source.auth == AuthMethod::Password && secret.is_some() && !proven {
            if moving.is_some() || !same_place {
                return Err(Error::Other(
                    "This machine has a different SSH host key, so the saved password was not sent. Type the password to continue.".into(),
                ));
            }
        } else if source.auth != AuthMethod::Agent {
            machine.auth = source.auth;
            machine.key_path = source.key_path.or_else(|| filled(&login.key_path));
            return Ok(Login { machine, secret });
        }
    }
    machine.key_path = filled(&login.key_path);
    machine.auth = config::auth_without_secret(AuthMethod::PrivateKey, machine.key_path.as_deref());
    Ok(Login { machine, secret: None })
}

fn trust(work: &ServerWork, known: &mut KnownHosts, machine: &Machine, presented: &KnownHost) -> Result<()> {
    ssh::accept_presented(known, presented, &presented.fingerprint, &presented.key_type)?;
    known.save(&work.data_dir)?;
    let _ = client::pin_openssh_key(&work.data_dir, machine, presented);
    Ok(())
}

fn probe_key(machine: &Machine) -> Result<KnownHost> {
    client::probe_host_key(machine).map_err(|_| {
        Error::Other(format!(
            "{} did not answer on SSH port {}. Check the address and that the machine is on.",
            machine.host, machine.port
        ))
    })
}

struct Probe {
    session: Arc<dyn SshSession>,
    status: ServerInstallStatus,
    broken: bool,
    facts: Facts,
    seen: Seen,
}

fn probe(work: &ServerWork, login: &Login) -> Result<Probe> {
    let host = &login.machine.host;
    let (session, host_key) = work.ssh_pool.probe(&login.machine, login.secret.as_deref())?;
    let (version, facts) = platform::either(
        session.as_ref(),
        || run(&session, host, &agent_server::version_check_script(), 20).map(|out| (out, None)),
        |(out, _)| has_status(out),
        |found| {
            let out = windows::status(session.as_ref(), found)?;
            let facts = identity::parse_facts(&out);
            Ok((out, Some(facts)))
        },
    )?;
    let status = agent_server::parse_version_check(&version);
    let facts = facts.unwrap_or_else(|| {
        identity::parse_facts(&run(&session, host, &identity::facts_script(), 15).unwrap_or_default())
    });
    let seen = Seen {
        user: login.machine.user.clone(),
        identity: facts.identity.clone(),
        token_hashes: status.token_hashes.clone(),
        host_key,
    };
    Ok(Probe {
        session,
        status,
        broken: identity::is_broken(&version),
        facts,
        seen,
    })
}

fn has_status(stdout: &str) -> bool {
    stdout.lines().any(|line| line.trim().starts_with("status "))
}

/// On Windows only the installed program can store a token, so pairing waits for the install.
fn pairs_later(probe: &Probe) -> bool {
    !probe.status.installed && platform::known(probe.session.as_ref()).is_some_and(platform::Platform::is_windows)
}

fn remember_platform(conn: &Connection, probe: &Probe, machine: &Machine) {
    if let Some(found) = platform::known(probe.session.as_ref()) {
        let _ = platform::save(conn, &machine.id, found);
    }
}

fn ensure_identity(session: &Arc<dyn SshSession>, host: &str, fresh: &str) -> Result<String> {
    let script = identity::ensure_identity_script(fresh)?;
    platform::either(
        session.as_ref(),
        || run(session, host, &script, 10),
        |_| true,
        |found| windows::ctl_text(session.as_ref(), found, "identity", serde_json::json!({"fresh": fresh}), 15),
    )
}

fn remembered(conn: &Connection, known: &KnownHosts) -> Result<Vec<Remembered>> {
    agent_server::list_servers(conn, |_| false)?
        .into_iter()
        .map(|server| {
            Ok(Remembered {
                identity: identity::saved_identity(conn, &server.id)?,
                token_hash: if server.paired {
                    stored_token(conn, &server.id)
                        .map(|token| identity::token_hash(&token))
                        .unwrap_or_default()
                } else {
                    String::new()
                },
                host_key: known.find(&server.host, server.port).cloned(),
                server,
            })
        })
        .collect()
}

fn unchanged(server: &AgentServer, seen: &Seen) -> bool {
    seen.at(server) && server.user == seen.user
}

fn find<'a>(rows: &'a [Remembered], id: &str) -> Result<&'a Remembered> {
    rows.iter()
        .find(|row| row.server.id == id)
        .ok_or_else(|| Error::NotFound("server not found".into()))
}

/// Give the machine an id if it has none and remember it for this server.
/// An id remembered earlier is put back when the machine lost its own.
pub(super) fn record_identity(
    work: &ServerWork,
    conn: &Connection,
    machine: &Machine,
    server_id: &str,
) -> Result<()> {
    let saved = identity::saved_identity(conn, server_id)?;
    let fresh = if saved.is_empty() { identity::new_identity() } else { saved.clone() };
    let script = identity::ensure_identity_script(&fresh)?;
    let found = identity::parse_identity(&super::either_exec(work, machine, &script, 10, |session, host| {
        windows::ctl_text(session, host, "identity", serde_json::json!({"fresh": fresh}), 15)
    })?);
    if !found.is_empty() && found != saved {
        identity::remember_identity(conn, server_id, &found)?;
    }
    Ok(())
}

fn settle_identity(conn: &Connection, probe: &Probe, server_id: &str, keep: &str) {
    let mut found = probe.seen.identity.clone();
    if found.is_empty() && pairs_later(probe) {
        // The install after this writes the remembered id.
        found = keep.to_string();
    } else if found.is_empty() {
        let fresh = if keep.is_empty() { identity::new_identity() } else { keep.to_string() };
        found = ensure_identity(&probe.session, &probe.seen.host_key.host, &fresh)
            .map(|out| identity::parse_identity(&out))
            .unwrap_or_default();
    }
    let _ = identity::remember_identity(conn, server_id, &found);
}

fn wake(probe: &Probe) {
    if probe.status.installed && !probe.facts.running {
        if let Some(host) = platform::known(probe.session.as_ref()).filter(|host| host.is_windows()) {
            let _ = windows::start(probe.session.as_ref(), host);
            return;
        }
        let _ = run(
            &probe.session,
            &probe.seen.host_key.host,
            &format!("nohup {} --serve --data \"$HOME/.twanagent\" >/dev/null 2>&1 &", agent_server::BINARY_PATH),
            8,
        );
    }
}

fn install_offer(data_dir: &std::path::Path, facts: &Facts) -> (String, String) {
    if facts.os.is_empty() {
        return (String::new(), String::new());
    }
    match crate::remote::server_release::offered_version(data_dir, &facts.arch, &facts.os) {
        Ok(version) => (version, String::new()),
        Err(err) => (String::new(), err.to_string()),
    }
}

/// Look at an address without saving it: is TwanAgent there, and is it a server saved before?
/// `server_id` names the saved server the user wants to move here.
#[tauri::command(rename_all = "snake_case")]
pub async fn inspect_agent_server(
    state: State<'_, AppState>,
    login: ServerLogin,
    server_id: Option<String>,
) -> Result<InspectResult> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || inspect(&work, &login, filled(&server_id).as_deref())).await
}

fn inspect(work: &ServerWork, login: &ServerLogin, server_id: Option<&str>) -> Result<InspectResult> {
    let conn = super::work_db(work)?;
    let target = draft(login)?;
    let moving = server_id.map(|id| agent_server_by_id(&conn, id)).transpose()?;
    let presented = probe_key(&target)?;
    let mut known = KnownHosts::load(&work.data_dir);
    let decision = known.decide(&presented);
    if decision != HostKeyDecision::Trusted {
        let servers = agent_server::list_servers(&conn, |_| false)?;
        let twin = identity::servers_with_host_key(&known, &servers, &presented)
            .first()
            .map(|server| server.name.clone());
        let changed = matches!(decision, HostKeyDecision::Changed { .. });
        if twin.is_some() && !changed {
            // The same host key was already trusted at another address. Only that machine holds it.
            trust(work, &mut known, &target, &presented)?;
        } else {
            return Ok(InspectResult {
                host_prompt: Some(HostPrompt {
                    machine_id: String::new(),
                    host: presented.host,
                    port: presented.port,
                    key_type: presented.key_type,
                    fingerprint: presented.fingerprint,
                    changed,
                }),
                prompt_known: twin,
                inspection: None,
            });
        }
    }
    let login = resolve_login(&conn, &known, login, &presented, moving.as_ref())?;
    let probe = probe(work, &login)?;
    let rows = remembered(&conn, &known)?;
    let (installable, install_blocker) = install_offer(&work.data_dir, &probe.facts);

    let mut status = probe.status.clone();
    let presence = identity::presence(&status, probe.broken, &probe.facts);
    let clients = status.token_hashes.len();
    status.token_hashes.clear();
    if status.installed {
        status.update = agent_server::update_against(&status.version, &installable);
        status.available = if status.update { installable.clone() } else { String::new() };
    }

    let others: Vec<Remembered> = rows
        .iter()
        .filter(|row| Some(row.server.id.as_str()) != server_id)
        .cloned()
        .collect();
    let matched = identity::recognize(&others, &probe.seen).map(|(row, evidence)| {
        let same_address = probe.seen.at(&row.server);
        ServerMatch {
            server: row.server.clone(),
            evidence,
            same_address,
            saved_online: same_address || super::machine_reachable(&row.server.host, row.server.port),
        }
    });
    let occupant = others
        .iter()
        .find(|row| probe.seen.at(&row.server))
        .filter(|row| matched.as_ref().is_none_or(|hit| hit.server.id != row.server.id))
        .map(|row| row.server.clone());
    let check = match server_id {
        Some(id) => {
            let row = find(&rows, id)?;
            let verdict = identity::compare(row, &probe.seen);
            let (word, evidence) = match verdict {
                Verdict::Same(evidence) => ("same", Some(evidence)),
                Verdict::Different => ("different", None),
                Verdict::Unknown => ("unknown", None),
            };
            Some(ServerCheck {
                verdict: word,
                evidence,
                needs_confirmation: identity::needs_confirmation(verdict, unchanged(&row.server, &probe.seen)),
                paired: probe.seen.holds(&row.token_hash),
            })
        }
        None => None,
    };
    Ok(InspectResult {
        host_prompt: None,
        prompt_known: None,
        inspection: Some(ServerInspection {
            status,
            presence,
            os: probe.facts.os,
            arch: probe.facts.arch,
            hostname: probe.facts.hostname,
            identity: probe.facts.identity,
            fingerprint: probe.seen.host_key.fingerprint,
            elsewhere: probe.facts.elsewhere,
            projects: probe.facts.projects,
            providers: probe.facts.providers,
            clients,
            installable,
            install_blocker,
            known: matched,
            occupant,
            check,
        }),
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct VersionPreview {
    pub status: ServerInstallStatus,
    /// `installed`, `broken`, or `missing`.
    pub presence: &'static str,
    pub os: String,
    pub arch: String,
    pub installable: String,
    pub install_blocker: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HostCheck {
    pub key: KeyCheck,
    pub preview: Option<VersionPreview>,
    /// The version can be read now if the user asks for it.
    pub can_ask: bool,
    /// Why there is no preview.
    pub note: String,
    /// Reading the version was tried and failed. `can_ask` then offers another try.
    pub failed: bool,
}

fn preview_of(data_dir: &std::path::Path, stdout: &str) -> Result<VersionPreview> {
    if !stdout.lines().any(|line| line.trim().starts_with("status ")) {
        return Err(Error::Other("The machine did not say what is installed.".into()));
    }
    let facts = identity::parse_facts(stdout);
    let (installable, install_blocker) = install_offer(data_dir, &facts);
    let mut status = agent_server::parse_version_check(stdout);
    status.version = status.version.chars().filter(|c| !c.is_control()).take(80).collect();
    status.token_hashes.clear();
    status.paired = false;
    status.update = status.installed && agent_server::update_against(&status.version, &installable);
    status.available = if status.update { installable.clone() } else { String::new() };
    let presence = if status.installed {
        "installed"
    } else if identity::is_broken(stdout) {
        "broken"
    } else {
        "missing"
    };
    Ok(VersionPreview { status, presence, os: facts.os, arch: facts.arch, installable, install_blocker })
}

/// Check a host key that is not trusted yet and, when that is safe, read the installed version.
/// Saves nothing. `ask` is the user choosing to sign in to an unverified host with their key.
#[tauri::command(rename_all = "snake_case")]
pub async fn check_agent_host(
    state: State<'_, AppState>,
    login: ServerLogin,
    fingerprint: String,
    key_type: String,
    server_id: Option<String>,
    ask: Option<bool>,
) -> Result<HostCheck> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let target = draft(&login)?;
        let presented = probe_key(&target)?;
        if presented.fingerprint != fingerprint.trim() || presented.key_type != key_type.trim() {
            return Err(Error::Other("The host key changed while checking. Go back and connect again.".into()));
        }
        let known = KnownHosts::load(&work.data_dir);
        let changed = matches!(known.decide(&presented), HostKeyDecision::Changed { .. });
        let key = host_check::check_key(&target, &presented);
        let orb = identity::shared_host_key(&target.host);
        let script = agent_server::version_preview_script();
        let mut out = HostCheck { key, preview: None, can_ask: false, note: String::new(), failed: false };
        let read = if orb {
            // The OrbStack command line does not go through SSH, so the host key does not matter here.
            host_check::orb_output(&target.host, &target.user, &script)
                .ok_or_else(|| Error::Other("OrbStack could not read this machine.".into()))
        } else {
            let conn = super::work_db(&work)?;
            let moving = filled(&server_id).map(|id| agent_server_by_id(&conn, &id)).transpose()?;
            let resolved = resolve_login(&conn, &known, &login, &presented, moving.as_ref());
            let password = match &resolved {
                Ok(found) => found.machine.auth == AuthMethod::Password && found.secret.is_some(),
                Err(_) => true,
            };
            let access = host_check::access(out.key.verdict, changed, password);
            let asked = ask.unwrap_or(false);
            if access == Access::Never || (access == Access::OnRequest && !asked) {
                out.can_ask = access == Access::OnRequest;
                out.note = match access {
                    Access::OnRequest => "Reading it now signs in with your SSH key before you trust this machine.",
                    _ if changed || out.key.verdict == KeyVerdict::Mismatch => "Not checked while the host key is in doubt.",
                    _ => "Your password is only sent after you trust this machine.",
                }
                .into();
                return Ok(out);
            }
            let found = resolved?;
            client::connect_once(&found.machine, found.secret.as_deref(), &presented)
                .map_err(|err| {
                    // The machine answered a moment ago, so it is most likely the login that failed.
                    if client::host_did_not_answer(&err.to_string()) {
                        Error::Other("Could not sign in over SSH. Check that your SSH key works on this machine.".into())
                    } else {
                        err
                    }
                })
                .and_then(|session| {
                let session: Arc<dyn SshSession> = Arc::from(session);
                platform::either(
                    session.as_ref(),
                    || run(&session, &target.host, &format!("sh -c {}", ssh::shell_single_quote(&script)), 20),
                    |out| has_status(out),
                    |_| windows::preview(session.as_ref()),
                )
            })
        };
        match read.and_then(|stdout| preview_of(&work.data_dir, &stdout)) {
            Ok(preview) => out.preview = Some(preview),
            Err(err) => {
                out.note = err.to_string();
                out.failed = true;
                out.can_ask = true;
            }
        }
        Ok(out)
    })
    .await
}

/// Trust the host key shown for an address that is not saved yet.
#[tauri::command(rename_all = "snake_case")]
pub async fn trust_agent_host(
    state: State<'_, AppState>,
    login: ServerLogin,
    fingerprint: String,
    key_type: String,
) -> Result<()> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let machine = draft(&login)?;
        let probed = probe_key(&machine)?;
        let mut known = KnownHosts::load(&work.data_dir);
        ssh::accept_presented(&mut known, &probed, &fingerprint, &key_type)?;
        known.save(&work.data_dir)?;
        let _ = client::pin_openssh_key(&work.data_dir, &machine, &probed);
        Ok(())
    })
    .await
}

fn trusted_login(work: &ServerWork, conn: &Connection, login: &ServerLogin, moving: Option<&AgentServer>) -> Result<Login> {
    let target = draft(login)?;
    let known = KnownHosts::load(&work.data_dir);
    let presented = known
        .find(&target.host, target.port)
        .filter(|key| known.stored_host_is_trusted(&key.host, key.port))
        .ok_or_else(|| Error::Other("Confirm the host key before connecting to this server.".into()))?;
    // The connection below refuses any key but this one.
    resolve_login(conn, &known, login, presented, moving)
}

fn new_machine(login: &Login) -> NewMachine {
    NewMachine {
        name: String::new(),
        user: login.machine.user.clone(),
        host: login.machine.host.clone(),
        port: login.machine.port,
        auth: login.machine.auth,
        key_path: login.machine.key_path.clone(),
    }
}

fn store_secret(machine: &Machine, previous: Option<&Machine>, secret: Option<&str>) -> Result<()> {
    match (&machine.secret_account, secret) {
        (Some(account), Some(secret)) => crate::secrets::set_ssh_secret(account, secret),
        _ => {
            if let Some(account) = previous.and_then(|row| row.secret_account.as_deref()) {
                let _ = crate::secrets::delete_ssh_secret(account);
            }
            Ok(())
        }
    }
}

/// Save a checked address as a new server and pair with it. Clients already paired there stay.
#[tauri::command(rename_all = "snake_case")]
pub async fn add_agent_server(state: State<'_, AppState>, name: String, login: ServerLogin) -> Result<AgentServer> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let login = trusted_login(&work, &conn, &login, None)?;
        let (host, port) = (login.machine.host.clone(), login.machine.port);
        if let Some(other) = agent_server::server_by_host(&conn, &host, port)? {
            return Err(Error::Conflict(format!("{host} is already saved as {}.", other.name)));
        }
        let name = if name.trim().is_empty() { host.clone() } else { config::validate_name(&name)? };
        let probe = probe(&work, &login)?;
        let existing = config::machine_by_host(&conn, &host, port)?;
        let mut fields = new_machine(&login);
        let machine = match &existing {
            Some(row) => {
                fields.name = row.name.clone();
                config::update_machine(&conn, row, fields, login.secret.is_some())?
            }
            None => {
                fields.name = identity::free_machine_name(&conn, &host, port, "")?;
                config::insert_machine(&conn, fields)?
            }
        };
        store_secret(&machine, existing.as_ref(), login.secret.as_deref())?;
        work.ssh_pool.drop_machine(&machine.id);
        remember_platform(&conn, &probe, &machine);
        let server = agent_server::insert_server(
            &conn,
            NewAgentServer {
                name,
                user: machine.user.clone(),
                host,
                port,
                machine_id: Some(machine.id.clone()),
            },
        )?;
        if !pairs_later(&probe) {
            if let Err(err) = write_token_mode(&work, &machine, &server.id, "add") {
                let _ = agent_server::delete_server(&conn, &server.id);
                return Err(err);
            }
        }
        settle_identity(&conn, &probe, &server.id, "");
        let _ = agent_server::set_server_provider_keys(&conn, &server.id, &probe.facts.providers);
        wake(&probe);
        agent_server_by_id(&conn, &server.id)
    })
    .await
}

/// Point a saved server at a new address or login. Its projects and chats come along.
/// A machine that is not recognizably the same server needs `allow_mismatch`.
#[tauri::command(rename_all = "snake_case")]
pub async fn repoint_agent_server(
    state: State<'_, AppState>,
    id: String,
    login: ServerLogin,
    allow_mismatch: Option<bool>,
) -> Result<AgentServer> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = agent_server_by_id(&conn, &id)?;
        let login = trusted_login(&work, &conn, &login, Some(&server))?;
        let probe = probe(&work, &login)?;
        let rows = remembered(&conn, &KnownHosts::load(&work.data_dir))?;
        let row = find(&rows, &id)?;
        let verdict = identity::compare(row, &probe.seen);
        if identity::needs_confirmation(verdict, unchanged(&server, &probe.seen)) && !allow_mismatch.unwrap_or(false) {
            return Err(Error::Conflict(format!(
                "{} could not be confirmed as {}. Check the address again.",
                login.machine.host, server.name
            )));
        }
        let current = machine_of(&conn, &server)?;
        let shift = || identity::move_server(&conn, &server, current.as_ref(), new_machine(&login), login.secret.is_some());
        // Moving to another machine leaves the old one's mobile access behind.
        let moved = if identity::needs_confirmation(verdict, unchanged(&server, &probe.seen)) {
            crate::owner::removing(&work.data_dir, &id, crate::owner::Removal::Move, true, None, shift)?
        } else {
            shift()?
        };
        let machine = moved.machine;
        store_secret(&machine, current.as_ref(), login.secret.as_deref())?;
        for other in &moved.absorbed {
            if let Some(account) = other.secret_account.as_deref() {
                let _ = crate::secrets::delete_ssh_secret(account);
            }
            work.ssh_pool.drop_machine(&other.id);
            crate::remote::hosted::drop_live_tunnel(&other.id);
        }
        work.ssh_pool.drop_machine(&machine.id);
        remember_platform(&conn, &probe, &machine);
        let paired = if probe.seen.holds(&row.token_hash) {
            Ok(())
        } else if pairs_later(&probe) {
            // The old token belongs to the old machine. Installing here pairs again.
            let _ = crate::secrets::delete_agent_token(&id);
            agent_server::clear_server_token(&conn, &id)
        } else {
            write_token_mode(&work, &machine, &id, "add")
        };
        let same = matches!(verdict, Verdict::Same(_));
        settle_identity(&conn, &probe, &id, if same { &row.identity } else { "" });
        let _ = agent_server::set_server_provider_keys(&conn, &id, &probe.facts.providers);
        wake(&probe);
        let token = stored_token(&conn, &id).ok();
        crate::remote::hosted::retarget_machine(&machine, login.secret.as_deref(), token.as_deref());
        paired?;
        agent_server_by_id(&conn, &id)
    })
    .await
}

/// Which discovered addresses present the host key of a saved server. No login is attempted.
#[tauri::command(rename_all = "snake_case")]
pub async fn recognize_agent_hosts(state: State<'_, AppState>, hosts: Vec<HostAddress>) -> Result<Vec<RecognizedHost>> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let known = KnownHosts::load(&work.data_dir);
        let servers: Vec<AgentServer> = agent_server::list_servers(&conn, |_| false)?
            .into_iter()
            .filter(|server| !identity::shared_host_key(&server.host) && known.find(&server.host, server.port).is_some())
            .collect();
        if servers.is_empty() {
            return Ok(Vec::new());
        }
        let todo: Vec<HostAddress> = hosts
            .into_iter()
            .filter(|row| !identity::shared_host_key(&row.host))
            .filter(|row| !servers.iter().any(|s| s.host.eq_ignore_ascii_case(&row.host) && s.port == row.port))
            .take(48)
            .collect();
        let mut out = Vec::new();
        for batch in todo.chunks(8) {
            let found: Vec<Option<RecognizedHost>> = std::thread::scope(|scope| {
                let jobs: Vec<_> = batch
                    .iter()
                    .map(|row| {
                        let (known, servers) = (&known, &servers);
                        scope.spawn(move || {
                            let keys = client::scan_host_keys(&row.host, row.port);
                            let hit = keys
                                .iter()
                                .find_map(|key| identity::servers_with_host_key(known, servers, key).first().copied())?;
                            Some(RecognizedHost {
                                host: row.host.clone(),
                                port: row.port,
                                server_id: hit.id.clone(),
                            })
                        })
                    })
                    .collect();
                jobs.into_iter().filter_map(|job| job.join().ok()).collect()
            });
            out.extend(found.into_iter().flatten());
        }
        Ok(out)
    })
    .await
}
