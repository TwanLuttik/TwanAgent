//! Git commands. `GitTarget` is local or SSH. Command names have no `dev_` prefix.

use tauri::{AppHandle, Manager, State};

use crate::error::{Error, Result};
use crate::state::AppState;
use crate::workspace::git::{
    fetch_action_runs, git_branch_pull_request as inner_git_branch_pull_request,
    git_branches as inner_git_branches, git_commit as inner_git_commit,
    git_create_branch as inner_git_create_branch,
    git_create_pull_request as inner_git_create_pull_request, git_diff as inner_git_diff,
    git_discard as inner_git_discard, git_file_at as inner_git_file_at,
    git_identity as inner_git_identity, git_ignored as inner_git_ignored, git_label,
    git_log as inner_git_log, git_pull_request_checkout as inner_git_pull_request_checkout,
    git_pull_request_draft as inner_git_pull_request_draft,
    git_pull_request_page as inner_git_pull_request_page,
    git_pull_requests as inner_git_pull_requests, git_remote_url,
    git_set_identity as inner_git_set_identity, git_show as inner_git_show,
    git_stage as inner_git_stage, git_stash as inner_git_stash, git_status_with,
    git_switch as inner_git_switch, git_sync as inner_git_sync, git_unstage as inner_git_unstage,
    git_worktree_add as inner_git_worktree_add, git_worktree_remove as inner_git_worktree_remove,
    git_worktree_rename as inner_git_worktree_rename,
    git_worktrees_parked, github_repo_slug, relocate_nested_worktrees, GitActionRun, GitActionsSnapshot,
    GitBranchPullRequest, GitCommit, GitCreatedPullRequest, GitIdentity, GitIgnored,
    GitPullRequest, GitPullRequestDraft, GitPullRequestPage, GitRepoSummary, GitTarget,
    GitWorktree, GitWorktreeAdd,
};
use crate::workspace::paths::{expand_folder_path, path_string};
use crate::workspace::types::{GitBranches, GitChange};
use crate::workspace::{off_main, same_project_path};

#[tauri::command(rename_all = "snake_case")]
pub async fn git_status(
    state: State<'_, AppState>,
    workspace: String,
    stats: Option<bool>,
) -> Result<Vec<GitChange>> {
    let with_stats = stats.unwrap_or(true);
    if let Some(layout) = group_layout(&state, &workspace)? {
        return off_main(move || crate::workspace::group_git::status(&layout, with_stats)).await;
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || git_status_with(&target, with_stats)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_ignored(state: State<'_, AppState>, workspace: String) -> Result<GitIgnored> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        return off_main(move || crate::workspace::group_git::ignored(&layout)).await;
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_ignored(&target)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_diff(
    state: State<'_, AppState>,
    workspace: String,
    path: Option<String>,
) -> Result<String> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        let rel = path.unwrap_or_default();
        return off_main(move || crate::workspace::group_git::diff(&layout, &rel)).await;
    }
    let target = git_target(&state, &workspace)?;
    let rel = path.unwrap_or_default();
    off_main(move || inner_git_diff(&target, &rel)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_branches(state: State<'_, AppState>, workspace: String) -> Result<GitBranches> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_branches(&target)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_summary(state: State<'_, AppState>, workspace: String) -> Result<GitRepoSummary> {
    let target = git_target(&state, &workspace)?;
    off_main(move || git_label(&target)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_switch(
    state: State<'_, AppState>,
    workspace: String,
    name: String,
) -> Result<GitBranches> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_switch(&target, &name)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_create_branch(
    state: State<'_, AppState>,
    workspace: String,
    name: String,
    checkout: Option<bool>,
) -> Result<GitBranches> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_create_branch(&target, &name, checkout.unwrap_or(true))).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_stage(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
) -> Result<Vec<GitChange>> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        return off_main(move || crate::workspace::group_git::stage(&layout, &paths)).await;
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_stage(&target, &paths)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_unstage(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
) -> Result<Vec<GitChange>> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        return off_main(move || crate::workspace::group_git::unstage(&layout, &paths)).await;
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_unstage(&target, &paths)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_discard(
    state: State<'_, AppState>,
    workspace: String,
    paths: Vec<String>,
) -> Result<Vec<GitChange>> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        return off_main(move || crate::workspace::group_git::discard(&layout, &paths)).await;
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_discard(&target, &paths)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_commit(
    state: State<'_, AppState>,
    workspace: String,
    message: String,
) -> Result<String> {
    if group_layout(&state, &workspace)?.is_some() {
        return Err(Error::Other(crate::workspace::group_git::OPEN_REPO.into()));
    }
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_commit(&target, &message)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_identity(state: State<'_, AppState>, workspace: String) -> Result<GitIdentity> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_identity(&target)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_set_identity(
    state: State<'_, AppState>,
    workspace: String,
    name: String,
    email: String,
) -> Result<GitIdentity> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_set_identity(&target, &name, &email)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_sync(
    state: State<'_, AppState>,
    workspace: String,
    action: String,
) -> Result<String> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_sync(&target, &action)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_stash(
    state: State<'_, AppState>,
    workspace: String,
    action: String,
    message: Option<String>,
) -> Result<String> {
    let target = git_target(&state, &workspace)?;
    let message = message.unwrap_or_default();
    off_main(move || inner_git_stash(&target, &action, &message)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_log(
    state: State<'_, AppState>,
    workspace: String,
    limit: Option<u32>,
) -> Result<Vec<GitCommit>> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_log(&target, limit.unwrap_or(40))).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_show(
    state: State<'_, AppState>,
    workspace: String,
    hash: String,
) -> Result<String> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_show(&target, &hash)).await
}

/// A checkout left inside the project moves under app data, and its chats follow.
fn park_nested_worktrees(target: &GitTarget, data_dir: &std::path::Path) {
    let Ok(moved) = relocate_nested_worktrees(target) else {
        return;
    };
    follow_parked_worktrees(data_dir, moved);
}

fn follow_parked_worktrees(data_dir: &std::path::Path, moved: Vec<(String, String)>) {
    for (from, to) in moved {
        let _ = crate::workspace::project_location::relocate_project_records(data_dir, &from, &to);
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_worktrees(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Vec<GitWorktree>> {
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || {
        git_worktrees_parked(&target, |moved| follow_parked_worktrees(&data_dir, moved))
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_pull_requests(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Vec<GitPullRequest>> {
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let rows = inner_git_pull_requests(&target)?;
        if let Some(repo) = rows
            .first()
            .map(|row| pull_request_repo(&row.url))
            .flatten()
        {
            if let Ok(conn) = crate::appdb::open(&data_dir) {
                if let Ok(payload) = serde_json::to_string(&rows) {
                    let _ = crate::appdb::set_pull_requests(&conn, &repo, &payload);
                }
            }
        }
        Ok(rows)
    })
    .await
}

/// The list saved after the last refresh. Empty until one has landed, or when this is not GitHub.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_pull_requests_cached(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Vec<GitPullRequest>> {
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let remote = match crate::workspace::git::git_remote_url(&target) {
            Some(url) => url,
            None => return Ok(Vec::new()),
        };
        let Some(repo) = crate::workspace::git::github_repo_slug(&remote) else {
            return Ok(Vec::new());
        };
        let Ok(conn) = crate::appdb::open(&data_dir) else {
            return Ok(Vec::new());
        };
        let Some(payload) = crate::appdb::get_pull_requests(&conn, &repo)? else {
            return Ok(Vec::new());
        };
        Ok(serde_json::from_str(&payload).unwrap_or_default())
    })
    .await
}

fn pull_request_repo(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("https://github.com/")?;
    let mut parts = rest.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_branch_pull_request(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<GitBranchPullRequest>> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_branch_pull_request(&target)).await
}

/// One GitHub pull request: description, conversation, commits, checks, and the diff.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_pull_request_page(
    owner: String,
    repo: String,
    number: u32,
) -> Result<GitPullRequestPage> {
    off_main(move || inner_git_pull_request_page(&owner, &repo, number)).await
}

/// Title, body, and commit text for the checked-out branch. Does not create anything.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_pull_request_draft(
    state: State<'_, AppState>,
    workspace: String,
    message: Option<String>,
) -> Result<GitPullRequestDraft> {
    let target = git_target(&state, &workspace)?;
    let message = message.unwrap_or_default();
    off_main(move || inner_git_pull_request_draft(&target, &message)).await
}

/// Create a GitHub pull request with `gh`. An open request on this branch is returned instead.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_create_pull_request(
    state: State<'_, AppState>,
    workspace: String,
    title: String,
    body: String,
) -> Result<GitCreatedPullRequest> {
    let target = git_target(&state, &workspace)?;
    off_main(move || inner_git_create_pull_request(&target, &title, &body)).await
}

/// The Actions list saved after the last refresh. None until one has landed, or when this is not GitHub.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_actions_cached(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<GitActionsSnapshot>> {
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || read_actions_cache(&target, &data_dir)).await
}

/// One `gh run list` for this repo. A failure leaves the saved list alone.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_actions(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<GitActionsSnapshot>> {
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    off_main(move || {
        let Some(repo) = actions_repo(&target) else {
            return Ok(None);
        };
        let runs = fetch_action_runs(&target)?;
        let fetched_at = save_actions(&data_dir, &repo, &runs);
        Ok(Some(GitActionsSnapshot { runs, fetched_at }))
    })
    .await
}

fn actions_repo(target: &GitTarget) -> Option<String> {
    github_repo_slug(&git_remote_url(target)?)
}

fn read_actions_cache(
    target: &GitTarget,
    data_dir: &std::path::Path,
) -> Result<Option<GitActionsSnapshot>> {
    let Some(repo) = actions_repo(target) else {
        return Ok(None);
    };
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return Ok(None);
    };
    let Some((payload, fetched_at)) = crate::appdb::get_actions(&conn, &repo)? else {
        return Ok(None);
    };
    let runs = serde_json::from_str::<Vec<GitActionRun>>(&payload).unwrap_or_default();
    Ok(Some(GitActionsSnapshot { runs, fetched_at }))
}

fn save_actions(data_dir: &std::path::Path, repo: &str, runs: &[GitActionRun]) -> String {
    let Ok(payload) = serde_json::to_string(runs) else {
        return String::new();
    };
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return String::new();
    };
    if crate::appdb::set_actions(&conn, repo, &payload).is_err() {
        return String::new();
    }
    crate::appdb::get_actions(&conn, repo)
        .ok()
        .flatten()
        .map(|(_, at)| at)
        .unwrap_or_default()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_pull_request_checkout(
    app: AppHandle,
    workspace: String,
    number: u32,
) -> Result<GitWorktreeAdd> {
    let state = app.state::<AppState>();
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    let added = off_main(move || {
        park_nested_worktrees(&target, &data_dir);
        inner_git_pull_request_checkout(&target, number)
    })
    .await?;
    let root = expand_folder_path(&added.opened)?;
    let state = app.state::<AppState>();
    let canon = state.register_workspace(&app, &root)?;
    Ok(GitWorktreeAdd {
        worktrees: added.worktrees,
        opened: path_string(&canon),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_worktree_add(
    app: AppHandle,
    workspace: String,
    branch: String,
    create: Option<bool>,
) -> Result<GitWorktreeAdd> {
    let state = app.state::<AppState>();
    let target = git_target(&state, &workspace)?;
    let create = create.unwrap_or(true);
    let data_dir = state.data_dir.clone();
    let added = off_main(move || {
        park_nested_worktrees(&target, &data_dir);
        inner_git_worktree_add(&target, &branch, create)
    })
    .await?;
    let root = expand_folder_path(&added.opened)?;
    let state = app.state::<AppState>();
    // A linked checkout is a child of its repo, not another project in the sidebar.
    let canon = state.register_workspace(&app, &root)?;
    Ok(GitWorktreeAdd {
        worktrees: added.worktrees,
        opened: path_string(&canon),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_worktree_rename(
    app: AppHandle,
    workspace: String,
    path: String,
    branch: String,
) -> Result<GitWorktreeAdd> {
    let state = app.state::<AppState>();
    let target = git_target(&state, &workspace)?;
    let data_dir = state.data_dir.clone();
    let from = path.clone();
    let renamed = off_main(move || {
        let added = inner_git_worktree_rename(&target, &from, &branch)?;
        crate::workspace::project_location::relocate_project_records(
            &data_dir,
            &from,
            &added.opened,
        )?;
        Ok(added)
    })
    .await?;
    if same_project_path(&path, &renamed.opened) {
        return Ok(renamed);
    }
    let state = app.state::<AppState>();
    if let Ok(root) = expand_folder_path(&path) {
        let _ = state.forget_workspace(&root);
    }
    if let Ok(conn) = crate::appdb::open(&state.data_dir) {
        let _ = crate::appdb::remove_project(&conn, &path);
    }
    let root = expand_folder_path(&renamed.opened)?;
    let canon = state.register_workspace(&app, &root)?;
    Ok(GitWorktreeAdd {
        worktrees: renamed.worktrees,
        opened: path_string(&canon),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_worktree_remove(
    app: AppHandle,
    workspace: String,
    path: String,
) -> Result<Vec<GitWorktree>> {
    let state = app.state::<AppState>();
    let target = git_target(&state, &workspace)?;
    let remove_path = path.clone();
    let rows = off_main(move || inner_git_worktree_remove(&target, &remove_path)).await?;
    let state = app.state::<AppState>();
    if let Ok(root) = expand_folder_path(&path) {
        let _ = state.forget_workspace(&root);
    }
    // The folder is gone. Its chats must go too, or checking the branch out again
    // shows the conversations from the last time.
    let data_dir = state.data_dir.clone();
    let forgotten = path.clone();
    let _ = off_main(move || {
        crate::workspace::project_location::drop_project_chats(&data_dir, &forgotten)
    })
    .await;
    Ok(rows)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn git_file_at(
    state: State<'_, AppState>,
    workspace: String,
    path: String,
    revision: Option<String>,
) -> Result<String> {
    if let Some(layout) = group_layout(&state, &workspace)? {
        let revision = revision.unwrap_or_else(|| "HEAD".into());
        return off_main(move || crate::workspace::group_git::file_at(&layout, &path, &revision))
            .await;
    }
    let target = git_target(&state, &workspace)?;
    let revision = revision.unwrap_or_else(|| "HEAD".into());
    off_main(move || inner_git_file_at(&target, &path, &revision)).await
}

/// Branch label for a sidebar row. Does not register the folder as an opened workspace.
/// One local `git status`. A cloud project's files are not on this mount.
#[tauri::command(rename_all = "snake_case")]
pub async fn git_project_summary(
    state: State<'_, AppState>,
    path: String,
) -> Result<GitRepoSummary> {
    let root = crate::workspace::paths::expand_folder_path(&path)?;
    if crate::remote::project_for_workspace(&state, &root)?.is_some() {
        return Ok(crate::workspace::git::GitRepoSummary {
            repo: false,
            current: None,
            detached: false,
            commit: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            dirty: 0,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicts: 0,
        });
    }
    let target = GitTarget::local(&root)?;
    off_main(move || git_label(&target)).await
}

fn group_layout(
    state: &AppState,
    workspace: &str,
) -> Result<Option<crate::workspace::group::GroupLayout>> {
    let root = state.require_workspace(workspace)?;
    Ok(crate::workspace::group::layout(&root))
}

fn git_target(state: &AppState, workspace: &str) -> Result<GitTarget> {
    let root = state.require_workspace(workspace)?;
    if crate::workspace::group::layout(&root).is_some() {
        return Err(crate::workspace::group_git::open_member_error());
    }
    let Some(project) = crate::remote::project_for_workspace(state, &root)? else {
        return GitTarget::local_in(
            &root,
            &[
                state.projects_root.clone(),
                state.legacy_projects_root.clone(),
            ],
            &state.data_dir,
        );
    };
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    GitTarget::remote(&root, machine, project, state.ssh_pool.clone(), secret)
}
