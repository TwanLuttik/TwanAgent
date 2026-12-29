//! The local chat door. The service owns the turn. This module calls the model,
//! runs the desktop-only tools, and paints service frames on `dev-local-turn`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;

use super::context::agent_instructions;
use super::drive::{self, await_round_reporting, stream_round};
use super::tools::{self, capability_roots, turn_tools};
use super::{
    emit, normalize_permission, prepare_transcript, record_round_usage, save, LiveTurn,
    LocalTurnStart, ShellWait,
};

pub(super) fn run(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    request: &LocalTurnStart,
    live: &Arc<LiveTurn>,
) {
    let id = request.conversation_id.trim();
    if id.is_empty() {
        return;
    }
    let home = crate::workspace::paths::home_dir().unwrap_or_default();
    let roots = capability_roots(workspace);
    let catalog = drive::turn_catalog(data_dir, &request.workspace);
    // MCP connect is the slow part. Save the transcript while those servers answer.
    let cap_id = id.to_string();
    let (cap_tx, cap_rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let guard =
            twanagent_service::capabilities::install_catalog(&cap_id, &roots, &home, &catalog);
        let _ = cap_tx.send(guard);
    });
    let model = if request.model.trim().is_empty() {
        twanagent_service::xai::DEFAULT_MODEL.to_string()
    } else {
        request.model.trim().to_string()
    };
    let provider = crate::model_providers::registry::find(&model);
    let plan = crate::model_providers::registry::plan_mode(provider);
    let permission = normalize_permission(&request.permission);
    let (transcript, already_prompted) = prepare_transcript(
        live,
        data_dir,
        &request.workspace,
        id,
        request.messages.clone(),
    );
    let prompt = user_prompt(&transcript);
    if prompt.is_empty() {
        emit(app, id, "error", Some("prompt is empty".into()), None, None);
        return;
    }
    let from = live.saved_len.load(Ordering::Relaxed);
    if from <= transcript.len() {
        save(data_dir, &request.workspace, id, &transcript, from, None);
    }
    let _capabilities = match cap_rx.recv() {
        Ok(guard) => guard,
        Err(_) => {
            emit(
                app,
                id,
                "error",
                Some("skills and MCP did not start".into()),
                None,
                None,
            );
            return;
        }
    };
    // The side thread installed the session. This thread is the one that calls the model.
    _capabilities.bind();
    // The context panel reads this after the turn ends and the session guard drops.
    twanagent_service::capabilities::remember(id);
    let store = super::super::conv::conv_store_dir(data_dir, &request.workspace);
    let service = match twanagent_service::ProjectService::open(workspace, &store) {
        Ok(service) => service,
        Err(err) => {
            emit(app, id, "error", Some(err.to_string()), None, None);
            return;
        }
    };
    let captain_chat = service
        .get_conversation(id)
        .map(|row| row.kind == "captain")
        .unwrap_or(false);
    let files = DesktopWorkspace {
        root: workspace.to_path_buf(),
        app: app.clone(),
        conversation_id: id.to_string(),
        live: live.clone(),
    };
    let app_ask = app.clone();
    let id_ask = id.to_string();
    let live_ask = live.clone();
    let ask = Arc::new(move |command: &str, _description: &str| {
        ask_shell(&app_ask, &id_ask, command, &live_ask)
    });
    let app_extra = app.clone();
    let id_extra = id.to_string();
    let workspace_extra = workspace.to_path_buf();
    let data_extra = data_dir.to_path_buf();
    let workspace_key = request.workspace.clone();
    let permission_extra = permission.clone();
    let journey = request.journey_id.clone();
    let allow_spawn = request.allow_spawn;
    let model_extra = model.clone();
    let effort = request.effort.clone();
    let window = request.context_window;
    let live_extra = live.clone();
    let plan_extra = plan;
    let extra = Arc::new(
        move |call_id: &str,
              name: &str,
              arguments: &str|
              -> Option<twanagent_service::ExtraOutput> {
            if !desktop_tool(name) {
                return None;
            }
            let call = crate::workspace::types::DevToolCall {
                id: call_id.to_string(),
                name: name.to_string(),
                arguments: arguments.to_string(),
            };
            let ran = drive::run_tool(
                &app_extra,
                &id_extra,
                &id_extra,
                &workspace_extra,
                &data_extra,
                &workspace_key,
                &call,
                &permission_extra,
                journey.as_deref(),
                plan_extra,
                allow_spawn,
                &model_extra,
                &effort,
                window,
                &live_extra,
            );
            Some(twanagent_service::ExtraOutput {
                text: ran.text,
                images: ran.images,
            })
        },
    );
    let app_model = app.clone();
    let id_model = id.to_string();
    let workspace_model = workspace.to_path_buf();
    let data_model = data_dir.to_path_buf();
    let workspace_key_model = request.workspace.clone();
    let system = request.system.clone();
    let permission_model = permission.clone();
    let model_call = model.clone();
    let effort_model = request.effort.clone();
    let window_model = request
        .context_window
        .filter(|value| *value > 0)
        .unwrap_or(0);
    let journey_model = request.journey_id.clone();
    let live_model = live.clone();
    let mut complete = move |messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
        let summary = summary_request(messages);
        let mut prompt_messages = messages.to_vec();
        if !summary {
            install_instructions(
                &mut prompt_messages,
                &workspace_model,
                &system,
                &permission_model,
                &model_call,
                plan,
                &id_model,
                captain_chat,
            );
        }
        let tools = if summary {
            Vec::new()
        } else if captain_chat {
            let mut tools = turn_tools(&workspace_model, &id_model);
            tools.extend(super::super::tool_schema::captain_tools());
            tools
        } else {
            turn_tools(&workspace_model, &id_model)
        };
        let stream_id = if summary {
            format!("compact:{id_model}")
        } else {
            id_model.clone()
        };
        let wait = stream_round(
            &app_model,
            &id_model,
            &stream_id,
            None,
            &model_call,
            &effort_model,
            window_model,
            prompt_messages,
            &live_model.cancel,
            if summary { None } else { journey_model.clone() },
            summary,
            tools,
        );
        let round = await_round_reporting(wait, |kind, text| {
            if text.is_empty() {
                return;
            }
            if kind == "reasoning" {
                on_delta(&format!("{}{text}", twanagent_service::REASONING_MARK));
            } else if kind == "delta" {
                on_delta(text);
            }
        })
        .map_err(|err| twanagent_service::Error::Other(err.to_string()))?;
        if round.error.is_none() {
            record_round_usage(
                &data_model,
                &workspace_key_model,
                &id_model,
                &model_call,
                round.usage.as_ref(),
            );
        }
        Ok(service_round(round))
    };
    let member_model = model.clone();
    let member_effort = request.effort.clone();
    let member_permission = permission.clone();
    let member_window = request
        .context_window
        .filter(|value| *value > 0)
        .unwrap_or(0);
    let turn = twanagent_service::TurnRequest {
        conversation_id: id.to_string(),
        prompt,
        model,
        effort: request.effort.clone(),
        permission,
        project: request.workspace.clone(),
        context_window: request.context_window.filter(|value| *value > 0),
        service_tier: request.service_tier.clone(),
        models_used: Vec::new(),
        already_prompted,
    };
    let app_paint = app.clone();
    let id_paint = id.to_string();
    let data_paint = data_dir.to_path_buf();
    let workspace_paint = request.workspace.clone();
    let live_paint = live.clone();
    let parent_for_member = id_paint.clone();
    let paint_event = |event| {
        paint(
            &app_paint,
            &id_paint,
            &data_paint,
            &workspace_paint,
            &live_paint,
            event,
        )
    };
    let outcome = if captain_chat {
        let app_member = app.clone();
        let data_member = data_dir.to_path_buf();
        let workspace_member = workspace.to_path_buf();
        let key_member = request.workspace.clone();
        let live_member = live.clone();
        let service_member = service.clone();
        let mut drive_member = move |child_id: &str| {
            let child_id = child_id.to_string();
            let name = service_member
                .get_conversation(&child_id)
                .map(|row| row.title)
                .unwrap_or_else(|_| "A member".into());
            let app_member = app_member.clone();
            let data_member = data_member.clone();
            let workspace_member = workspace_member.clone();
            let key_member = key_member.clone();
            let live_member = live_member.clone();
            let model_member = member_model.clone();
            let effort_member = member_effort.clone();
            let permission_member = member_permission.clone();
            let parent_id = parent_for_member.clone();
            std::thread::spawn(move || {
                run_member(
                    app_member,
                    data_member,
                    workspace_member,
                    key_member,
                    parent_id,
                    child_id,
                    model_member,
                    effort_member,
                    permission_member,
                    member_window,
                    live_member,
                );
            });
            Ok(format!(
                "{name} started and is working in the background. Reply to the user now in one short message. Do not wait for them. The user can send another message while they work. Leave them running unless the user wants them stopped."
            ))
        };
        twanagent_service::run_live_turn_driven(
            &service,
            &turn,
            &files,
            &mut complete,
            Some(ask),
            Some(extra),
            Some(live.cancel.clone()),
            paint_event,
            None,
            Some(&mut drive_member),
        )
    } else {
        twanagent_service::run_live_turn_with(
            &service,
            &turn,
            &files,
            &mut complete,
            Some(ask),
            Some(extra),
            Some(live.cancel.clone()),
            paint_event,
            None,
        )
    };
    if let Err(err) = outcome {
        emit(
            &app_paint,
            &id_paint,
            "error",
            Some(err.to_string()),
            None,
            None,
        );
    }
}

fn emit_channel(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    parent_id: &str,
) {
    let store = super::super::conv::conv_store_dir(data_dir, workspace_key);
    let Ok(service) = twanagent_service::ProjectService::open(workspace, &store) else {
        return;
    };
    let Ok(parent) = service.get_conversation(parent_id) else {
        return;
    };
    emit(
        app,
        parent_id,
        "channel",
        None,
        None,
        Some(json!({
            "id": parent_id,
            "messages": parent.messages,
        })),
    );
}

/// The member runs after the lead's turn has already moved on.
fn run_member(
    app: AppHandle,
    data_dir: PathBuf,
    workspace: PathBuf,
    workspace_key: String,
    parent_id: String,
    child_id: String,
    model: String,
    effort: String,
    permission: String,
    context_window: u64,
    live: Arc<LiveTurn>,
) {
    let store = super::super::conv::conv_store_dir(&data_dir, &workspace_key);
    let Ok(service) = twanagent_service::ProjectService::open(&workspace, &store) else {
        return;
    };
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut children) = live.children.lock() {
        children.push(cancel.clone());
    }
    if let Ok(mut streams) = live.child_streams.lock() {
        streams.push(child_id.clone());
    }
    let files = DesktopWorkspace {
        root: workspace.clone(),
        app: app.clone(),
        conversation_id: child_id.clone(),
        live: live.clone(),
    };
    let app_ask = app.clone();
    let parent_ask = parent_id.clone();
    let live_ask = live.clone();
    let ask = Arc::new(move |command: &str, _description: &str| {
        ask_shell(&app_ask, &parent_ask, command, &live_ask)
    });
    let app_hook = app.clone();
    let data_hook = data_dir.clone();
    let workspace_hook = workspace.clone();
    let key_hook = workspace_key.clone();
    let parent_hook = parent_id.clone();
    let round_cancel = cancel.clone();
    let round_child = child_id.clone();
    let round_workspace = workspace.clone();
    let mut complete = move |messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
        let mut prompt_messages = messages.to_vec();
        install_instructions(
            &mut prompt_messages,
            &round_workspace,
            "",
            &permission,
            &model,
            false,
            &round_child,
            false,
        );
        let tools = turn_tools(&round_workspace, &round_child);
        let wait = stream_round(
            &app,
            &round_child,
            &round_child,
            None,
            &model,
            &effort,
            context_window,
            prompt_messages,
            &round_cancel,
            None,
            false,
            tools,
        );
        let round = await_round_reporting(wait, |kind, text| {
            if !text.is_empty() && kind == "delta" {
                on_delta(text);
            }
        })
        .map_err(|err| twanagent_service::Error::Other(err.to_string()))?;
        Ok(service_round(round))
    };
    let _ = twanagent_service::captain::with_channel_hook(
        move || {
            emit_channel(
                &app_hook,
                &data_hook,
                &workspace_hook,
                &key_hook,
                &parent_hook,
            )
        },
        || {
            twanagent_service::captain::drive_teammate_with(
                &service,
                &files,
                &child_id,
                &mut complete,
                Some(ask),
                Some(cancel),
            )
        },
    );
}

struct DesktopWorkspace {
    root: PathBuf,
    app: AppHandle,
    conversation_id: String,
    live: Arc<LiveTurn>,
}

impl twanagent_service::tools::Workspace for DesktopWorkspace {
    fn read(&self, path: &str) -> twanagent_service::Result<String> {
        local_files(&self.root).read(path)
    }
    fn write(&self, path: &str, contents: &str) -> twanagent_service::Result<()> {
        local_files(&self.root).write(path, contents)
    }
    fn edit(&self, path: &str, old: &str, new: &str) -> twanagent_service::Result<()> {
        local_files(&self.root).edit(path, old, new)
    }
    fn list(&self, path: &str) -> twanagent_service::Result<String> {
        local_files(&self.root).list(path)
    }
    fn grep(&self, pattern: &str, path: &str, glob: &str) -> twanagent_service::Result<String> {
        local_files(&self.root).grep(pattern, path, glob)
    }
    fn glob(&self, pattern: &str, path: &str) -> twanagent_service::Result<String> {
        local_files(&self.root).glob(pattern, path)
    }
    fn run(&self, command: &str) -> twanagent_service::Result<String> {
        // Approval already happened. Running here keeps the command card and Stop.
        tools::run_shell(
            &self.app,
            &self.conversation_id,
            &self.root,
            command,
            "",
            "approve-all",
            &self.live,
        )
        .map_err(|err| twanagent_service::Error::Other(err.to_string()))
    }
}

fn local_files(root: &Path) -> twanagent_service::tools::LocalWorkspace {
    twanagent_service::tools::LocalWorkspace {
        root: root.to_path_buf(),
    }
}

fn ask_shell(app: &AppHandle, conversation_id: &str, command: &str, live: &LiveTurn) -> bool {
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
    rx.recv_timeout(Duration::from_secs(600)).unwrap_or(false)
}

/// Tools the service loop does not run. File tools stay here so a group path is
/// split before the shared call, and `list_dir` keeps the chat's JSON shape.
fn desktop_tool(name: &str) -> bool {
    matches!(
        name,
        "list_dir"
            | "grep"
            | "glob"
            | "read_file"
            | "write_file"
            | "edit_file"
            | "git_status"
            | "git_diff"
            | "git_log"
            | "git_commit"
            | "web_search"
            | "browser_screenshot"
            | "list_chats"
            | "read_chat"
            | "create_chat"
            | "send_prompt"
            | "todo_write"
            | "update_journey_knowledge"
            | "enter_plan_mode"
            | "exit_plan_mode"
            | "spawn_subagent"
    )
}

fn user_prompt(messages: &[Value]) -> String {
    super::last_user_text(messages)
}

fn summary_request(messages: &[Value]) -> bool {
    messages
        .first()
        .and_then(|message| message.get("role"))
        .and_then(Value::as_str)
        == Some("system")
        && messages
            .first()
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            == Some("Reply with the summary only. Do not call tools.")
}

/// The captain is the person in the channel, not a coding agent that disappears into a task.
fn captain_instructions(workspace: &Path, permission: &str) -> String {
    let members = match permission {
        "approve-all" => "Members may edit files and run shell without asking.",
        "read-only" => "Read-only: members must not edit files or run shell.",
        _ => "Members' file edits apply immediately. Their shell commands wait for approval in this conversation.",
    };
    format!(
        "You are the team lead in this conversation. The user is talking to you. Reply the way a person would: short, in your own words, about what they just said. Do not dump a status report, a plan outline, or a list of tools.\n\
Workspace: {workspace}\n\
{members}\n\
You stay in this conversation. Real work goes to a member with assign. Members are scout (read and search), builder (edit files and run commands), and reviewer (read the result and report problems). You do not edit files, commit, or spawn a subagent. A short shell command is fine. Anything longer than a quick check goes to a builder.\n\
assign returns as soon as the member starts. They work in the background and post in this channel. Reply to the user then. Do not wait for them, and do not pretend you are doing their job.\n\
The user can send another message while a member is still working. That message is the next thing they said. Answer it. Leave the member working unless they want that work stopped or changed. If they do, call stop_member, then assign again when there is a new task. Two members can work at once, and you can talk about something else at the same time.\n\
ask_user only when a person has to decide. options are buttons. Leave options empty when they should type.\n\
When a member posts a result, mention it in your next reply if it matters. Do not ignore the user to watch a member.",
        workspace = workspace.display(),
    )
}

fn install_instructions(
    messages: &mut Vec<Value>,
    workspace: &Path,
    system: &str,
    permission: &str,
    model: &str,
    plan: bool,
    conversation_id: &str,
    captain: bool,
) {
    let block = twanagent_service::capabilities::prompt_block(conversation_id);
    let instructions = if captain {
        let brief = captain_instructions(workspace, permission);
        let with_block = if block.is_empty() {
            brief
        } else {
            format!("{brief}\n{block}")
        };
        super::context::append_app_tools_line(&with_block)
    } else {
        agent_instructions(workspace, system, permission, model, plan, conversation_id)
    };
    if let Some(first) = messages.first_mut() {
        let role = first.get("role").and_then(Value::as_str);
        let content = first.get("content").and_then(Value::as_str).unwrap_or("");
        if role == Some("system") && !block.is_empty() && content == block {
            first["content"] = Value::String(instructions);
            return;
        }
    }
    messages.insert(0, json!({ "role": "system", "content": instructions }));
}

fn service_round(round: drive::Round) -> twanagent_service::Round {
    twanagent_service::Round {
        text: round.text,
        tool_calls: round
            .tool_calls
            .into_iter()
            .map(|call| twanagent_service::ToolCall {
                id: call.id,
                name: call.name,
                arguments: call.arguments,
            })
            .collect(),
        error: round.error,
        usage: round.usage.map(|usage| twanagent_service::RoundUsage {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            cache_read_tokens: usage.cache_read_tokens,
        }),
        reasoning: round.reasoning,
        reasoning_items: round.reasoning_items,
        thinking: round
            .thinking
            .iter()
            .filter_map(|block| serde_json::to_value(block).ok())
            .collect(),
        content_blocks: round.content_blocks,
    }
}

struct Painted {
    kind: &'static str,
    text: Option<String>,
    tool: Option<crate::workspace::types::DevToolCall>,
    saved: Option<Value>,
}

fn painted(id: &str, event: twanagent_service::TurnEvent) -> Painted {
    match event {
        twanagent_service::TurnEvent::Status(text) => Painted {
            kind: "status",
            text: Some(text),
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Delta(text) => Painted {
            kind: "delta",
            text: Some(text),
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Reasoning(text) => Painted {
            kind: "reasoning",
            text: Some(text),
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Tool {
            id: call_id,
            name,
            arguments,
        } => Painted {
            kind: "tool",
            text: Some(name.clone()),
            tool: Some(crate::workspace::types::DevToolCall {
                id: call_id,
                name,
                arguments,
            }),
            saved: None,
        },
        twanagent_service::TurnEvent::Refresh => Painted {
            kind: "refresh",
            text: None,
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Reply(text) => Painted {
            kind: "reply",
            text: Some(text),
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Saved {
            messages,
            from_index,
            context_usage,
            compaction,
        } => {
            let mut conversation = json!({
                "id": id,
                "messages": messages,
                "from_index": from_index,
            });
            if let Some(usage) = context_usage {
                conversation["context_usage"] = usage;
            }
            if let Some(compaction) = compaction {
                conversation["compaction"] = compaction;
            }
            Painted {
                kind: "saved",
                text: None,
                tool: None,
                saved: Some(conversation),
            }
        }
        twanagent_service::TurnEvent::Done(_) => Painted {
            kind: "done",
            text: None,
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::Error(text) => Painted {
            kind: "error",
            text: Some(text),
            tool: None,
            saved: None,
        },
        // The ask callback already opened the shell card. This frame is the hosted socket.
        twanagent_service::TurnEvent::ShellApproval { .. } => Painted {
            kind: "status",
            text: None,
            tool: None,
            saved: None,
        },
        twanagent_service::TurnEvent::NeedsUser { question, .. } => Painted {
            kind: "needs-user",
            text: Some(question),
            tool: None,
            saved: None,
        },
    }
}

fn paint(
    app: &AppHandle,
    id: &str,
    data_dir: &Path,
    workspace: &str,
    live: &LiveTurn,
    event: twanagent_service::TurnEvent,
) {
    if matches!(event, twanagent_service::TurnEvent::ShellApproval { .. }) {
        return;
    }
    let stopped = matches!(event, twanagent_service::TurnEvent::Done(_))
        && live.cancel.load(Ordering::Relaxed);
    let saving = matches!(event, twanagent_service::TurnEvent::Saved { .. });
    let painted = painted(id, event);
    let kind = if stopped { "stopped" } else { painted.kind };
    emit(app, id, kind, painted.text, painted.tool, painted.saved);
    if saving {
        // The sidebar can catch up after this frame. Indexing here used to sit
        // on the turn thread between the model rounds.
        super::index_saved_later(data_dir, workspace, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_git_and_search_stay_on_the_desktop_hook() {
        assert!(desktop_tool("enter_plan_mode"));
        assert!(desktop_tool("exit_plan_mode"));
        assert!(desktop_tool("git_commit"));
        assert!(desktop_tool("web_search"));
        assert!(desktop_tool("browser_screenshot"));
        assert!(desktop_tool("spawn_subagent"));
        assert!(desktop_tool("update_journey_knowledge"));
        assert!(desktop_tool("list_dir"));
        assert!(!desktop_tool("run_command"));
        assert!(!desktop_tool("load_skill"));
    }

    #[test]
    fn a_tool_card_a_reply_and_reasoning_keep_their_event_names() {
        let tool = painted(
            "chat",
            twanagent_service::TurnEvent::Tool {
                id: "1".into(),
                name: "read_file".into(),
                arguments: "{}".into(),
            },
        );
        assert_eq!(tool.kind, "tool");
        assert_eq!(tool.text.as_deref(), Some("read_file"));
        assert_eq!(tool.tool.unwrap().id, "1");
        let reply = painted("chat", twanagent_service::TurnEvent::Reply("hi".into()));
        assert_eq!(reply.kind, "reply");
        assert_eq!(reply.text.as_deref(), Some("hi"));
        let reasoning = painted(
            "chat",
            twanagent_service::TurnEvent::Reasoning("think".into()),
        );
        assert_eq!(reasoning.kind, "reasoning");
        assert_eq!(reasoning.text.as_deref(), Some("think"));
        let saved = painted(
            "chat",
            twanagent_service::TurnEvent::Saved {
                messages: vec![json!({ "role": "assistant", "content": "hi" })],
                from_index: 2,
                context_usage: None,
                compaction: None,
            },
        );
        assert_eq!(saved.kind, "saved");
        assert_eq!(saved.saved.unwrap()["from_index"], 2);
    }

    #[test]
    fn a_summary_request_is_not_given_the_agent_instructions() {
        let messages = vec![
            json!({ "role": "system", "content": "Reply with the summary only. Do not call tools." }),
            json!({ "role": "user", "content": "Conversation:\nhello" }),
        ];
        assert!(summary_request(&messages));
        assert!(!summary_request(&[
            json!({ "role": "user", "content": "hello" })
        ]));
    }
}
