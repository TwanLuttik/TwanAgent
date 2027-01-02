use tauri::{AppHandle, Emitter, Manager, State};

use super::super::config::{self, AuthMethod, Machine, NewMachine, RemoteProject};
use super::super::ssh::{HostKeyDecision, HostPrompt, KnownHost, KnownHosts};
use super::super::winproj::Host as WinHost;
use super::ServerWork;
use crate::error::{Error, Result};
use crate::state::AppState;

#[tauri::command(rename_all = "snake_case")]
pub async fn discover_ssh(app: AppHandle) -> Result<Vec<super::super::discover::LanHost>> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app_emit = app.clone();
    let scan = tokio::spawn(async move {
        let _ = super::super::discover::scan_ssh_stream(tx).await;
    });
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    while let Some(host) = rx.recv().await {
        if !seen.insert(host.host.clone()) {
            continue;
        }
        let _ = app_emit.emit("dev-ssh-found", &host);
        found.push(host);
    }
    let _ = scan.await;
    Ok(found)
}

#[tauri::command(rename_all = "snake_case")]
pub fn ssh_defaults() -> super::super::discover::SshDefaults {
    super::super::discover::ssh_defaults()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn remote_home(app: AppHandle, id: String) -> Result<String> {
    crate::state::run_with_state(app, move |state| remote_home_now(state, id)).await
}

fn remote_home_now(state: &AppState, id: String) -> Result<String> {
    let conn = super::open_db(&state)?;
    let machine = config::machine_by_id(&conn, &id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let session = state.ssh_pool.session(&machine, secret.as_deref())?;
    super::super::platform::either(
        session.as_ref(),
        || {
            let out = state.ssh_pool.exec(
                &machine,
                secret.as_deref(),
                &super::super::ssh::ExecRequest {
                    cwd: "/".into(),
                    command: "printf %s \"$HOME\"".into(),
                    timeout_secs: 15,
                },
            )?;
            let home = out.stdout.trim();
            if !home.starts_with('/') || home.contains('\n') {
                return Err(Error::Other(
                    "could not read the home folder on that server".into(),
                ));
            }
            Ok(home.to_string())
        },
        |_| true,
        |host| WinHost::new(session.as_ref(), host).home(),
    )
}

/// Run a project step through ctl when the path is a Windows one.
fn on_windows(
    work: &ServerWork,
    machine: &config::Machine,
    path: &str,
    step: impl FnOnce(&WinHost) -> Result<String>,
) -> Result<Option<String>> {
    if !config::is_windows_path(path) {
        let saved = super::super::platform::load(&*super::work_db(work)?, &machine.id)?
                .is_some_and(|found| found.is_windows());
        if saved && super::super::platform::detect(super::session_on(work, machine)?.as_ref())?.is_windows() {
            return Err(Error::Other("use a Windows path such as C:/projects/app on this machine".into()));
        }
        return Ok(None);
    }
    let secret = super::machine_secret(machine);
    super::super::winproj::with(&work.ssh_pool, machine, secret.as_deref(), step).map(Some)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_machines(app: AppHandle) -> Result<Vec<Machine>> {
    crate::state::run_with_state(app, |state| config::list_machines(&*super::open_db(state)?))
        .await
}

/// Size and live usage for the cloud-machine hover card.
#[tauri::command(rename_all = "snake_case")]
pub async fn machine_card(
    state: State<'_, AppState>,
    host: String,
    port: u16,
) -> Result<super::super::machine_card::MachineCard> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || super::super::machine_card::load(&work, &host, port)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn save_machine(
    state: State<'_, AppState>,
    name: String,
    user: String,
    host: String,
    port: Option<u16>,
    auth: String,
    key_path: Option<String>,
    secret: Option<String>,
) -> Result<Machine> {
    let method = AuthMethod::parse(&auth)?;
    let secret = secret.filter(|s| !s.trim().is_empty());
    let conn = super::open_db(&state)?;
    let port = port.unwrap_or(22);
    let host_key = config::validate_host(&host).unwrap_or_else(|_| host.clone());
    let existing = config::machine_by_host(&conn, &host_key, port)?
        .or(config::machine_by_name(&conn, name.trim())?);
    // An empty password on a new login means "use the key this Mac already has".
    // On a saved login it means "keep the secret already stored".
    let method = config::auth_for_update(
        existing.as_ref(),
        method,
        key_path.as_deref(),
        secret.is_some(),
    );
    let created = existing.is_none();
    let previous_secret = existing.as_ref().and_then(|row| row.secret_account.clone());
    let keep_secret = secret.is_some() || existing.as_ref().is_some_and(|row| row.auth == method);
    let machine = config::upsert_machine_keeping_secret(
        &conn,
        NewMachine {
            name,
            user,
            host,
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
            // A failed update must not delete the machine that already existed.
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
    Ok(machine)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_machine(app: AppHandle, id: String, force: Option<bool>) -> Result<()> {
    crate::state::run_with_state(app, move |state| {
        // Without this login, revocations can't reach the server behind it.
        crate::owner::unlinking(&state.data_dir, &id, force.unwrap_or(false), || delete_machine_now(state, id.clone()))
    })
    .await
}

fn delete_machine_now(state: &AppState, id: String) -> Result<()> {
    let conn = super::open_db(&state)?;
    let projects = config::list_remote_projects(&conn)?;
    for project in projects.iter().filter(|p| p.machine_id == id) {
        let _ = super::super::mount::unmount(std::path::Path::new(&project.mount_path));
    }
    super::super::conv_cache::clear_machine_copies(&conn, &id);
    let secrets = config::delete_machine(&conn, &id)?;
    for account in secrets {
        let _ = crate::secrets::delete_ssh_secret(&account);
    }
    state.ssh_pool.drop_machine(&id);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_remote_projects(app: AppHandle) -> Result<Vec<RemoteProject>> {
    crate::state::run_with_state(app, |state| {
        config::list_remote_projects(&*super::open_db(state)?)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn test_machine(app: AppHandle, id: String) -> Result<super::TestMachineResult> {
    crate::state::run_with_state(app, move |state| {
        let machine = config::machine_by_id(&*super::open_db(state)?, &id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        probe(state, &machine)
    })
    .await
}

#[derive(Debug, serde::Serialize)]
pub struct TestMachineResult {
    pub ok: bool,
    pub message: String,
    pub host_prompt: Option<HostPrompt>,
}

fn probe(state: &AppState, machine: &Machine) -> Result<super::TestMachineResult> {
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let (_session, presented) = state.ssh_pool.probe(machine, secret.as_deref())?;
    let known = KnownHosts::load(&state.data_dir);
    match known.decide(&presented) {
        HostKeyDecision::Trusted => Ok(super::TestMachineResult {
            ok: true,
            message: format!("Host key for {} is trusted.", machine.host),
            host_prompt: None,
        }),
        HostKeyDecision::Unknown(host) => Ok(super::TestMachineResult {
            ok: false,
            message: "Confirm this host key before connecting.".into(),
            host_prompt: Some(prompt(machine, &host, false)),
        }),
        HostKeyDecision::Changed { presented, .. } => Ok(super::TestMachineResult {
            ok: false,
            message: "The host key changed. Connection was refused.".into(),
            host_prompt: Some(prompt(machine, &presented, true)),
        }),
    }
}

fn prompt(machine: &Machine, host: &KnownHost, changed: bool) -> HostPrompt {
    HostPrompt {
        machine_id: machine.id.clone(),
        host: host.host.clone(),
        port: host.port,
        key_type: host.key_type.clone(),
        fingerprint: host.fingerprint.clone(),
        changed,
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn accept_host(
    app: AppHandle,
    machine_id: String,
    fingerprint: String,
    key_type: String,
) -> Result<()> {
    crate::state::run_with_state(app, move |state| {
        accept_host_now(state, machine_id, fingerprint, key_type)
    })
    .await
}

fn accept_host_now(
    state: &AppState,
    machine_id: String,
    fingerprint: String,
    key_type: String,
) -> Result<()> {
    let conn = super::open_db(&state)?;
    let machine = config::machine_by_id(&conn, &machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let fingerprint = fingerprint.trim();
    if fingerprint.is_empty() {
        return Err(Error::Other("fingerprint is empty".into()));
    }
    // The webview can only accept the key the server presents now, not a fingerprint it invented.
    let probed = super::super::client::probe_host_key(&machine)?;
    let mut known = KnownHosts::load(&state.data_dir);
    super::super::ssh::accept_presented(&mut known, &probed, fingerprint, key_type.trim())?;
    known.save(&state.data_dir)?;
    let _ = super::super::client::pin_openssh_key(&state.data_dir, &machine, &probed);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn clone_remote_repo(
    app: AppHandle,
    url: String,
    machine_id: String,
    remote_path: String,
) -> Result<String> {
    let state = app.state::<AppState>();
    let work = super::server_work(&state);
    let url = crate::workspace::projects::validate_git_url_public(&url)?.to_string();
    let remote_path = config::validate_remote_path(&remote_path)?;
    let name = remote_path
        .rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or("project")
        .to_string();
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let machine = config::machine_by_id(&conn, &machine_id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        require_trusted_host(&work, &machine)?;
        if let Some(made) = on_windows(&work, &machine, &remote_path, |host| host.clone_repo(&url, &remote_path))? {
            return register_remote_project(&app, &machine, &name, &made);
        }
        let command = super::super::mount::clone_remote_command(&remote_path, &url)?;
        let _ = super::require_exec(&work, &machine, &command, 600)?;
        register_remote_project(&app, &machine, &name, &remote_path)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_remote_project(
    app: AppHandle,
    name: String,
    machine_id: String,
    remote_path: String,
) -> Result<String> {
    let state = app.state::<AppState>();
    let remote_path = config::validate_remote_path(&remote_path)?;
    let name = config::validate_name(&name)?;
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let machine = config::machine_by_id(&conn, &machine_id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        require_trusted_host(&work, &machine)?;
        if let Some(made) = on_windows(&work, &machine, &remote_path, |host| host.create(&remote_path))? {
            return register_remote_project(&app, &machine, &name, &made);
        }
        let _ = super::require_exec(
            &work,
            &machine,
            &super::super::mount::mkdir_remote_command(&remote_path)?,
            30,
        )?;
        register_remote_project(&app, &machine, &name, &remote_path)
    })
    .await
}

fn require_trusted_host(work: &ServerWork, machine: &config::Machine) -> Result<()> {
    let known = KnownHosts::load(&work.data_dir);
    if known.stored_host_is_trusted(&machine.host, machine.port) {
        return Ok(());
    }
    Err(Error::Other(
        "Confirm the host key before creating a project on this server.".into(),
    ))
}

fn register_remote_project(
    app: &AppHandle,
    machine: &config::Machine,
    name: &str,
    remote_path: &str,
) -> Result<String> {
    let state = app.state::<AppState>();
    let conn = super::open_db(&state)?;
    // Opening a folder that already exists on the server must not add a second sidebar row.
    if let Some(existing) = config::list_remote_projects(&conn)?
        .into_iter()
        .find(|row| row.machine_id == machine.id && config::same_remote_path(&row.remote_path, remote_path))
    {
        let mount = std::path::PathBuf::from(&existing.mount_path);
        super::super::mount::ensure_mount_point(&mount)?;
        let canon = state.register_workspace(app, &mount)?;
        let conn = super::open_db(&state)?;
        let _ = crate::appdb::add_project_named(&conn, &canon, Some(name));
        return Ok(crate::workspace::path_string(&canon));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let mount = super::super::mount::mount_dir(&state.data_dir, &id);
    super::super::mount::ensure_mount_point(&mount)?;
    // The project stays on the server. File tools use SSH, so macOS does not get a mounted drive.
    let _ = super::super::mount::unmount(&mount);
    let _project = config::insert_remote_project(&conn, &machine.id, name, remote_path, &mount)?;
    let canon = state.register_workspace(app, &mount)?;
    let conn = super::open_db(&state)?;
    let _ = crate::appdb::add_project_named(&conn, &canon, Some(name));
    Ok(crate::workspace::path_string(&canon))
}

/// Copy the open folder onto a paired server and open that copy as the project.
#[tauri::command(rename_all = "snake_case")]
pub async fn seed_project_on_server(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace: String,
    server_id: String,
) -> Result<super::super::seed::SeededProject> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let root = crate::workspace::paths::expand_folder_path(&workspace)?;
        if !root.is_dir() {
            return Err(Error::Other("open a project folder first".into()));
        }
        let conn = super::work_db(&work)?;
        let server = super::servers::agent_server_by_id(&conn, &server_id)?;
        if !server.paired {
            return Err(Error::Other(
                "Pair this server before sending a message.".into(),
            ));
        }
        let machine = super::machine_for_server(&work, &server)?;
        require_trusted_host(&work, &machine)?;
        let home = super::either_exec(&work, &machine, "printf %s \"$HOME\"", 15, |session, host| {
            WinHost::new(session, host).home()
        })?;
        let home = home.trim();
        let folder = root
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("project");
        if config::is_windows_path(home) {
            let name = super::super::seed::seed_name(folder)?;
            super::super::seed::seed_remote_dir(home, folder)?;
            let secret = super::machine_secret(&machine);
            let session = work.ssh_pool.fresh(&machine, secret.as_deref())?;
            let made = WinHost::on(session.as_ref())?.seed(&root, &name)?;
            let workspace = register_remote_project(&app, &machine, &name, &made)?;
            return Ok(super::super::seed::SeededProject { workspace, name });
        }
        if !home.starts_with('/') || home.contains('\n') {
            return Err(Error::Other(
                "could not read the home folder on that server".into(),
            ));
        }
        let remote_path = super::super::seed::seed_remote_dir(home, folder)?;
        let name = super::super::seed::seed_name(folder)?;
        let bytes = super::super::seed::gzip_project(&root)?;
        let command = super::super::seed::seed_extract_command(&remote_path)?;
        let secret = super::machine_secret(&machine);
        let session = work.ssh_pool.fresh(&machine, secret.as_deref())?;
        let made = session.exec_with_stdin(
            &super::super::ssh::ExecRequest {
                cwd: "/".into(),
                command,
                timeout_secs: 600,
            },
            &bytes,
            &mut |_| {},
        )?;
        if !super::super::ssh::command_succeeded(made.exit_code, made.timed_out) {
            if made.timed_out {
                return Err(Error::Other(format!(
                    "timed out copying the project to {}",
                    machine.host
                )));
            }
            let detail = made.stderr.trim();
            return Err(Error::Other(if detail.is_empty() {
                format!("could not unpack the project on {}", machine.host)
            } else {
                detail.chars().take(240).collect()
            }));
        }
        let workspace = register_remote_project(&app, &machine, &name, &remote_path)?;
        Ok(super::super::seed::SeededProject { workspace, name })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn workspace_remote(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<super::WorkspaceRemote>> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let root = crate::workspace::paths::expand_folder_path(&workspace)?;
        let conn = super::work_db(&work)?;
        let Some(project) = config::remote_project_by_mount(&conn, &root)? else {
            return Ok(None);
        };
        let machine = config::machine_by_id(&conn, &project.machine_id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        let online = machine_reachable(&machine.host, machine.port);
        let paired_server =
            super::super::agent_server::server_by_host(&conn, &machine.host, machine.port)?;
        // The file on the server is the truth. The local note is only a fallback when SSH cannot answer.
        let providers = super::servers::provider_keys_on_server(
            &work,
            &machine,
            paired_server.as_ref(),
            &conn,
        )?;
        let paired = paired_server.as_ref().is_some_and(|server| server.paired);
        Ok(Some(super::WorkspaceRemote {
            machine_id: machine.id,
            machine_name: machine.name,
            host: machine.host,
            user: machine.user,
            port: machine.port,
            remote_path: project.remote_path,
            project_name: project.name,
            online,
            providers,
            paired,
        }))
    })
    .await
}

/// Open the SSH session before the file tree asks for it.
/// File tools share one channel, so the first login would otherwise stall the window.
#[tauri::command(rename_all = "snake_case")]
pub async fn warm_workspace_link(state: State<'_, AppState>, workspace: String) -> Result<bool> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let root = crate::workspace::paths::expand_folder_path(&workspace)?;
        let conn = super::work_db(&work)?;
        let Some(project) = config::remote_project_by_mount(&conn, &root)? else {
            return Ok(false);
        };
        let machine = config::machine_by_id(&conn, &project.machine_id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        if !machine_reachable(&machine.host, machine.port) {
            return Ok(false);
        }
        let secret = super::machine_secret(&machine);
        let _session = work.ssh_pool.session(&machine, secret.as_deref())?;
        // The live socket has to belong to the process that will run the turn.
        // Starting it here means the first send does not have to wait for it.
        super::super::hosted::start_resident(&work.ssh_pool, &machine, secret.as_deref());
        Ok(true)
    })
    .await
}

#[derive(Debug, serde::Serialize)]
pub struct WorkspaceRemote {
    pub machine_id: String,
    pub machine_name: String,
    pub host: String,
    pub user: String,
    pub port: u16,
    pub remote_path: String,
    pub project_name: String,
    pub online: bool,
    /// Provider ids whose keys were copied onto the paired TwanAgent server. Empty when none were.
    pub providers: Vec<String>,
    /// The machine has a paired `twanagent-server`. Chats for this project run there.
    #[serde(default)]
    pub paired: bool,
}

/// Up check, before any SSH login. The SSH port is the signal.
/// An address is connected directly. A name is resolved on another thread so a stuck
/// resolver cannot hold the check. Ping is not used: Tailscale peers often drop it,
/// and waiting for that echo made a live server look down for several seconds.
pub fn machine_reachable(host: &str, port: u16) -> bool {
    let host = host.trim();
    if host.is_empty() || port == 0 {
        return false;
    }
    if super::super::identity::shared_host_key(host) {
        return super::super::host_check::orb_reachable(host);
    }
    let Some(addr) = reach_addr(host, port) else {
        return false;
    };
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(800)).is_ok()
}

fn reach_addr(host: &str, port: u16) -> Option<std::net::SocketAddr> {
    if let Ok(addr) = format!("{host}:{port}").parse::<std::net::SocketAddr>() {
        return Some(addr);
    }
    use std::net::ToSocketAddrs;
    let host = host.to_string();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("twanagent-reach".into())
        .spawn(move || {
            let found = format!("{host}:{port}")
                .to_socket_addrs()
                .ok()
                .and_then(|mut addrs| addrs.next());
            let _ = tx.send(found);
        })
        .ok();
    rx.recv_timeout(std::time::Duration::from_millis(800))
        .ok()
        .flatten()
}

#[cfg(test)]
mod reach_tests {
    use super::machine_reachable;

    #[test]
    fn an_open_port_is_up_without_waiting_on_ping() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let started = std::time::Instant::now();
        assert!(machine_reachable("127.0.0.1", port));
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
    }

    #[test]
    fn a_closed_port_is_down() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(!machine_reachable("127.0.0.1", port));
    }

    #[test]
    fn a_blank_host_is_down() {
        assert!(!machine_reachable("  ", 22));
        assert!(!machine_reachable("127.0.0.1", 0));
    }
}
