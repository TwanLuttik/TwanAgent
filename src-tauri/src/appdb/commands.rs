//! App-database commands. The IPC names stay `dev_app_*`. React calls those strings.

use tauri::{AppHandle, Manager, State};

use super::{
    add_mcp, add_project, ensure_imported, get_setting, list_account_usage_samples, list_mcp,
    list_projects, open, remove_mcp, remove_project, reorder_projects, set_mcp_default,
    set_mcp_project, set_setting, set_skill_project, skill_states, AccountUsageSample, McpDraft,
    McpListRow, SkillState,
};
use crate::dev::{expand_folder_path, FolderSuggestion};
use crate::error::Result;
use crate::state::AppState;

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_list_projects(state: State<'_, AppState>) -> Result<Vec<FolderSuggestion>> {
    let conn = open(&state.data_dir)?;
    list_projects(&conn)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_add_project(app: AppHandle, path: String) -> Result<FolderSuggestion> {
    let root = expand_folder_path(&path)?;
    let state = app.state::<AppState>();
    let canon = state.register_workspace(&app, &root)?;
    let conn = open(&state.data_dir)?;
    add_project(&conn, &canon)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_reorder_projects(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<FolderSuggestion>> {
    let conn = open(&state.data_dir)?;
    reorder_projects(&conn, &paths)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_remove_project(state: State<'_, AppState>, path: String) -> Result<bool> {
    let conn = open(&state.data_dir)?;
    let removed = remove_project(&conn, &path)?;
    // The sidebar forgets the project. The remote row must go with it, or usage
    // sync keeps asking a machine the list no longer shows.
    let _ =
        crate::remote::config::delete_remote_project_by_mount(&conn, std::path::Path::new(&path));
    Ok(removed)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_get_setting(state: State<'_, AppState>, key: String) -> Result<Option<String>> {
    let conn = open(&state.data_dir)?;
    get_setting(&conn, key.trim())
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_app_set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<()> {
    let conn = open(&state.data_dir)?;
    set_setting(&conn, &key, &value)
}

/// Allowance readings saved as each account is refreshed. The usage page draws the line from these.
#[tauri::command(rename_all = "snake_case")]
pub fn dev_account_usage_history(state: State<'_, AppState>) -> Result<Vec<AccountUsageSample>> {
    let conn = open(&state.data_dir)?;
    list_account_usage_samples(&conn)
}

fn catalog_conn(state: &AppState) -> Result<rusqlite::Connection> {
    let conn = open(&state.data_dir)?;
    ensure_imported(&conn)?;
    Ok(conn)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_mcp_catalog(
    state: State<'_, AppState>,
    project_path: String,
) -> Result<Vec<McpListRow>> {
    let conn = catalog_conn(&state)?;
    list_mcp(&conn, project_path.trim())
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_mcp_add(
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
pub fn dev_mcp_set_default(state: State<'_, AppState>, name: String, enabled: bool) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_mcp_default(&conn, &name, enabled)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_mcp_set_project(
    state: State<'_, AppState>,
    project_path: String,
    name: String,
    mode: String,
) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_mcp_project(&conn, &project_path, &name, &mode)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_mcp_remove(state: State<'_, AppState>, name: String) -> Result<()> {
    let conn = catalog_conn(&state)?;
    remove_mcp(&conn, &name)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_skill_states(
    state: State<'_, AppState>,
    project_path: String,
    names: Vec<String>,
) -> Result<Vec<SkillState>> {
    let conn = catalog_conn(&state)?;
    skill_states(&conn, project_path.trim(), &names)
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_skill_set_project(
    state: State<'_, AppState>,
    project_path: String,
    name: String,
    mode: String,
) -> Result<()> {
    let conn = catalog_conn(&state)?;
    set_skill_project(&conn, &project_path, &name, &mode)
}
