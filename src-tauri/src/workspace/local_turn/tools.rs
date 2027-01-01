use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::{
    emit, parse_args, spawn_local_turn, stopped_flag, str_arg, LiveTurn, LocalTurnStart, PlanWait,
    ShellWait,
};
use crate::error::{Error, Result};

pub(super) fn search(
    app: &AppHandle,
    data_dir: &Path,
    arguments: &str,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<String> {
    let app = app.clone();
    let data_dir = data_dir.to_path_buf();
    let arguments = arguments.to_string();
    let stream = uuid::Uuid::new_v4().to_string();
    tauri::async_runtime::block_on(crate::web_search::search(
        &app, &data_dir, &stream, &arguments, cancel,
    ))
}

pub(super) fn run_shell(
    app: &AppHandle,
    conversation_id: &str,
    workspace: &Path,
    command: &str,
    description: &str,
    permission: &str,
    live: &LiveTurn,
) -> Result<String> {
    run_shell_env(app, conversation_id, workspace, command, description, permission, live, &[])
}

/// Refuses a command that would edit workspace files.
pub(super) fn refuse_shell_edit(workspace: &Path, command: &str) -> Result<()> {
    let layout = super::super::group::layout(workspace);
    let mut roots = vec![workspace];
    if let Some(layout) = &layout {
        roots.extend(layout.members.iter().map(|member| member.path.as_path()));
    }
    twanagent_service::refuse_shell_file_edit_for(&roots, command).map_err(|err| Error::Other(err.to_string()))
}

/// `run_shell` with extra environment variables for this command only.
pub(super) fn run_shell_env(
    app: &AppHandle,
    conversation_id: &str,
    workspace: &Path,
    command: &str,
    description: &str,
    permission: &str,
    live: &LiveTurn,
    env: &[(String, String)],
) -> Result<String> {
    // The guard and the spawned shell both read this chat's scratch folder.
    twanagent_service::tool_paths::with_scratch(conversation_id, || {
        run_shell_here(app, conversation_id, workspace, command, description, permission, live, env)
    })
}

fn run_shell_here(
    app: &AppHandle,
    conversation_id: &str,
    workspace: &Path,
    command: &str,
    description: &str,
    permission: &str,
    live: &LiveTurn,
    env: &[(String, String)],
) -> Result<String> {
    let allowed = match permission {
        "approve-all" => true,
        "read-only" => false,
        _ => ask_shell(app, conversation_id, command, live)?,
    };
    if !allowed {
        return Ok("User skipped this command.".into());
    }
    refuse_shell_edit(workspace, command)?;
    if stopped_flag(&live.cancel) {
        return Ok("Skipped: stopped.".into());
    }
    // Provider tool ids repeat (`tool_0`) across chats and subagents. The process
    // map is global, so that id would let Stop kill the other command.
    let command_id = uuid::Uuid::new_v4().to_string();
    if let Ok(mut commands) = live.commands.lock() {
        commands.push(command_id.clone());
    }
    let announced = super::super::cmd::announce_command(&command_id);
    emit_command(
        app,
        conversation_id,
        "command-start",
        &command_id,
        command,
        description,
    );
    let app_chunks = app.clone();
    let id = conversation_id.to_string();
    let chunk_id = command_id.clone();
    let traced =
        super::super::cmd::run_command_with_env(workspace, command, &command_id, env, move |chunk| {
            emit_command(&app_chunks, &id, "command", &chunk_id, chunk, "");
        });
    if let Ok(mut commands) = live.commands.lock() {
        commands.retain(|running| running != &command_id);
    }
    let (outcome, mut ended) = match traced {
        Ok((text, ended)) => (Ok(text), ended),
        Err(err) => (Err(err), "error".to_string()),
    };
    let reported = if stopped_flag(&live.cancel) {
        // Its card closes now, so a job that just detached would have no Stop left.
        let _ = super::super::cmd::stop_command(&command_id);
        ended = "stopped".into();
        "Skipped: stopped.".to_string()
    } else {
        match &outcome {
            Ok(text) => text.clone(),
            Err(err) => format!("Error: {err}"),
        }
    };
    // The ending rides where the start event carried its description.
    emit_command(
        app,
        conversation_id,
        "command-exit",
        &command_id,
        &reported,
        &ended,
    );
    drop(announced);
    if stopped_flag(&live.cancel) {
        return Ok("Skipped: stopped.".into());
    }
    outcome
}

fn emit_command(
    app: &AppHandle,
    conversation_id: &str,
    kind: &str,
    command_id: &str,
    text: &str,
    description: &str,
) {
    emit(
        app,
        conversation_id,
        kind,
        Some(text.to_string()),
        Some(crate::workspace::types::DevToolCall {
            id: command_id.to_string(),
            name: "run_command".into(),
            arguments: description.to_string(),
        }),
        None,
    );
}

fn ask_shell(
    app: &AppHandle,
    conversation_id: &str,
    command: &str,
    live: &LiveTurn,
) -> Result<bool> {
    let (tx, rx) = std::sync::mpsc::channel();
    if let Ok(mut waits) = live.shell.lock() {
        waits.push(ShellWait {
            command: command.to_string(),
            tx,
        });
    }
    emit(
        app,
        conversation_id,
        "shell",
        Some(command.to_string()),
        None,
        None,
    );
    Ok(rx.recv_timeout(Duration::from_secs(600)).unwrap_or(false))
}

pub(super) fn ask_plan(
    app: &AppHandle,
    conversation_id: &str,
    name: &str,
    live: &LiveTurn,
) -> String {
    let prompt = if name == "enter_plan_mode" {
        json!({ "kind": "enter" })
    } else {
        json!({ "kind": "exit", "content": "" })
    };
    let (tx, rx) = std::sync::mpsc::channel();
    if let Ok(mut waits) = live.plan.lock() {
        waits.push(PlanWait { tx });
    }
    emit(
        app,
        conversation_id,
        "plan",
        Some(prompt.to_string()),
        None,
        None,
    );
    let Ok(answer) = rx.recv_timeout(Duration::from_secs(600)) else {
        return "Skipped: stopped.".into();
    };
    if name == "enter_plan_mode" {
        return if answer.decision == "approve" {
            "Plan mode is active. Explore and write the plan with write_file to path plan.md. Do not edit other files. Call exit_plan_mode when the plan is ready.".into()
        } else {
            "The user declined plan mode. Stay in normal mode and continue the task.".into()
        };
    }
    match answer.decision.as_str() {
        "approve" => {
            let extra = answer.note.trim();
            if extra.is_empty() {
                "The user approved the plan. Plan mode is off. Implement the plan.".into()
            } else {
                format!("The user approved the plan. Plan mode is off. Implement the plan.\nThe user edited the plan. Implement this version:\n{extra}")
            }
        }
        "quit" => "The user quit the plan. Plan mode is off. Do not implement it.".into(),
        _ => {
            let extra = answer.note.trim();
            if extra.is_empty() {
                "The user wants changes. Plan mode stays active. Revise plan.md.".into()
            } else {
                format!("The user wants changes. Plan mode stays active. Revise plan.md to address:\n{extra}")
            }
        }
    }
}

pub(super) fn group_or_repo(
    workspace: &Path,
    group: impl FnOnce(&super::super::group::GroupLayout) -> Result<String>,
    repo: impl FnOnce() -> Result<String>,
) -> Result<String> {
    if let Some(layout) = super::super::group::layout(workspace) {
        group(&layout)
    } else {
        repo()
    }
}

pub(super) fn turn_tools(workspace: &Path, conversation_id: &str) -> Vec<Value> {
    let mut tools = twanagent_service::capabilities::tool_defs(conversation_id);
    if super::super::group::layout(workspace).is_some() {
        tools.extend(super::super::group_chats::tool_defs());
    } else {
        tools.extend(super::super::group_chats::project_tool_defs());
    }
    tools
}

/// A child only sees the tools its type may run. The marker makes `chat::merge_tools`
/// drop the rest from the base tools too. MCP tools the user enabled stay.
pub(super) fn tools_for_child(
    workspace: &Path,
    conversation_id: &str,
    child_type: &str,
) -> Vec<Value> {
    let mut tools = turn_tools(workspace, conversation_id);
    tools.push(super::super::tool_schema::subagent_scope_marker(child_type));
    tools
}

pub(super) fn list_group_chats(
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    args: &serde_json::Map<String, Value>,
    current_id: &str,
) -> Result<String> {
    let archived = args
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(layout) = super::super::group::layout(workspace) {
        return super::super::group_chats::list_member_chats(
            data_dir,
            &layout,
            str_arg(args, "alias"),
            archived,
        );
    }
    super::super::group_chats::list_project_chats(
        data_dir,
        store_key(workspace, workspace_key).as_str(),
        archived,
        current_id,
    )
    .map(|listed| {
        append_linked_chats(
            data_dir,
            workspace,
            store_key(workspace, workspace_key).as_str(),
            archived,
            current_id,
            &listed,
        )
    })
}

fn append_linked_chats(
    data_dir: &Path,
    workspace: &Path,
    here: &str,
    archived: bool,
    current_id: &str,
    listed: &str,
) -> String {
    let mut lines = Vec::new();
    for row in repo_checkouts(workspace, data_dir, &[]) {
        if row.bare {
            continue;
        }
        let key = super::super::paths::path_string(Path::new(&row.path));
        if key == here {
            continue;
        }
        let Ok(found) =
            super::super::group_chats::list_project_chats(data_dir, &key, archived, current_id)
        else {
            continue;
        };
        if found.is_empty() || found == "No chats." {
            continue;
        }
        let branch = row.branch.clone().unwrap_or_default();
        for line in found.lines() {
            let id = line.split('\t').next().unwrap_or("");
            if id.is_empty() || listed.lines().any(|row| row.split('\t').next() == Some(id)) {
                continue;
            }
            lines.push(format!("{line}\t{branch}"));
        }
    }
    if lines.is_empty() {
        return listed.to_string();
    }
    if listed.is_empty() || listed == "No chats." {
        return lines.join("\n");
    }
    format!("{listed}\n{}", lines.join("\n"))
}

pub(super) fn read_group_chat(
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    args: &serde_json::Map<String, Value>,
) -> Result<String> {
    if let Some(layout) = super::super::group::layout(workspace) {
        return super::super::group_chats::read_member_chat(
            data_dir,
            &layout,
            str_arg(args, "alias"),
            str_arg(args, "id"),
        );
    }
    let id = str_arg(args, "id");
    let here = store_key(workspace, workspace_key);
    let store = checkout_store(
        data_dir,
        workspace,
        here.as_str(),
        &[],
        id,
        str_arg(args, "worktree"),
    )?;
    super::super::group_chats::read_project_chat(data_dir, &store, id)
}

/// Where a new project chat runs. A blank name stays in `workspace`.
/// A name is both the branch and the worktree folder.
pub(super) fn place_for_new_chat(
    workspace: &Path,
    data_dir: &Path,
    app_roots: &[PathBuf],
    name: &str,
) -> Result<NewChatPlace> {
    let name = name.trim();
    if name.is_empty() {
        return Ok(NewChatPlace {
            workspace: workspace.to_path_buf(),
            worktrees: Vec::new(),
            branched: false,
            branch: String::new(),
            main_name: String::new(),
        });
    }
    let target = super::super::git::GitTarget::local_in(workspace, app_roots, data_dir)?;
    let added = super::super::git::git_worktree_add(&target, name, true)?;
    let opened = PathBuf::from(&added.opened);
    let branch = added
        .worktrees
        .iter()
        .find(|row| row.path == added.opened)
        .and_then(|row| row.branch.clone())
        .unwrap_or_else(|| name.to_string());
    let main_name = added
        .worktrees
        .iter()
        .find(|row| row.main)
        .map(|row| folder_name(&row.path))
        .unwrap_or_default();
    Ok(NewChatPlace {
        workspace: opened,
        worktrees: added.worktrees,
        branched: true,
        branch,
        main_name,
    })
}

pub(super) struct NewChatPlace {
    pub workspace: PathBuf,
    pub worktrees: Vec<super::super::git::GitWorktree>,
    pub branched: bool,
    pub branch: String,
    pub main_name: String,
}

/// The project a new chat moves to. `None` keeps the usual place: this project, or the
/// group member named by `alias`.
fn other_project(
    data_dir: &Path,
    workspace: &Path,
    args: &serde_json::Map<String, Value>,
) -> Result<Option<super::super::chat_projects::SavedProject>> {
    let mut wanted = str_arg(args, "project").trim();
    if wanted.is_empty() {
        wanted = str_arg(args, "alias").trim();
    }
    if wanted.is_empty() {
        return Ok(None);
    }
    let layout = super::super::group::layout(workspace);
    if layout
        .as_ref()
        .is_some_and(|layout| super::super::group_chats::has_member(layout, wanted))
    {
        return Ok(None);
    }
    let found = match super::super::chat_projects::find_project(data_dir, wanted) {
        Ok(found) => found,
        Err(err) => {
            // An unsaved checkout can still name itself.
            let own = super::super::paths::path_string(workspace);
            if layout.is_none()
                && (folder_name(&own).eq_ignore_ascii_case(wanted)
                    || crate::paths::same_dir(Path::new(wanted), workspace))
            {
                return Ok(None);
            }
            return Err(match layout {
                Some(layout) => {
                    let members: Vec<_> = layout.members.iter().map(|m| m.alias.as_str()).collect();
                    Error::Other(format!("{err}. In this group: {}", members.join(", ")))
                }
                None => err,
            });
        }
    };
    if layout.is_none()
        && super::super::chat_projects::same_folder(Path::new(&found.path), workspace)
    {
        return Ok(None);
    }
    Ok(Some(found))
}

pub(super) fn create_group_chat(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    args: &serde_json::Map<String, Value>,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    permission: &str,
    service_tier: &str,
    provider_account: &str,
) -> Result<String> {
    let message = str_arg(args, "message");
    let title = str_arg(args, "title");
    let worktree_name = str_arg(args, "worktree").trim();
    if !worktree_name.is_empty() && super::super::group::layout(workspace).is_some() {
        return Err(Error::Other(
            "a group cannot start a worktree chat. Create it in one project.".into(),
        ));
    }
    let target = other_project(data_dir, workspace, args)?;
    let base = match &target {
        Some(project) => {
            if message.trim().is_empty() {
                return Err(Error::Other("message is empty".into()));
            }
            let state = app.state::<crate::state::AppState>();
            match state.require_workspace(&project.path) {
                Ok(root) => root,
                Err(_) => state.register_workspace(app, Path::new(&project.path))?,
            }
        }
        None => workspace.to_path_buf(),
    };
    let place = if worktree_name.is_empty() {
        NewChatPlace {
            workspace: base,
            worktrees: Vec::new(),
            branched: false,
            branch: String::new(),
            main_name: String::new(),
        }
    } else {
        let state = app.state::<crate::state::AppState>();
        let roots = vec![
            state.projects_root.clone(),
            state.legacy_projects_root.clone(),
        ];
        let placed = place_for_new_chat(&base, data_dir, &roots, worktree_name)?;
        let canon = state.register_workspace(app, &placed.workspace)?;
        NewChatPlace {
            workspace: canon,
            ..placed
        }
    };
    let chat_key = if place.branched || target.is_some() {
        super::super::paths::path_string(&place.workspace)
    } else {
        store_key(workspace, workspace_key)
    };
    let group = super::super::group::layout(workspace).filter(|_| target.is_none());
    let mut created = if let Some(layout) = group {
        let project = str_arg(args, "project").trim();
        super::super::group_chats::create_member_chat(
            data_dir,
            &layout,
            if project.is_empty() {
                str_arg(args, "alias")
            } else {
                project
            },
            title,
            message,
            model,
            effort,
            context_window,
            permission,
            provider_account,
        )?
    } else {
        super::super::group_chats::create_project_chat(
            data_dir,
            &chat_key,
            title,
            message,
            model,
            effort,
            context_window,
            permission,
            provider_account,
        )?
    };
    if let Some(project) = target {
        created.alias = project.name;
    }
    let member = PathBuf::from(&created.workspace);
    let system = worktree_system(&place);
    spawn_local_turn(
        app,
        data_dir,
        &member,
        LocalTurnStart {
            workspace: created.workspace.clone(),
            conversation_id: created.summary.id.clone(),
            messages: vec![json!({ "role": "user", "content": message.trim() })],
            model: model.to_string(),
            effort: effort.to_string(),
            context_window,
            permission: permission.to_string(),
            system,
            journey_id: None,
            allow_spawn: true,
            service_tier: service_tier.to_string(),
            provider_account: provider_account.to_string(),
        },
    );
    let mut payload = serde_json::json!({
        "workspace": created.workspace,
        "conversation": created.summary,
        "running": true,
    });
    if place.branched {
        payload["worktrees"] = serde_json::to_value(&place.worktrees).unwrap_or(Value::Null);
    }
    let _ = app.emit("dev-conversation-created", payload);
    let line = created_chat_line(&created);
    if place.branched {
        Ok(format!("{line}\t{}\t{}", place.branch, created.workspace))
    } else {
        Ok(line)
    }
}

pub(super) fn checkout_store(
    data_dir: &Path,
    workspace: &Path,
    here: &str,
    app_roots: &[PathBuf],
    id: &str,
    worktree: &str,
) -> Result<String> {
    let id = id.trim();
    if id.is_empty() {
        return Err(Error::Other("chat id is empty".into()));
    }
    let named = worktree.trim();
    let checkouts = repo_checkouts(workspace, data_dir, app_roots);
    if !named.is_empty() {
        let Some(hit) = checkouts.iter().find(|row| checkout_named(row, named)) else {
            return Err(Error::Other(format!("no checkout named {named}")));
        };
        return Ok(super::super::paths::path_string(Path::new(&hit.path)));
    }
    let here = if here.trim().is_empty() {
        super::super::paths::path_string(workspace)
    } else {
        here.to_string()
    };
    if chat_stored(data_dir, &here, id) {
        return Ok(here);
    }
    let mut found = Vec::new();
    for row in &checkouts {
        if row.bare {
            continue;
        }
        let key = super::super::paths::path_string(Path::new(&row.path));
        if key == here || found.contains(&key) {
            continue;
        }
        if chat_stored(data_dir, &key, id) {
            found.push(key);
        }
    }
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err(Error::Other(format!("no chat {id} in this project"))),
        _ => Err(Error::Other(
            "that chat id is on more than one checkout. Pass worktree.".into(),
        )),
    }
}

fn chat_stored(data_dir: &Path, workspace: &str, id: &str) -> bool {
    super::super::group_chats::read_project_chat(data_dir, workspace, id).is_ok()
}

fn repo_checkouts(
    workspace: &Path,
    data_dir: &Path,
    app_roots: &[PathBuf],
) -> Vec<super::super::git::GitWorktree> {
    let target = if data_dir.as_os_str().is_empty() {
        super::super::git::GitTarget::local(workspace)
    } else {
        super::super::git::GitTarget::local_in(workspace, app_roots, data_dir)
    };
    match target {
        Ok(target) => super::super::git::git_worktrees(&target).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn checkout_named(row: &super::super::git::GitWorktree, name: &str) -> bool {
    if row
        .branch
        .as_deref()
        .is_some_and(|branch| branch.eq_ignore_ascii_case(name))
    {
        return true;
    }
    let folder = Path::new(&row.path)
        .file_name()
        .map(|item| item.to_string_lossy().into_owned())
        .unwrap_or_default();
    if folder.eq_ignore_ascii_case(name) {
        return true;
    }
    folder.eq_ignore_ascii_case(&name.replace('/', "-"))
}

pub(super) fn send_group_prompt(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    args: &serde_json::Map<String, Value>,
    conversation_id: &str,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    permission: &str,
    service_tier: &str,
) -> Result<String> {
    let message = str_arg(args, "message");
    let id = str_arg(args, "id").trim();
    if !id.is_empty() && id == conversation_id.trim() {
        return Err(Error::Other("that is this chat".into()));
    }
    if super::turn_is_running(id) {
        return Err(Error::Other("that chat is already running".into()));
    }
    let prompted = if let Some(layout) = super::super::group::layout(workspace) {
        super::super::group_chats::prompt_member_chat(
            data_dir,
            &layout,
            str_arg(args, "alias"),
            id,
            message,
            conversation_id,
        )?
    } else {
        let roots = {
            let state = app.state::<crate::state::AppState>();
            vec![
                state.projects_root.clone(),
                state.legacy_projects_root.clone(),
            ]
        };
        let here = store_key(workspace, workspace_key);
        let store = checkout_store(
            data_dir,
            workspace,
            here.as_str(),
            &roots,
            id,
            str_arg(args, "worktree"),
        )?;
        super::super::group_chats::prompt_project_chat(
            data_dir,
            &store,
            id,
            message,
            conversation_id,
        )?
    };
    let member = PathBuf::from(&prompted.created.workspace);
    let (
        chosen_model,
        chosen_effort,
        chosen_permission,
        chosen_window,
        journey_id,
        chat_id,
        workspace_key,
        chosen_account,
    ) = {
        let summary = &prompted.created.summary;
        (
            stored_or(summary.model.as_deref(), model),
            stored_or(summary.effort.as_deref(), effort),
            stored_or(summary.permission.as_deref(), permission),
            summary.context_window.or(context_window),
            summary.journey_id.clone(),
            summary.id.clone(),
            prompted.created.workspace.clone(),
            summary.provider_account.clone().unwrap_or_default(),
        )
    };
    spawn_local_turn(
        app,
        data_dir,
        &member,
        LocalTurnStart {
            workspace: workspace_key.clone(),
            conversation_id: chat_id.clone(),
            messages: prompted.messages,
            model: chosen_model,
            effort: chosen_effort,
            context_window: chosen_window,
            permission: chosen_permission,
            system: String::new(),
            journey_id,
            allow_spawn: true,
            service_tier: service_tier.to_string(),
            provider_account: chosen_account,
        },
    );
    let _ = app.emit(
        "dev-chat-prompted",
        json!({
            "id": chat_id,
            "workspace": workspace_key,
        }),
    );
    Ok(format!(
        "{}\nThe prompt was sent. This chat does not wait for the reply.",
        created_chat_line(&prompted.created)
    ))
}

fn stored_or(stored: Option<&str>, fallback: &str) -> String {
    stored
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

fn folder_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn worktree_system(place: &NewChatPlace) -> String {
    if !place.branched || place.branch.is_empty() || place.main_name.is_empty() {
        return String::new();
    }
    let name = folder_name(&place.workspace.to_string_lossy());
    let name = if name.is_empty() {
        place.branch.as_str()
    } else {
        name.as_str()
    };
    format!(
        "This checkout is worktree {name} on branch {}. The main checkout is {}. Edits here do not change the other checkout.",
        place.branch, place.main_name
    )
}

fn created_chat_line(created: &super::super::group_chats::CreatedChat) -> String {
    if created.alias.is_empty() {
        format!("{}\t{}", created.summary.id, created.summary.title)
    } else {
        format!(
            "{}\t{}\t{}",
            created.alias, created.summary.id, created.summary.title
        )
    }
}

fn store_key(workspace: &Path, workspace_key: &str) -> String {
    let key = workspace_key.trim();
    if key.is_empty() {
        super::super::paths::path_string(workspace)
    } else {
        key.to_string()
    }
}

pub(super) fn group_prompt(workspace: &Path) -> String {
    let Some(layout) = super::super::group::layout(workspace) else {
        return format!("\n{}", super::super::group_chats::PROJECT_PROMPT_LINE);
    };
    let aliases = layout
        .members
        .iter()
        .map(|member| member.alias.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "\nThis workspace is several repositories: {aliases}.\nPaths look like alias/file. Each repository has its own git history. A commit must name files in one repository.\n{}",
        super::super::group_chats::PROMPT_LINE
    )
}

pub(super) fn capability_roots(workspace: &Path) -> Vec<std::path::PathBuf> {
    if let Some(layout) = super::super::group::layout(workspace) {
        let mut roots = vec![workspace.to_path_buf()];
        roots.extend(layout.members.into_iter().map(|member| member.path));
        roots
    } else {
        vec![workspace.to_path_buf()]
    }
}

pub(super) fn commit_files(
    workspace: &Path,
    data_dir: &Path,
    args: &serde_json::Map<String, Value>,
) -> Result<String> {
    let paths: Vec<String> = args
        .get("paths")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if let Some(layout) = super::super::group::layout(workspace) {
        return super::super::group_git::commit_one(&layout, str_arg(args, "message"), &paths);
    }
    let target = git_target(workspace, data_dir)?;
    if paths.is_empty() {
        let pending: Vec<String> = super::super::git::git_status_with(&target, false)?
            .into_iter()
            .filter(|row| !row.staged)
            .map(|row| row.path)
            .collect();
        if !pending.is_empty() {
            super::super::git::git_stage(&target, &pending)?;
        }
    } else {
        super::super::git::git_stage(&target, &paths)?;
    }
    let hash = super::super::git::git_commit_paths(&target, str_arg(args, "message"), &paths)?;
    Ok(format!("Committed {hash}"))
}

pub(super) fn git_target(
    workspace: &Path,
    data_dir: &Path,
) -> Result<super::super::git::GitTarget> {
    super::super::git::GitTarget::local_in(workspace, &[], data_dir)
}

pub(super) fn update_journey(
    data_dir: &Path,
    workspace: &str,
    journey_id: Option<&str>,
    args: &serde_json::Map<String, Value>,
) -> Result<String> {
    let Some(journey_id) = journey_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return Err(Error::Other(
            "update_journey_knowledge is only available in a Journey chat.".into(),
        ));
    };
    let dir = super::super::conv::conv_store_dir(data_dir, workspace);
    crate::store::with_conn(&dir, |conn| {
        crate::store::update_knowledge(
            &dir,
            conn,
            journey_id,
            str_arg(args, "mode"),
            args.get("contents").and_then(Value::as_str),
            args.get("old_string").and_then(Value::as_str),
            args.get("new_string").and_then(Value::as_str),
        )
    })
}

pub(super) fn todo_text(arguments: &str) -> String {
    let count = parse_args(arguments)
        .get("todos")
        .and_then(Value::as_array)
        .map(|rows| rows.len())
        .unwrap_or(0);
    if count == 1 {
        "Updated 1 todo.".into()
    } else {
        format!("Updated {count} todos.")
    }
}

const TOOL_TEXT_CAP: usize = 24_000;
const TOOL_TEXT_HEAD: usize = 20_000;
const TOOL_TEXT_TAIL: usize = 2_000;

/// Keep the start and end of a huge tool result so the next round does not resend it all.
pub(super) fn cap_tool_text(text: &str) -> String {
    let len = text.chars().count();
    if len <= TOOL_TEXT_CAP {
        return text.to_string();
    }
    let head: String = text.chars().take(TOOL_TEXT_HEAD).collect();
    let tail: String = text.chars().skip(len - TOOL_TEXT_TAIL).collect();
    let omitted = len - TOOL_TEXT_HEAD - TOOL_TEXT_TAIL;
    format!("{head}\n… omitted {omitted} characters …\n{tail}")
}

pub(super) fn strip_capability_lines(system: &str) -> String {
    system
        .lines()
        .filter(|line| {
            !line.contains("load_skill")
                && !line.contains("mcp__server__tool")
                && !line.contains("not connected")
                && !line.contains("not auto-loaded")
                && !line.contains("MCP this turn")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_named_chat_checks_out_a_worktree_and_a_blank_name_stays() {
        let dir = tempfile::tempdir().unwrap();
        let projects = dir.path().join("projects");
        let repo = projects.join("billing");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("README.md"), "hi").unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git(&["init", "-b", "main"]);
        git(&["config", "--local", "commit.gpgsign", "false"]);
        git(&["config", "user.email", "dev@example.com"]);
        git(&["config", "user.name", "Dev"]);
        git(&["add", "."]);
        git(&["commit", "-m", "init"]);
        let data = dir.path().join("app-data");
        let stay = place_for_new_chat(&repo, &data, &[projects.clone()], "  ").unwrap();
        assert_eq!(stay.workspace, repo);
        assert!(!stay.branched);
        let moved = place_for_new_chat(&repo, &data, &[projects], "feat/login").unwrap();
        assert!(moved.branched);
        let folder = moved.workspace.to_string_lossy();
        assert!(folder.contains("worktrees"), "{folder}");
        assert!(folder.contains("feat-login"), "{folder}");
        let opened = std::fs::canonicalize(&moved.workspace).unwrap();
        let repo_real = std::fs::canonicalize(&repo).unwrap();
        assert!(
            !opened.starts_with(&repo_real),
            "worktree landed inside the project: {}",
            opened.display()
        );
        assert!(opened.starts_with(std::fs::canonicalize(&data).unwrap()));
        assert!(!repo.join("worktrees").exists());
        assert!(moved
            .worktrees
            .iter()
            .any(|row| row.branch.as_deref() == Some("feat/login")));
        let head = std::process::Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "main");
    }

    #[test]
    fn a_prompt_reaches_a_chat_stored_on_a_linked_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let projects = dir.path().join("projects");
        let repo = projects.join("billing");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("README.md"), "hi").unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git(&["init", "-b", "main"]);
        git(&["config", "--local", "commit.gpgsign", "false"]);
        git(&["config", "user.email", "dev@example.com"]);
        git(&["config", "user.name", "Dev"]);
        git(&["add", "."]);
        git(&["commit", "-m", "init"]);
        let data = dir.path().join("app-data");
        let branch = place_for_new_chat(&repo, &data, &[projects.clone()], "fix/issue-5").unwrap();
        let store = crate::workspace::paths::path_string(&branch.workspace);
        let created = crate::workspace::group_chats::create_project_chat(
            &data,
            &store,
            "Issue 5",
            "The hash router is wrong.",
            "",
            "",
            None,
            "",
            "",
        )
        .unwrap();
        let here = crate::workspace::paths::path_string(&repo);
        let store =
            checkout_store(&data, &repo, &here, &[projects], &created.summary.id, "").unwrap();
        let prompted = crate::workspace::group_chats::prompt_project_chat(
            &data,
            &store,
            &created.summary.id,
            "Fix the router.",
            "current-chat",
        )
        .unwrap();
        assert_eq!(prompted.created.workspace, store);
        let text =
            crate::workspace::group_chats::read_project_chat(&data, &store, &created.summary.id)
                .unwrap();
        assert!(text.contains("The hash router is wrong."), "{text}");
        assert!(text.contains("Fix the router."), "{text}");
        let on_main = crate::workspace::group_chats::list_project_chats(
            &data,
            &crate::workspace::paths::path_string(&repo),
            false,
            "",
        )
        .unwrap_or_default();
        assert!(
            !on_main.contains(&created.summary.id),
            "the issue chat must stay on its worktree, not the main checkout: {on_main}"
        );
        let listed = list_group_chats(
            &data,
            &repo,
            &crate::workspace::paths::path_string(&repo),
            &serde_json::Map::new(),
            "current-chat",
        )
        .unwrap();
        assert!(listed.contains(&created.summary.id), "{listed}");
        assert!(listed.contains("Issue 5"), "{listed}");
        assert!(listed.contains("fix/issue-5"), "{listed}");
        let mut read_args = serde_json::Map::new();
        read_args.insert(
            "id".into(),
            serde_json::Value::String(created.summary.id.clone()),
        );
        let read = read_group_chat(
            &data,
            &repo,
            &crate::workspace::paths::path_string(&repo),
            &read_args,
        )
        .unwrap();
        assert!(read.contains("Fix the router."), "{read}");
    }

    #[test]
    fn long_tool_text_keeps_head_and_tail() {
        let short = "a".repeat(TOOL_TEXT_CAP);
        assert_eq!(cap_tool_text(&short), short);
        let long = format!(
            "{}{}{}",
            "H".repeat(TOOL_TEXT_HEAD),
            "M".repeat(5_000),
            "T".repeat(TOOL_TEXT_TAIL)
        );
        let capped = cap_tool_text(&long);
        let omitted = long.chars().count() - TOOL_TEXT_HEAD - TOOL_TEXT_TAIL;
        let marker = format!("\n… omitted {omitted} characters …\n");
        let (head, rest) = capped.split_once(&marker).unwrap();
        assert_eq!(head, "H".repeat(TOOL_TEXT_HEAD));
        assert_eq!(rest, "T".repeat(TOOL_TEXT_TAIL));
        assert!(capped.chars().count() < long.chars().count());
    }

    #[test]
    fn a_normal_project_can_list_and_read_other_chats() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let key = crate::workspace::paths::path_string(project.path());
        let prompt = group_prompt(project.path());
        assert!(prompt.contains("other chats"), "{prompt}");
        assert!(
            prompt.contains("Do not call them at the start of a conversation"),
            "{prompt}"
        );
        assert!(
            !prompt.contains("Use list_chats and read_chat to read them"),
            "{prompt}"
        );
        assert!(prompt.contains("user asked for another chat"), "{prompt}");

        let tools = turn_tools(project.path(), "conv");
        let read = tools
            .iter()
            .find(|tool| {
                tool.pointer("/function/name").and_then(Value::as_str) == Some("read_chat")
            })
            .expect("read_chat");
        let required = read
            .pointer("/function/parameters/required")
            .and_then(Value::as_array)
            .unwrap();
        assert!(required.iter().any(|name| name.as_str() == Some("id")));
        assert!(!required.iter().any(|name| name.as_str() == Some("alias")));

        let current = crate::workspace::group_chats::create_project_chat(
            data.path(),
            &key,
            "Current",
            "This one.",
            "",
            "",
            None,
            "",
            "",
        )
        .unwrap();
        let other = crate::workspace::group_chats::create_project_chat(
            data.path(),
            &key,
            "Login bug",
            "token check",
            "",
            "",
            None,
            "",
            "",
        )
        .unwrap();
        let args = serde_json::Map::new();
        let listed = list_group_chats(
            data.path(),
            project.path(),
            &key,
            &args,
            &current.summary.id,
        )
        .unwrap();
        assert!(listed.contains(&other.summary.id), "{listed}");
        assert!(listed.contains("Login bug"), "{listed}");
        assert!(!listed.contains(&current.summary.id), "{listed}");

        let mut read_args = serde_json::Map::new();
        read_args.insert("id".into(), Value::String(other.summary.id.clone()));
        let text = read_group_chat(data.path(), project.path(), &key, &read_args).unwrap();
        assert!(text.contains("token check"), "{text}");
        assert!(!text.starts_with("api "), "{text}");
    }

    #[test]
    fn a_new_chat_can_go_to_another_project() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let conn = crate::appdb::open(data.path()).unwrap();
        let add = |name: &str| {
            let dir = root.path().join(name);
            std::fs::create_dir_all(&dir).unwrap();
            PathBuf::from(crate::appdb::add_project(&conn, &dir).unwrap().path)
        };
        let (here, api, web) = (add("here"), add("api"), add("web"));
        let pick = |from: &Path, value: Value| {
            other_project(data.path(), from, value.as_object().unwrap())
                .map(|found| found.map(|project| PathBuf::from(project.path)))
        };

        assert_eq!(pick(&here, json!({})).unwrap(), None);
        assert_eq!(pick(&here, json!({ "project": "Here" })).unwrap(), None);
        let unsaved = root.path().join("unsaved");
        std::fs::create_dir_all(&unsaved).unwrap();
        let own = pick(&unsaved, json!({ "project": "unsaved" })).unwrap();
        assert_eq!(own, None);
        for named in [json!({ "project": "api" }), json!({ "alias": "api" })] {
            assert_eq!(pick(&here, named).unwrap(), Some(api.clone()));
        }
        assert!(pick(&here, json!({ "project": "nope" })).is_err());

        let group = crate::workspace::group::create_group(
            data.path(),
            &root.path().join("groups"),
            "apps",
            &[api.clone(), web],
        )
        .unwrap();
        let group = PathBuf::from(group.path);
        assert_eq!(pick(&group, json!({ "alias": "api" })).unwrap(), None);
        assert_eq!(pick(&group, json!({})).unwrap(), None);
        let outside = pick(&group, json!({ "alias": "here" })).unwrap();
        assert_eq!(outside, Some(here));
    }

    #[test]
    fn a_child_is_only_offered_the_tools_it_may_run() {
        let dir = tempfile::tempdir().unwrap();
        let offered = |extra: &[Value]| -> Vec<String> {
            let base = super::super::super::tool_schema::tools_json(false);
            let merged = super::super::super::chat::merge_tools(base, extra);
            merged
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["function"]["name"].as_str().expect("marker leaked").to_string())
                .collect()
        };
        let child = |kind: &str| {
            let mut extra = tools_for_child(dir.path(), "child-tools-test", kind);
            extra.push(json!({"type":"function","function":{"name":"mcp__demo__ping"}}));
            offered(&extra)
        };
        let writes = ["write_file", "edit_file", "run_command", "git_commit", "create_chat", "send_prompt"];
        for kind in ["explore", "plan", "general-purpose"] {
            let names = child(kind);
            let has = |name: &str| names.iter().any(|row| row == name);
            for name in ["read_file", "grep", "git_log", "web_search", "list_chats", "mcp__demo__ping"] {
                assert!(has(name), "{kind} lost {name}");
            }
            for name in ["spawn_subagent", "todo_write", "enter_plan_mode", "exit_plan_mode"] {
                assert!(!has(name), "{kind} was offered {name}");
            }
            for name in writes {
                assert_eq!(has(name), kind == "general-purpose", "{kind}: {name}");
            }
        }
        let parent = offered(&turn_tools(dir.path(), "child-tools-test"));
        for name in writes.into_iter().chain(["spawn_subagent", "todo_write"]) {
            assert!(parent.iter().any(|row| row == name), "parent lost {name}");
        }
    }
}

#[cfg(test)]
mod shell_guard_tests {
    #[test]
    fn the_agent_shell_uses_the_shared_file_edit_guard() {
        let source = include_str!("tools.rs");
        assert!(
            source.contains("refuse_shell_file_edit"),
            "desktop run_shell must refuse file rewrites for every model"
        );
        let err = twanagent_service::refuse_shell_file_edit(
            "python3 - << 'PY'\nfrom pathlib import Path\np = Path(\"a.ts\")\np.write_text(\"x\")\nPY\n",
        )
        .unwrap_err();
        assert!(err.to_string().contains("edit_file"));
    }
}
