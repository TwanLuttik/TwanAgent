//! Project list, open folder, create, clone, and delete.
//! Command names have no `dev_` prefix. The React client calls those strings.

use std::path::Path;

use tauri::{AppHandle, Manager, State};

use crate::error::Result;
use crate::state::AppState;
use crate::workspace::git::{
    clean_generated, cleanable_folders, CleanReport, CleanableFolder,
    project_removal as inner_project_removal, project_storage, remove_project_worktrees, GitTarget,
    ProjectRemoval,
};
use crate::workspace::off_main;
use crate::workspace::paths::{expand_folder_path, path_string};
use crate::workspace::project_location::ProjectsLocation;
use crate::workspace::projects::{
    clone_repo as inner_clone_repo, create_project as inner_create_project,
    delete_project as inner_delete_project, list_projects as inner_list_projects,
    suggest_folders as inner_suggest_folders, FolderSuggestion,
};

fn project_roots(state: &AppState) -> [&Path; 2] {
    [
        state.projects_root.as_path(),
        state.legacy_projects_root.as_path(),
    ]
}

#[tauri::command(rename_all = "snake_case")]
pub fn projects_root(state: State<'_, AppState>) -> String {
    path_string(&state.projects_root)
}

#[tauri::command(rename_all = "snake_case")]
pub fn projects_location(state: State<'_, AppState>) -> ProjectsLocation {
    crate::workspace::project_location::published_location(
        &state.data_dir,
        &state.projects_root,
        &state.legacy_projects_root,
    )
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_projects(state: State<'_, AppState>) -> Result<Vec<FolderSuggestion>> {
    let data_dir = state.data_dir.clone();
    let roots = [
        state.projects_root.clone(),
        state.legacy_projects_root.clone(),
    ];
    off_main(move || Ok(list_projects_from(&data_dir, &roots))).await
}

/// Sidebar labels for the saved projects. A server project is a mount folder whose name is an id.
/// The name the user typed is on the remote row, so that is what the sidebar shows.
pub fn named_project_rows(
    rows: Vec<FolderSuggestion>,
    remotes: &[crate::remote::config::RemoteProject],
) -> Vec<FolderSuggestion> {
    let mut rows = rows;
    for remote in remotes {
        let name = remote.name.trim();
        if name.is_empty() {
            continue;
        }
        let Some(row) = rows
            .iter_mut()
            .find(|row| same_project_path(&row.path, &remote.mount_path))
        else {
            continue;
        };
        row.name = name.to_string();
    }
    rows
}

fn list_projects_from(
    data_dir: &std::path::Path,
    roots: &[std::path::PathBuf; 2],
) -> Vec<FolderSuggestion> {
    match crate::appdb::open(data_dir).and_then(|conn| {
        let rows = crate::appdb::list_projects(&conn)?;
        let remotes = crate::remote::config::list_remote_projects(&conn).unwrap_or_default();
        Ok(named_project_rows(rows, &remotes))
    }) {
        Ok(rows) => rows,
        Err(err) => {
            eprintln!("app database project list failed: {err}");
            inner_list_projects(&[roots[0].as_path(), roots[1].as_path()])
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn opened_workspaces(state: State<'_, AppState>) -> Vec<String> {
    state
        .opened_workspaces()
        .iter()
        .map(|path| path_string(path))
        .collect()
}

#[tauri::command(rename_all = "snake_case")]
pub fn forget_workspace(state: State<'_, AppState>, path: String) -> Result<bool> {
    let root = expand_folder_path(&path)?;
    state.forget_workspace(&root)
}

pub fn same_project_path(left: &str, right: &str) -> bool {
    crate::paths::native_source(left).eq_ignore_ascii_case(&crate::paths::native_source(right))
}

fn is_linked_worktree(root: &Path) -> bool {
    let Ok(target) = crate::workspace::git::GitTarget::local(root) else {
        return false;
    };
    let Ok(rows) = crate::workspace::git::git_worktrees(&target) else {
        return false;
    };
    let Ok(canon) = std::fs::canonicalize(root) else {
        return false;
    };
    rows.iter().any(|row| {
        !row.main && !row.bare && std::fs::canonicalize(&row.path).ok().as_ref() == Some(&canon)
    })
}

fn remember_project(state: &AppState, root: &Path) {
    let Ok(conn) = crate::appdb::open(&state.data_dir) else {
        return;
    };
    if let Err(err) = crate::appdb::add_project(&conn, root) {
        eprintln!("could not save project: {err}");
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn relocate_project(
    app: AppHandle,
    from: String,
    to: String,
) -> Result<FolderSuggestion> {
    off_main(move || {
        let state = app.state::<AppState>();
        crate::workspace::project_location::relocate_saved_project(&state.data_dir, &from, &to)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn open_folder(app: AppHandle, path: String) -> Result<String> {
    off_main(move || {
        let root = expand_folder_path(&path)?;
        let state = app.state::<AppState>();
        let canon = state.register_workspace(&app, &root)?;
        // A linked checkout stays under its repo. Saving it here puts the folder back at the top.
        if !is_linked_worktree(&canon) {
            remember_project(&state, &canon);
        }
        Ok(path_string(&canon))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn suggest_folders(path: String) -> Vec<FolderSuggestion> {
    off_main(move || Ok(inner_suggest_folders(&path)))
        .await
        .unwrap_or_default()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_project(app: AppHandle, name: String) -> Result<String> {
    off_main(move || {
        let state = app.state::<AppState>();
        let root = inner_create_project(&state.projects_root, &name)?;
        let canon = state.register_workspace(&app, &root)?;
        remember_project(&state, &canon);
        Ok(path_string(&canon))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn clone_repo(app: AppHandle, url: String, name: Option<String>) -> Result<String> {
    crate::state::run_blocking(move || {
        let state = app.state::<AppState>();
        let root = inner_clone_repo(&state.projects_root, &url, name.as_deref())?;
        let canon = state.register_workspace(&app, &root)?;
        remember_project(&state, &canon);
        Ok(path_string(&canon))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn project_removal(
    state: State<'_, AppState>,
    path: String,
    breakdown: Option<bool>,
) -> Result<ProjectRemoval> {
    let data_dir = state.data_dir.clone();
    let roots = [
        state.projects_root.clone(),
        state.legacy_projects_root.clone(),
    ];
    off_main(move || {
        let root = expand_folder_path(&path)?;
        let target = GitTarget::local_in(&root, &[roots[0].clone(), roots[1].clone()], &data_dir)?;
        let app_roots = [roots[0].as_path(), roots[1].as_path()];
        Ok(if breakdown == Some(true) {
            project_storage(&path, &target, &data_dir, &app_roots)
        } else {
            inner_project_removal(&target, &data_dir, &app_roots)
        })
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_project_worktrees(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<String>> {
    let data_dir = state.data_dir.clone();
    let roots = [
        state.projects_root.clone(),
        state.legacy_projects_root.clone(),
    ];
    off_main(move || {
        let root = expand_folder_path(&path)?;
        let target = GitTarget::local_in(&root, &[roots[0].clone(), roots[1].clone()], &data_dir)?;
        remove_project_worktrees(&target, &data_dir)
    })
    .await
}

/// The saved local project at `path` and every other saved project.
/// `None` for a group folder or a server mount, which hold nothing to clean here.
fn cleanable_project(
    state: &AppState,
    path: &str,
) -> Result<Option<(GitTarget, Vec<std::path::PathBuf>)>> {
    let root = expand_folder_path(path)?;
    let data_dir = &state.data_dir;
    if crate::workspace::group::is_group(data_dir, path)
        || crate::remote::project_for_workspace(state, &root)?.is_some()
    {
        return Ok(None);
    }
    let roots = [
        state.projects_root.clone(),
        state.legacy_projects_root.clone(),
    ];
    let mut known: Vec<std::path::PathBuf> = list_projects_from(data_dir, &roots)
        .into_iter()
        .filter_map(|row| std::fs::canonicalize(&row.path).ok())
        .collect();
    let saved = known.contains(&root)
        || crate::workspace::group::member_of(data_dir, path).is_some()
        || state.opened_workspaces().contains(&root);
    if !saved {
        return Err(crate::error::Error::Other(
            "only saved projects can be cleaned".into(),
        ));
    }
    known.retain(|other| other != &root);
    Ok(Some((GitTarget::local_in(&root, &roots, data_dir)?, known)))
}

/// Generated folders, such as `node_modules` and `target`, that this project can rebuild.
#[tauri::command(rename_all = "snake_case")]
pub async fn project_cleanable(app: AppHandle, path: String) -> Result<Vec<CleanableFolder>> {
    crate::state::run_with_state(app, move |state| match cleanable_project(state, &path)? {
        Some((target, others)) => cleanable_folders(&target, &others),
        None => Ok(Vec::new()),
    })
    .await
}

/// Delete chosen folders from `project_cleanable`.
#[tauri::command(rename_all = "snake_case")]
pub async fn clean_project(
    app: AppHandle,
    path: String,
    folders: Vec<String>,
) -> Result<CleanReport> {
    crate::state::run_with_state(app, move |state| match cleanable_project(state, &path)? {
        Some((target, others)) => clean_generated(&target, &others, &folders),
        None => Err(crate::error::Error::Other(
            "this project has nothing to clean".into(),
        )),
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_project(app: AppHandle, path: String) -> Result<()> {
    // Removing a project folder can take seconds.
    crate::state::run_with_state(app, move |state| delete_project_now(state, path)).await
}

fn delete_project_now(state: &AppState, path: String) -> Result<()> {
    if crate::workspace::group::is_group(&state.data_dir, &path) {
        crate::workspace::group::delete_group(&state.data_dir, Path::new(&path))?;
        if let Ok(root) = expand_folder_path(&path) {
            let _ = state.forget_workspace(&root);
        }
        return Ok(());
    }
    if crate::workspace::group::member_of(&state.data_dir, &path).is_some() {
        return Err(crate::error::Error::Other(
            "remove this project from its group first".into(),
        ));
    }
    if let Ok(conn) = crate::appdb::open(&state.data_dir) {
        let _ = crate::appdb::remove_project(&conn, &path);
        let _ = crate::remote::config::delete_remote_project_by_mount(&conn, Path::new(&path));
    }
    if let Ok(root) = expand_folder_path(&path) {
        let _ = state.forget_workspace(&root);
    }
    // App projects are deleted by the projects helper, which refuses anything outside
    // that folder. An added project asked to be deleted too, so its folder goes directly.
    let external = expand_folder_path(&path).ok();
    let dest = match inner_delete_project(&project_roots(&state), &path) {
        Ok(dest) => {
            if let Some(root) = external.as_deref() {
                let _ = std::fs::remove_dir_all(crate::workspace::git::external_worktree_root(
                    &state.data_dir,
                    root,
                ));
            }
            dest
        }
        Err(_) => {
            if let Some(root) = external.as_deref() {
                let _ = std::fs::remove_dir_all(crate::workspace::git::external_worktree_root(
                    &state.data_dir,
                    root,
                ));
                if root.is_dir() {
                    std::fs::remove_dir_all(root)?;
                }
            }
            return Ok(());
        }
    };
    let mut wipe = crate::workspace::project_location::forget_project(&state.data_dir, &path);
    wipe.push(path_string(&dest));
    for item in wipe {
        let _ = std::fs::remove_dir_all(crate::workspace::conv::conv_dir(&state.data_dir, &item));
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_project_groups(
    state: State<'_, AppState>,
) -> Result<Vec<crate::workspace::group::GroupRow>> {
    let data_dir = state.data_dir.clone();
    off_main(move || {
        crate::workspace::group::load(&data_dir)?;
        crate::workspace::group::list_groups(&data_dir)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_project_group(
    app: AppHandle,
    name: String,
    paths: Vec<String>,
) -> Result<crate::workspace::group::GroupRow> {
    off_main(move || {
        let state = app.state::<AppState>();
        let mut folders = Vec::new();
        for path in &paths {
            let root = expand_folder_path(path)?;
            if crate::remote::project_for_workspace(&state, &root)?.is_some() {
                return Err(crate::error::Error::Other(
                    "a server project cannot join a group".into(),
                ));
            }
            folders.push(root);
        }
        let mut row = crate::workspace::group::create_group(
            &state.data_dir,
            &state.projects_root,
            &name,
            &folders,
        )?;
        let root = expand_folder_path(&row.path)?;
        let canon = state.register_workspace(&app, &root)?;
        row.path = path_string(&canon);
        Ok(row)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn add_group_member(
    state: State<'_, AppState>,
    group: String,
    path: String,
) -> Result<crate::workspace::group::GroupMemberRow> {
    let folder = expand_folder_path(&path)?;
    if crate::remote::project_for_workspace(&state, &folder)?.is_some() {
        return Err(crate::error::Error::Other(
            "a server project cannot join a group".into(),
        ));
    }
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let group = expand_folder_path(&group)?;
        crate::workspace::group::add_member(&data_dir, &group, &folder)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn remove_group_member(
    state: State<'_, AppState>,
    group: String,
    path: String,
) -> Result<()> {
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let group = expand_folder_path(&group)?;
        let folder = expand_folder_path(&path)?;
        crate::workspace::group::remove_member(&data_dir, &group, &folder)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_project_group(state: State<'_, AppState>, path: String) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let removed = off_main(move || {
        let root = expand_folder_path(&path)?;
        crate::workspace::group::delete_group(&data_dir, &root)?;
        Ok(root)
    })
    .await?;
    let _ = state.forget_workspace(&removed);
    Ok(())
}
