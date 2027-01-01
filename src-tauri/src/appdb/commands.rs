//! App-database commands. The IPC names stay `app_*`. React calls those strings.

use tauri::{AppHandle, Manager, State};

use super::{
    add_mcp, add_project, ensure_imported, get_setting, list_account_usage_samples, list_mcp,
    list_projects, open, remove_mcp, remove_project, reorder_projects, set_mcp_default,
    set_mcp_project, set_setting, set_skill_project, skill_states as catalog_skill_states,
    AccountUsageSample, McpDraft, McpListRow, SkillState,
};
use crate::error::Result;
use crate::state::{run_blocking, AppState};
use crate::workspace::{expand_folder_path, FolderSuggestion};

#[tauri::command(rename_all = "snake_case")]
pub async fn app_list_projects(state: State<'_, AppState>) -> Result<Vec<FolderSuggestion>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || list_projects(&*open(&data_dir)?)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_add_project(app: AppHandle, path: String) -> Result<FolderSuggestion> {
    let root = expand_folder_path(&path)?;
    let state = app.state::<AppState>();
    let canon = state.register_workspace(&app, &root)?;
    let conn = open(&state.data_dir)?;
    add_project(&conn, &canon)
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_reorder_projects(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<FolderSuggestion>> {
    let conn = open(&state.data_dir)?;
    reorder_projects(&conn, &paths)
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_remove_project(state: State<'_, AppState>, path: String) -> Result<bool> {
    let conn = open(&state.data_dir)?;
    let removed = remove_project(&conn, &path)?;
    // The sidebar forgets the project. The remote row must go with it, or usage
    // sync keeps asking a machine the list no longer shows.
    let _ =
        crate::remote::config::delete_remote_project_by_mount(&conn, std::path::Path::new(&path));
    Ok(removed)
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_get_setting(state: State<'_, AppState>, key: String) -> Result<Option<String>> {
    let conn = open(&state.data_dir)?;
    get_setting(&conn, key.trim())
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<()> {
    let conn = open(&state.data_dir)?;
    set_setting(&conn, &key, &value)
}

/// Allowance readings saved as each account is refreshed. The usage page draws the line from these.
#[tauri::command(rename_all = "snake_case")]
pub async fn account_usage_history(
    state: State<'_, AppState>,
) -> Result<Vec<AccountUsageSample>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || list_account_usage_samples(&*open(&data_dir)?)).await
}

fn catalog_conn(state: &AppState) -> Result<super::Conn> {
    catalog_conn_in(&state.data_dir)
}

fn catalog_conn_in(data_dir: &std::path::Path) -> Result<super::Conn> {
    let conn = open(data_dir)?;
    ensure_imported(&conn)?;
    Ok(conn)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mcp_catalog(
    state: State<'_, AppState>,
    project_path: String,
) -> Result<Vec<McpListRow>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || list_mcp(&*catalog_conn_in(&data_dir)?, project_path.trim())).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn mcp_add(
    state: State<'_, AppState>,
    name: String,
    transport: String,
    url: String,
    command: String,
    args: Vec<String>,
    template: String,
) -> Result<McpListRow> {
    let conn = catalog_conn(&state)?;
    add_mcp(
        &conn,
        McpDraft {
            name,
            transport,
            url,
            command,
            args,
            template,
        },
    )
}

#[tauri::command(rename_all = "snake_case")]
pub fn mcp_set_default(state: State<'_, AppState>, name: String, enabled: bool) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_mcp_default(&conn, &name, enabled)
}

#[tauri::command(rename_all = "snake_case")]
pub fn mcp_set_project(
    state: State<'_, AppState>,
    project_path: String,
    name: String,
    mode: String,
) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_mcp_project(&conn, &project_path, &name, &mode)
}

#[tauri::command(rename_all = "snake_case")]
pub fn mcp_remove(state: State<'_, AppState>, name: String) -> Result<()> {
    let conn = catalog_conn(&state)?;
    remove_mcp(&conn, &name)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn skill_states(
    state: State<'_, AppState>,
    project_path: String,
    names: Vec<String>,
) -> Result<Vec<SkillState>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || {
        catalog_skill_states(&*catalog_conn_in(&data_dir)?, project_path.trim(), &names)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub fn skill_set_project(
    state: State<'_, AppState>,
    project_path: String,
    name: String,
    mode: String,
) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_skill_project(&conn, &project_path, &name, &mode)
}
