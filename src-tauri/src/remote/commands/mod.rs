mod capabilities;
mod machines;
mod servers;
mod setup;

use super::config::{self, Machine};
use crate::error::{Error, Result};
use crate::state::AppState;

pub(super) fn open_db(state: &AppState) -> Result<crate::appdb::Conn> {
    crate::appdb::open(&state.data_dir)
}

/// What a background server check needs. `AppState` itself is not moved off the command thread.
pub(super) struct ServerWork {
    pub(super) data_dir: std::path::PathBuf,
    pub(super) ssh_pool: std::sync::Arc<super::ssh::Pool>,
}

pub(super) fn server_work(state: &AppState) -> ServerWork {
    ServerWork {
        data_dir: state.data_dir.clone(),
        ssh_pool: state.ssh_pool.clone(),
    }
}

pub(super) fn work_db(work: &ServerWork) -> Result<crate::appdb::Conn> {
    crate::appdb::open(&work.data_dir)
}

pub(super) fn machine_secret(machine: &Machine) -> Option<String> {
    machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret)
}

pub(super) fn exec_on(
    work: &ServerWork,
    machine: &Machine,
    command: &str,
    timeout_secs: u64,
) -> Result<super::ssh::ExecResult> {
    let secret = machine_secret(machine);
    work.ssh_pool.exec(
        machine,
        secret.as_deref(),
        &super::ssh::ExecRequest {
            cwd: "/".into(),
            command: command.to_string(),
            timeout_secs,
        },
    )
}

pub(super) fn session_on(work: &ServerWork, machine: &Machine) -> Result<std::sync::Arc<dyn super::ssh::SshSession>> {
    let secret = machine_secret(machine);
    work.ssh_pool.session(machine, secret.as_deref())
}

/// Run a Unix script, or its Windows counterpart on a Windows host.
pub(super) fn either_exec(
    work: &ServerWork,
    machine: &Machine,
    command: &str,
    timeout_secs: u64,
    windows: impl FnOnce(&dyn super::ssh::SshSession, super::platform::Platform) -> Result<String>,
) -> Result<String> {
    let session = session_on(work, machine)?;
    super::platform::either(
        session.as_ref(),
        || require_exec(work, machine, command, timeout_secs),
        |_| true,
        |host| windows(session.as_ref(), host),
    )
}

/// The installed version and pairing hashes, on any system.
pub(super) fn version_check(work: &ServerWork, machine: &Machine) -> Result<String> {
    either_exec(work, machine, &super::agent_server::version_check_script(), 20, super::windows::status)
}

pub(super) fn require_exec(
    work: &ServerWork,
    machine: &Machine,
    command: &str,
    timeout_secs: u64,
) -> Result<String> {
    let made = exec_on(work, machine, command, timeout_secs)?;
    if !super::ssh::command_succeeded(made.exit_code, made.timed_out) {
        if made.timed_out {
            return Err(Error::Other(format!(
                "timed out talking to {}",
                machine.host
            )));
        }
        let detail = made.stderr.trim();
        let out = made.stdout.trim();
        return Err(Error::Other(if !detail.is_empty() {
            detail.to_string()
        } else if !out.is_empty() {
            out.chars().take(240).collect()
        } else {
            format!("command failed on {}", machine.host)
        }));
    }
    Ok(made.stdout)
}

pub(super) fn machine_for_server(
    work: &ServerWork,
    server: &super::agent_server::AgentServer,
) -> Result<Machine> {
    let conn = work_db(work)?;
    if let Some(id) = server.machine_id.as_deref() {
        if let Some(machine) = config::machine_by_id(&conn, id)? {
            return Ok(machine);
        }
    }
    let rows = config::list_machines(&conn)?;
    rows.into_iter()
        .find(|row| row.host.eq_ignore_ascii_case(&server.host) && row.port == server.port)
        .ok_or_else(|| Error::NotFound("sign in to this server again before installing".into()))
}

pub use machines::{
    __cmd__accept_host, __cmd__clone_remote_repo, __cmd__create_remote_project,
    __cmd__delete_machine, __cmd__discover_ssh, __cmd__list_machines, __cmd__list_remote_projects,
    __cmd__machine_card, __cmd__remote_home, __cmd__save_machine, __cmd__seed_project_on_server,
    __cmd__ssh_defaults, __cmd__test_machine, __cmd__warm_workspace_link, __cmd__workspace_remote,
    __tauri_command_name_accept_host, __tauri_command_name_clone_remote_repo,
    __tauri_command_name_create_remote_project, __tauri_command_name_delete_machine,
    __tauri_command_name_discover_ssh, __tauri_command_name_list_machines,
    __tauri_command_name_list_remote_projects, __tauri_command_name_machine_card,
    __tauri_command_name_remote_home, __tauri_command_name_save_machine,
    __tauri_command_name_seed_project_on_server, __tauri_command_name_ssh_defaults,
    __tauri_command_name_test_machine, __tauri_command_name_warm_workspace_link,
    __tauri_command_name_workspace_remote, accept_host, clone_remote_repo, create_remote_project,
    delete_machine, discover_ssh, list_machines, list_remote_projects, machine_card,
    machine_reachable, remote_home, save_machine, seed_project_on_server, ssh_defaults,
    test_machine, warm_workspace_link, workspace_remote, TestMachineResult, WorkspaceRemote,
};

pub use capabilities::{
    __cmd__server_capabilities, __cmd__sync_server_capabilities, __cmd__workspace_capabilities,
    __cmd__workspace_server_id, __cmd__write_workspace_grok_config,
    __tauri_command_name_server_capabilities, __tauri_command_name_sync_server_capabilities,
    __tauri_command_name_workspace_capabilities, __tauri_command_name_workspace_server_id,
    __tauri_command_name_write_workspace_grok_config, server_capabilities,
    sync_server_capabilities, workspace_capabilities, workspace_server_id,
    write_workspace_grok_config, RemoteCapabilities, RemoteSkillFile,
};

pub use servers::{
    __cmd__watch_server_host, __tauri_command_name_watch_server_host, watch_server_host,
    __cmd__server_github_token, __tauri_command_name_server_github_token, server_github_token,
    __cmd__agent_server_online, __cmd__agent_server_status, __cmd__copy_server_provider_keys,
    __cmd__install_agent_binary, __cmd__install_agent_server, __cmd__install_server_git,
    __cmd__list_agent_servers, __cmd__pair_agent_server, __cmd__probe_agent_server,
    __cmd__remove_agent_server, __cmd__rename_agent_server, __cmd__server_clis, __cmd__server_git,
    __cmd__server_host, __cmd__server_projects, __cmd__server_provider_keys, __cmd__server_storage,
    __cmd__update_server_cli, __tauri_command_name_agent_server_online,
    __tauri_command_name_agent_server_status, __tauri_command_name_copy_server_provider_keys,
    __tauri_command_name_install_agent_binary, __tauri_command_name_install_agent_server,
    __tauri_command_name_install_server_git, __tauri_command_name_list_agent_servers,
    __tauri_command_name_pair_agent_server, __tauri_command_name_probe_agent_server,
    __tauri_command_name_remove_agent_server, __tauri_command_name_rename_agent_server,
    __tauri_command_name_server_clis, __tauri_command_name_server_git,
    __tauri_command_name_server_host, __tauri_command_name_server_projects,
    __tauri_command_name_server_provider_keys, __tauri_command_name_server_storage,
    __tauri_command_name_update_server_cli, agent_server_online, agent_server_status,
    copy_server_provider_keys, install_agent_binary, install_agent_server, install_server_git,
    list_agent_servers, pair_agent_server, probe_agent_server, remove_agent_server,
    rename_agent_server, server_clis, server_git, server_host, server_projects,
    server_provider_keys, server_storage, update_server_cli, InstallProgress, ServerGit,
    ServerHost, ServerKeyReplaced, ServerProject, ServerProviderKeys, ServerStorage,
};

pub use setup::{
    __cmd__add_agent_server, __cmd__check_agent_host, __cmd__inspect_agent_server, __cmd__recognize_agent_hosts,
    __cmd__repoint_agent_server, __cmd__trust_agent_host,
    __tauri_command_name_add_agent_server, __tauri_command_name_check_agent_host,
    __tauri_command_name_inspect_agent_server,
    __tauri_command_name_recognize_agent_hosts, __tauri_command_name_repoint_agent_server,
    __tauri_command_name_trust_agent_host, add_agent_server, check_agent_host, inspect_agent_server,
    recognize_agent_hosts, repoint_agent_server, trust_agent_host,
};

pub(crate) use servers::server_projects_from;
