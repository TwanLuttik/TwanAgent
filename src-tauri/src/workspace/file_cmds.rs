//! File, MCP, and skill commands.
//! Local and remote projects share `WorkspaceFiles`. Command names have no `dev_` prefix.

use tauri::State;

use crate::error::Result;
use crate::state::AppState;
use crate::workspace::off_main;
use crate::workspace::types::{DevEntry, FilePreview, TreeSnapshot};
use crate::workspace::workspace_fs::WorkspaceFiles;

#[tauri::command(rename_all = "snake_case")]
pub async fn tree_signature(
    state: State<'_, AppState>,
    workspace: String,
    known: Option<String>,
) -> Result<TreeSnapshot> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || {
        // The client already has this signature. Skip cloning the cached path
        // lists, which the reply would throw away.
        if let Some(known_sig) = known.as_deref().filter(|sig| !sig.is_empty()) {
            if let Some(signature) = files.cached_tree_signature() {
                if signature == known_sig {
                    return Ok(TreeSnapshot {
                        signature,
                        dirs: Vec::new(),
                        files: Vec::new(),
                        unchanged: true,
                    });
                }
            }
        }
        let snap = files.tree()?;
        if known
            .as_deref()
            .is_some_and(|sig| !sig.is_empty() && sig == snap.signature)
        {
            return Ok(TreeSnapshot {
                signature: snap.signature,
                dirs: Vec::new(),
                files: Vec::new(),
                unchanged: true,
            });
        }
        Ok(snap)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_dir(
    state: State<'_, AppState>,
    workspace: String,
    path: Option<String>,
) -> Result<Vec<DevEntry>> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    let rel = path.unwrap_or_default();
    off_main(move || files.list(&rel)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn grep(
    state: State<'_, AppState>,
    workspace: String,
    pattern: String,
    path: Option<String>,
    glob: Option<String>,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    let rel = path.unwrap_or_default();
    let glob = glob.unwrap_or_default();
    off_main(move || files.grep(&pattern, &rel, &glob)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn glob(
    state: State<'_, AppState>,
    workspace: String,
    pattern: String,
    path: Option<String>,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    let rel = path.unwrap_or_default();
    off_main(move || files.glob(&pattern, &rel)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn read_file(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || {
        let text = files.read(&path)?;
        twanagent_service::numbered_lines(&text, offset, limit).map_err(crate::error::Error::from)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn read_pdf(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.read_pdf(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn read_user_mcp(path: String) -> Result<String> {
    off_main(move || crate::workspace::mcp::read_user_mcp(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn write_user_mcp(path: String, contents: String) -> Result<()> {
    crate::workspace::mcp::write_user_mcp(&path, &contents)
}

#[tauri::command(rename_all = "snake_case")]
pub fn open_user_mcp(path: String) -> Result<()> {
    crate::workspace::mcp::open_user_mcp(&path)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mcp_auth_names() -> Result<Vec<String>> {
    off_main(crate::workspace::mcp::mcp_auth_names).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn mcp_clear_auth(name: String) -> Result<()> {
    crate::workspace::mcp::mcp_clear_auth(&name)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mcp_sign_in(name: String) -> Result<()> {
    let server = name.trim().to_string();
    off_main(move || crate::workspace::mcp_oauth::mcp_sign_in(&server)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_skill_files(
    state: State<'_, AppState>,
    workspace: Option<String>,
) -> Result<Vec<crate::workspace::skills::SkillFileRow>> {
    let root = match workspace
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        Some(path) => Some(state.require_workspace(path)?),
        None => None,
    };
    off_main(move || crate::workspace::skills::list_skill_files(root.as_deref())).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn load_skill(
    state: State<'_, AppState>,
    workspace: String,
    name: String,
) -> Result<String> {
    let root = state.require_workspace(&workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let home = crate::workspace::paths::home_dir().unwrap_or_default();
        let conn = crate::appdb::open(&data_dir)?;
        crate::appdb::ensure_imported(&conn)?;
        let disabled = crate::appdb::disabled_skill_names(&conn, &workspace)?;
        Ok(twanagent_service::capabilities::load_skill_filtered(
            &root, &home, &name, &disabled,
        ))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn read_user_skill(path: String) -> Result<String> {
    off_main(move || crate::workspace::skills::read_user_skill(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn write_user_skill(path: String, contents: String) -> Result<()> {
    crate::workspace::skills::write_user_skill(&path, &contents)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn resolve_file(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.resolve(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn existing_files(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
) -> Result<Vec<String>> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.existing(&paths)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn file_preview(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
) -> Result<FilePreview> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.preview(&path)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn rename_path(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
    name: String,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.rename(&path, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn move_paths(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
    dest: String,
) -> Result<Vec<String>> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.move_paths(&paths, &dest)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_paths(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
) -> Result<()> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.delete(&paths)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_dir(
    state: State<'_, AppState>,
    workspace: String,
    parent: String,
    name: String,
) -> Result<String> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.create_dir(&parent, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn write_file(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
    contents: String,
) -> Result<()> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.write(&path, &contents)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn edit_file(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
    old_string: String,
    new_string: String,
) -> Result<()> {
    let files = WorkspaceFiles::open(&state, &workspace)?;
    off_main(move || files.edit(&path, &old_string, &new_string)).await
}
