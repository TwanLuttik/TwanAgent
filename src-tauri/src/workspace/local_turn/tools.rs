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
    let allowed = match permission {
        "approve-all" => true,
        "read-only" => false,
        _ => ask_shell(app, conversation_id, command, live)?,
    };
    if !allowed {
        return Ok("User skipped this command.".into());
    }
    if let Err(err) = twanagent_service::refuse_shell_file_edit(command) {
        return Err(Error::Other(err.to_string()));
    }
    if stopped_flag(&live.cancel) {
        return Ok("Skipped: stopped.".into());
    }
    // Provider tool ids repeat (`tool_0`) across chats and subagents. The process
    // map is global, so that id would let Stop kill the other command.
    let command_id = uuid::Uuid::new_v4().to_string();
    if let Ok(mut commands) = live.commands.lock() {
        commands.push(command_id.clone());
    }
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
    let outcome =
        super::super::cmd::run_command_streaming(workspace, command, &command_id, move |chunk| {
            emit_command(&app_chunks, &id, "command", &chunk_id, chunk, "");
        });
    if let Ok(mut commands) = live.commands.lock() {
        commands.retain(|running| running != &command_id);
    }
    let reported = if stopped_flag(&live.cancel) {
        "Skipped: stopped.".to_string()
    } else {
        match &outcome {
            Ok(text) => text.clone(),
            Err(err) => format!("Error: {err}"),
        }
    };
    emit_command(
        app,
        conversation_id,
        "command-exit",
        &command_id,
        &reported,
        "",
    );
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

/// Explore and plan children do not see write, shell, plan, or todo tools.
/// MCP tools the user enabled stay. The parent list is unchanged.
pub(super) fn tools_for_child(
    workspace: &Path,
    conversation_id: &str,
    child_type: &str,
) -> Vec<Value> {
    let tools = turn_tools(workspace, conversation_id);
    if child_type != "explore" && child_type != "plan" {
        return tools;
    }
    tools
        .into_iter()
        .filter(|tool| !child_omits(tool_name(tool)))
        .collect()
}

fn tool_name(tool: &Value) -> &str {
    tool.get("function")
        .and_then(|row| row.get("name"))
        .and_then(Value::as_str)
        .or_else(|| tool.get("name").and_then(Value::as_str))
        .unwrap_or("")
}

fn child_omits(name: &str) -> bool {
    matches!(
        name,
        "write_file"
            | "edit_file"
            | "run_command"
            | "todo_write"
            | "enter_plan_mode"
            | "exit_plan_mode"
    )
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
    super::super::group_chats::read_project_chat(
        data_dir,
        store_key(workspace, workspace_key).as_str(),
        str_arg(args, "id"),
    )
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
) -> Result<String> {
    let message = str_arg(args, "message");
    let title = str_arg(args, "title");
    let worktree_name = str_arg(args, "worktree").trim();
    if !worktree_name.is_empty() && super::super::group::layout(workspace).is_some() {
        return Err(Error::Other(
            "a group cannot start a worktree chat. Create it in one project.".into(),
        ));
    }
    let place = if worktree_name.is_empty() {
        NewChatPlace {
            workspace: workspace.to_path_buf(),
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
        let placed = place_for_new_chat(workspace, data_dir, &roots, worktree_name)?;
        let canon = state.register_workspace(app, &placed.workspace)?;
        NewChatPlace {
            workspace: canon,
            ..placed
        }
    };
    let chat_key = if place.branched {
        super::super::paths::path_string(&place.workspace)
    } else {
        store_key(workspace, workspace_key)
    };
    let created = if let Some(layout) = super::super::group::layout(workspace) {
        super::super::group_chats::create_member_chat(
            data_dir,
            &layout,
            str_arg(args, "alias"),
            title,
            message,
            model,
            effort,
            context_window,
            permission,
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
        )?
    };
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
    fn explore_and_plan_drop_write_tools_and_keep_mcp() {
        let tools = vec![
            json!({"type":"function","function":{"name":"write_file"}}),
            json!({"type":"function","function":{"name":"edit_file"}}),
            json!({"type":"function","function":{"name":"run_command"}}),
            json!({"type":"function","function":{"name":"todo_write"}}),
            json!({"type":"function","function":{"name":"enter_plan_mode"}}),
            json!({"type":"function","function":{"name":"read_file"}}),
            json!({"name":"mcp__demo__ping"}),
        ];
        let kept: Vec<&str> = tools
            .iter()
            .filter(|tool| !child_omits(tool_name(tool)))
            .map(|tool| tool_name(tool))
            .collect();
        assert_eq!(kept, vec!["read_file", "mcp__demo__ping"]);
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
