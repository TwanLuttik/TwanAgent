use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::super::types::DevToolCall;
use super::context::{
    build_prompt, context_failure_text, fit_prompt, load_budget, recover_overflow, Fit,
};
use super::subagent::{emit_subagent, spawn_subagent};
use super::tools::{
    ask_plan, cap_tool_text, capability_roots, commit_files, create_group_chat, git_target,
    group_or_repo, list_group_chats, read_group_chat, run_shell, search, todo_text, turn_tools,
    update_journey,
};
use super::{
    assistant_value, close_dangling, emit, fail, hold_provider_outage, keep_partial,
    normalize_permission, parse_args, publish, record_round_usage, retryable_model_error,
    round_is_empty, stopped, str_arg, LiveTurn, LocalTurnStart, ProviderHold,
    CONTEXT_LIMIT_MESSAGE, EMPTY_REPLY,
};
use crate::error::{Error, Result};
use crate::state::AppState;

fn turn_catalog(data_dir: &Path, project: &str) -> twanagent_service::capabilities::TurnCatalog {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        eprintln!("mcp catalog was not opened");
        return twanagent_service::capabilities::TurnCatalog::default();
    };
    if let Err(err) = crate::appdb::ensure_imported(&conn) {
        eprintln!("mcp catalog import failed: {err}");
    }
    let servers = crate::appdb::runtime_mcp(&conn, project).unwrap_or_else(|err| {
        eprintln!("mcp catalog was not read: {err}");
        Vec::new()
    });
    let disabled_skills =
        crate::appdb::disabled_skill_names(&conn, project).unwrap_or_else(|err| {
            eprintln!("skill switches were not read: {err}");
            Vec::new()
        });
    let kept_skills = crate::appdb::project_enabled_skills(&conn, project).unwrap_or_else(|err| {
        eprintln!("skill switches were not read: {err}");
        Vec::new()
    });
    twanagent_service::capabilities::TurnCatalog {
        disabled_skills,
        kept_skills,
        servers: servers
            .into_iter()
            .map(|server| twanagent_service::capabilities::CatalogServer {
                name: server.name,
                command: server.command,
                args: server.args,
                env: server.env,
                url: server.url,
                headers: server.headers,
                enabled: server.enabled,
            })
            .collect(),
    }
}

pub(super) fn drive(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    request: &LocalTurnStart,
    live: &Arc<LiveTurn>,
) {
    let id = request.conversation_id.trim();
    let home = crate::dev::paths::home_dir().unwrap_or_default();
    let roots = capability_roots(workspace);
    let catalog = turn_catalog(data_dir, &request.workspace);
    let _capabilities =
        twanagent_service::capabilities::install_catalog(id, &roots, &home, &catalog);
    let model = if request.model.trim().is_empty() {
        "grok-4.6".to_string()
    } else {
        request.model.trim().to_string()
    };
    let provider = crate::model_providers::registry::find(&model);
    let plan = crate::model_providers::registry::plan_mode(provider);
    let permission = normalize_permission(&request.permission);
    let mut transcript = super::prepare_transcript(
        live,
        data_dir,
        &request.workspace,
        id,
        request.messages.clone(),
    );
    let (mut prompt_tokens, mut compaction, saved_window) =
        load_budget(data_dir, &request.workspace, id);
    let window = request
        .context_window
        .filter(|value| *value > 0)
        .unwrap_or(saved_window);
    let mut overflow_retries = 0u8;
    let mut model_tries = 0u8;
    let mut outage_tries = 0u32;
    // No tool-round cap. Compaction bounds context, and the user stops a runaway turn.
    loop {
        if stopped(live) {
            emit(app, id, "stopped", None, None, None);
            return;
        }
        close_dangling(&mut transcript);
        match fit_prompt(
            app,
            data_dir,
            workspace,
            &request.workspace,
            id,
            &model,
            &request.effort,
            window,
            &live.cancel,
            live,
            &mut transcript,
            &mut compaction,
            &mut prompt_tokens,
            None,
        ) {
            Fit::Ready => {}
            Fit::Stopped => {
                emit(app, id, "stopped", None, None, None);
                return;
            }
            Fit::TooBig => {
                fail(app, id, &mut transcript, CONTEXT_LIMIT_MESSAGE);
                publish(
                    app,
                    data_dir,
                    &request.workspace,
                    id,
                    live,
                    &transcript,
                    None,
                    compaction.as_ref(),
                );
                return;
            }
        }
        let prompt = build_prompt(
            workspace,
            &transcript,
            compaction.as_ref(),
            &request.system,
            &permission,
            &model,
            plan,
            id,
        );
        let round = match stream_round(
            app,
            id,
            id,
            None,
            &model,
            &request.effort,
            window,
            prompt,
            &live.cancel,
            request.journey_id.clone(),
            false,
            turn_tools(workspace, id),
        )
        .await_round()
        {
            Ok(round) => round,
            Err(err) => {
                let message = err.to_string();
                if recover_overflow(
                    app,
                    data_dir,
                    workspace,
                    &request.workspace,
                    id,
                    &model,
                    &request.effort,
                    window,
                    &live.cancel,
                    live,
                    &mut transcript,
                    &mut compaction,
                    &mut prompt_tokens,
                    &mut overflow_retries,
                    &message,
                    None,
                ) {
                    continue;
                }
                if stopped(live) {
                    publish(
                        app,
                        data_dir,
                        &request.workspace,
                        id,
                        live,
                        &transcript,
                        None,
                        compaction.as_ref(),
                    );
                    emit(app, id, "stopped", None, None, None);
                    return;
                }
                match hold_provider_outage(app, id, &live.cancel, &mut outage_tries, &message) {
                    ProviderHold::Retry => continue,
                    ProviderHold::Stopped => {
                        publish(
                            app,
                            data_dir,
                            &request.workspace,
                            id,
                            live,
                            &transcript,
                            None,
                            compaction.as_ref(),
                        );
                        emit(app, id, "stopped", None, None, None);
                        return;
                    }
                    ProviderHold::Pass => {}
                }
                if model_tries < 1 && retryable_model_error(&message) {
                    model_tries = 1;
                    continue;
                }
                let text = context_failure_text(&message);
                fail(app, id, &mut transcript, text);
                publish(
                    app,
                    data_dir,
                    &request.workspace,
                    id,
                    live,
                    &transcript,
                    None,
                    compaction.as_ref(),
                );
                return;
            }
        };
        record_round_usage(
            data_dir,
            &request.workspace,
            id,
            &model,
            round.usage.as_ref(),
        );
        if stopped(live) || round.error.as_deref() == Some("Stopped.") {
            keep_partial(&mut transcript, &round, &model);
            publish(
                app,
                data_dir,
                &request.workspace,
                id,
                live,
                &transcript,
                round.usage.as_ref(),
                compaction.as_ref(),
            );
            emit(app, id, "stopped", None, None, None);
            return;
        }
        if let Some(error) = round.error.clone() {
            if recover_overflow(
                app,
                data_dir,
                workspace,
                &request.workspace,
                id,
                &model,
                &request.effort,
                window,
                &live.cancel,
                live,
                &mut transcript,
                &mut compaction,
                &mut prompt_tokens,
                &mut overflow_retries,
                &error,
                None,
            ) {
                continue;
            }
            if stopped(live) {
                publish(
                    app,
                    data_dir,
                    &request.workspace,
                    id,
                    live,
                    &transcript,
                    round.usage.as_ref(),
                    compaction.as_ref(),
                );
                emit(app, id, "stopped", None, None, None);
                return;
            }
            match hold_provider_outage(app, id, &live.cancel, &mut outage_tries, &error) {
                ProviderHold::Retry => continue,
                ProviderHold::Stopped => {
                    publish(
                        app,
                        data_dir,
                        &request.workspace,
                        id,
                        live,
                        &transcript,
                        round.usage.as_ref(),
                        compaction.as_ref(),
                    );
                    emit(app, id, "stopped", None, None, None);
                    return;
                }
                ProviderHold::Pass => {}
            }
            if model_tries < 1 && retryable_model_error(&error) {
                model_tries = 1;
                continue;
            }
            let text = context_failure_text(&error);
            fail(app, id, &mut transcript, text);
            publish(
                app,
                data_dir,
                &request.workspace,
                id,
                live,
                &transcript,
                round.usage.as_ref(),
                compaction.as_ref(),
            );
            return;
        }
        if let Some(usage) = round.usage.as_ref() {
            prompt_tokens = usage.prompt_tokens;
        }
        overflow_retries = 0;
        outage_tries = 0;
        // A blank round is usually a dropped final message or a one-off empty completion.
        // Ask once more before ending the turn. The webview loop already did this.
        if round_is_empty(&round) && model_tries < 1 && !stopped(live) {
            model_tries = 1;
            continue;
        }
        model_tries = 0;
        if round.tool_calls.is_empty() {
            if round_is_empty(&round) {
                fail(app, id, &mut transcript, EMPTY_REPLY);
            } else {
                transcript.push(assistant_value(
                    &round.text,
                    &round.reasoning,
                    &[],
                    &round.thinking,
                    &round.reasoning_items,
                    &model,
                ));
                // The full transcript save is large after a tool round. Send the
                // answer by itself first, or the window keeps the tool list and
                // the reply appears only on the next launch.
                if !round.text.trim().is_empty() {
                    emit(app, id, "reply", Some(round.text.clone()), None, None);
                }
            }
            publish(
                app,
                data_dir,
                &request.workspace,
                id,
                live,
                &transcript,
                round.usage.as_ref(),
                compaction.as_ref(),
            );
            emit(app, id, "done", None, None, None);
            return;
        }
        transcript.push(assistant_value(
            &round.text,
            &round.reasoning,
            &round.tool_calls,
            &round.thinking,
            &round.reasoning_items,
            &model,
        ));
        publish(
            app,
            data_dir,
            &request.workspace,
            id,
            live,
            &transcript,
            round.usage.as_ref(),
            compaction.as_ref(),
        );
        let mut contents = Vec::with_capacity(round.tool_calls.len());
        let mut spawn_waits: Vec<(usize, std::thread::JoinHandle<String>)> = Vec::new();
        for call in &round.tool_calls {
            if stopped(live) {
                contents.push("Skipped: stopped.".to_string());
                continue;
            }
            emit(
                app,
                id,
                "tool",
                Some(call.name.clone()),
                Some(call.clone()),
                None,
            );
            if call.name == "spawn_subagent" && request.allow_spawn {
                let app_child = app.clone();
                let conversation_id = id.to_string();
                let workspace_child = workspace.to_path_buf();
                let data_child = data_dir.to_path_buf();
                let workspace_key = request.workspace.clone();
                let arguments = call.arguments.clone();
                let call_id = call.id.clone();
                let permission_child = permission.clone();
                let journey_child = request.journey_id.clone();
                let model_child = model.clone();
                let effort_child = request.effort.clone();
                let window_child = request.context_window;
                let live_child = live.clone();
                let plan_child = plan;
                let index = contents.len();
                spawn_waits.push((
                    index,
                    std::thread::spawn(move || {
                        spawn_subagent(
                            &app_child,
                            &conversation_id,
                            &workspace_child,
                            &data_child,
                            &workspace_key,
                            &arguments,
                            &call_id,
                            &permission_child,
                            journey_child.as_deref(),
                            plan_child,
                            true,
                            &model_child,
                            &effort_child,
                            window_child,
                            &live_child,
                        )
                    }),
                ));
                contents.push(String::new());
                continue;
            }
            contents.push(run_tool(
                app,
                id,
                id,
                workspace,
                data_dir,
                &request.workspace,
                call,
                &permission,
                request.journey_id.as_deref(),
                plan,
                request.allow_spawn,
                &model,
                &request.effort,
                request.context_window,
                live,
            ));
        }
        for (index, wait) in spawn_waits {
            let summary = wait
                .join()
                .unwrap_or_else(|_| "Error: the subagent stopped unexpectedly".into());
            if let Some(slot) = contents.get_mut(index) {
                *slot = summary;
            }
        }
        for (call, content) in round.tool_calls.iter().zip(contents.iter()) {
            if content.starts_with("Wrote ")
                || content.starts_with("Edited ")
                || content.starts_with("Committed ")
                || call.name == "run_command"
            {
                emit(app, id, "refresh", None, None, None);
            }
            let stored = if content.is_empty() {
                "Error: the command did not finish.".to_string()
            } else {
                cap_tool_text(&content)
            };
            transcript.push(json!({
                "role": "tool",
                "tool_call_id": call.id,
                "content": stored,
            }));
            publish(
                app,
                data_dir,
                &request.workspace,
                id,
                live,
                &transcript,
                None,
                compaction.as_ref(),
            );
        }
    }
}

pub(super) struct Round {
    pub(super) text: String,
    pub(super) reasoning: String,
    pub(super) tool_calls: Vec<DevToolCall>,
    pub(super) thinking: Vec<crate::model_providers::ThinkingBlock>,
    pub(super) reasoning_items: Vec<serde_json::Value>,
    pub(super) usage: Option<super::super::types::DevChatUsage>,
    pub(super) error: Option<String>,
    /// True when the live stream already painted this text, so the dock must not append it again.
    pub(super) streamed_text: bool,
    pub(super) streamed_reasoning: bool,
}

pub(super) struct RoundWait {
    app: AppHandle,
    /// Where parent chat events go. A subagent still reports usage against this id.
    conversation_id: String,
    /// Model stream id. A child uses its own so Stop does not cancel the parent round.
    stream_id: String,
    /// When set, deltas and reasoning paint the subagent dock instead of the parent chat.
    subagent_id: Option<String>,
    model: String,
    effort: String,
    context_window: u64,
    messages: Vec<Value>,
    cancel: Arc<AtomicBool>,
    journey_id: Option<String>,
    /// A compaction summary must not paint the chat as if the model were answering.
    quiet: bool,
    extra_tools: Vec<Value>,
}

impl RoundWait {
    pub(super) fn await_round(self) -> Result<Round> {
        let RoundWait {
            app,
            conversation_id,
            stream_id,
            subagent_id,
            model,
            effort,
            context_window,
            messages,
            cancel,
            journey_id,
            quiet,
            extra_tools,
        } = self;
        let state = app.state::<AppState>();
        let progress_app = app.clone();
        let progress_id = conversation_id.clone();
        let progress_child = subagent_id.clone();
        // Register before the request starts. Stop during the handshake has to find this flag,
        // not a map that is still empty until the HTTP call returns.
        let cancel = if let Ok(mut map) = super::super::chat::streams().lock() {
            let flag = map
                .get(&stream_id)
                .cloned()
                .unwrap_or_else(|| cancel.clone());
            map.insert(stream_id.clone(), flag.clone());
            flag
        } else {
            cancel
        };
        let streamed_text_flag = Arc::new(AtomicBool::new(false));
        let streamed_reasoning_flag = Arc::new(AtomicBool::new(false));
        let streamed_text_progress = streamed_text_flag.clone();
        let streamed_reasoning_progress = streamed_reasoning_flag.clone();
        let collected = tauri::async_runtime::block_on(super::super::chat::collect_chat_round(
            app.clone(),
            state,
            stream_id.clone(),
            Value::Array(messages),
            Some(model),
            Some(effort).filter(|value| !value.trim().is_empty()),
            (context_window > 0).then_some(context_window),
            // A child can read the knowledge in its prompt, but must not rewrite it.
            if subagent_id.is_some() {
                None
            } else {
                journey_id.filter(|value| !value.trim().is_empty())
            },
            cancel.clone(),
            extra_tools,
            super::live(&conversation_id).and_then(|turn| {
                let tier = turn.service_tier.trim();
                if tier.is_empty() {
                    None
                } else {
                    Some(tier.to_string())
                }
            }),
            move |progress| {
                if quiet || progress.text.is_empty() {
                    return;
                }
                if let Some(child_id) = progress_child.as_deref() {
                    if progress.kind == "delta" {
                        streamed_text_progress.store(true, Ordering::Relaxed);
                    }
                    if progress.kind == "reasoning" {
                        streamed_reasoning_progress.store(true, Ordering::Relaxed);
                    }
                    emit_subagent(
                        &progress_app,
                        &progress_id,
                        progress.kind,
                        child_id,
                        json!({ "text": progress.text, "append": true }),
                    );
                    return;
                }
                emit(
                    &progress_app,
                    &progress_id,
                    progress.kind,
                    Some(progress.text),
                    None,
                    None,
                );
            },
        ))?;
        let error = if cancel.load(Ordering::Relaxed) {
            Some("Stopped.".into())
        } else {
            collected.error
        };
        Ok(Round {
            text: collected.text,
            reasoning: collected.reasoning,
            tool_calls: collected.tool_calls,
            thinking: collected.thinking,
            reasoning_items: collected.reasoning_items,
            usage: collected.usage,
            error,
            streamed_text: streamed_text_flag.load(Ordering::Relaxed),
            streamed_reasoning: streamed_reasoning_flag.load(Ordering::Relaxed),
        })
    }
}

pub(super) fn stream_round(
    app: &AppHandle,
    conversation_id: &str,
    stream_id: &str,
    subagent_id: Option<&str>,
    model: &str,
    effort: &str,
    context_window: u64,
    messages: Vec<Value>,
    cancel: &Arc<AtomicBool>,
    journey_id: Option<String>,
    quiet: bool,
    extra_tools: Vec<Value>,
) -> RoundWait {
    RoundWait {
        app: app.clone(),
        conversation_id: conversation_id.to_string(),
        stream_id: {
            let id = stream_id.trim();
            if id.is_empty() {
                conversation_id.to_string()
            } else {
                id.to_string()
            }
        },
        subagent_id: subagent_id.map(str::to_string).filter(|id| !id.is_empty()),
        model: model.to_string(),
        effort: effort.to_string(),
        context_window,
        messages,
        cancel: cancel.clone(),
        journey_id,
        quiet,
        extra_tools,
    }
}

fn dispatch_file(workspace: &Path, permission: &str, name: &str, arguments: &str) -> String {
    let args = parse_args(arguments);
    let rel = str_arg(&args, "path");
    // The chat already shows this shape. A missing folder is an empty list.
    // Group roots are member aliases, not the symlinks in the group folder.
    if name == "list_dir" {
        return match super::super::files::list_dir(workspace, rel) {
            Ok(rows) => {
                serde_json::to_string_pretty(&rows).unwrap_or_else(|err| format!("Error: {err}"))
            }
            Err(err) => format!("Error: {err}"),
        };
    }
    match super::super::group::hit(workspace, rel) {
        Err(err) => format!("Error: {err}"),
        Ok(None) => dispatch_at(workspace, permission, name, arguments),
        Ok(Some(super::super::group::GroupHit::Root(layout))) => {
            dispatch_group_root(permission, name, arguments, &layout)
        }
        Ok(Some(super::super::group::GroupHit::Member {
            root,
            rel: member_rel,
            alias,
        })) => {
            if member_rel.is_empty() && matches!(name, "read_file" | "write_file" | "edit_file") {
                return "Error: not a file".into();
            }
            let text = dispatch_at(&root, permission, name, &with_path(arguments, &member_rel));
            prefix_member_text(&text, name, &alias, rel)
        }
    }
}

fn dispatch_at(root: &Path, permission: &str, name: &str, arguments: &str) -> String {
    let files = twanagent_service::tools::LocalWorkspace {
        root: root.to_path_buf(),
    };
    struct Allow;
    impl twanagent_service::tools::ToolHost for Allow {
        fn allow_shell(&self, _command: &str) -> bool {
            true
        }
    }
    match twanagent_service::tools::dispatch(&files, &Allow, permission, name, arguments) {
        Ok(text) => text,
        Err(err) => format!("Error: {err}"),
    }
}

fn with_path(arguments: &str, path: &str) -> String {
    let mut args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
    if let Some(obj) = args.as_object_mut() {
        obj.insert("path".to_string(), Value::String(path.to_string()));
        if let Ok(text) = serde_json::to_string(&args) {
            return text;
        }
    }
    arguments.to_string()
}

fn prefix_member_text(text: &str, name: &str, alias: &str, original: &str) -> String {
    if text.starts_with("Error:") {
        return text.to_string();
    }
    match name {
        "write_file" => format!("Wrote {original}"),
        "edit_file" => format!("Edited {original}"),
        "grep" | "glob" => prefix_search_lines(text, &format!("{alias}/")),
        _ => text.to_string(),
    }
}

fn prefix_search_lines(text: &str, prefix: &str) -> String {
    if text.starts_with("No ") {
        return text.to_string();
    }
    text.lines()
        .map(|line| {
            if line.starts_with('…') || line.starts_with("No ") {
                line.to_string()
            } else {
                format!("{prefix}{line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn dispatch_group_root(
    permission: &str,
    name: &str,
    arguments: &str,
    layout: &super::super::group::GroupLayout,
) -> String {
    if matches!(name, "read_file" | "write_file" | "edit_file") {
        return "Error: not a file".into();
    }
    if !matches!(name, "grep" | "glob") {
        return format!("Error: {name} is not available on a group");
    }
    let mut hits = Vec::new();
    let mut truncated = false;
    let mut empty = String::new();
    for member in &layout.members {
        if hits.len() >= 100 {
            truncated = true;
            break;
        }
        let text = dispatch_at(&member.path, permission, name, &with_path(arguments, ""));
        if text.starts_with("Error:") {
            return text;
        }
        if text.starts_with("No ") {
            if empty.is_empty() {
                empty = text;
            }
            continue;
        }
        for line in text.lines() {
            if line.starts_with('…') {
                truncated = true;
                continue;
            }
            if line.starts_with("No ") {
                continue;
            }
            if hits.len() >= 100 {
                truncated = true;
                break;
            }
            hits.push(format!("{}/{}", member.alias, line));
        }
    }
    if hits.is_empty() {
        return if empty.is_empty() {
            "No files.".into()
        } else {
            empty
        };
    }
    if name == "glob" {
        hits.sort();
    }
    let mut text = hits.join("\n");
    if truncated {
        text.push_str("\n…results truncated");
    }
    text
}

pub(super) fn run_tool(
    app: &AppHandle,
    conversation_id: &str,
    capability_id: &str,
    workspace: &Path,
    data_dir: &Path,
    workspace_key: &str,
    call: &DevToolCall,
    permission: &str,
    journey_id: Option<&str>,
    plan: bool,
    allow_spawn: bool,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    live: &Arc<LiveTurn>,
) -> String {
    if let Some(text) =
        twanagent_service::capabilities::call(capability_id, &call.name, &call.arguments)
    {
        return text;
    }
    if permission == "read-only"
        && matches!(
            call.name.as_str(),
            "write_file" | "edit_file" | "run_command" | "git_commit" | "create_chat"
        )
    {
        return format!("Error: {} is blocked in read-only mode.", call.name);
    }
    let args = parse_args(&call.arguments);
    let result = match call.name.as_str() {
        "list_dir" | "grep" | "glob" | "read_file" | "write_file" | "edit_file" => {
            return dispatch_file(workspace, permission, &call.name, &call.arguments);
        }
        "git_status" => group_or_repo(
            workspace,
            |layout| {
                // Names only. Numstat is for the git pane, not the model.
                super::super::group_git::status(layout, false)
                    .and_then(|rows| serde_json::to_string_pretty(&rows).map_err(Error::from))
            },
            || {
                git_target(workspace, data_dir).and_then(|target| {
                    super::super::git::git_status_with(&target, false)
                        .and_then(|rows| serde_json::to_string_pretty(&rows).map_err(Error::from))
                })
            },
        ),
        "git_diff" => group_or_repo(
            workspace,
            |layout| {
                let commit = str_arg(&args, "commit");
                if commit.is_empty() {
                    super::super::group_git::diff(layout, str_arg(&args, "path"))
                } else {
                    Err(Error::Other(super::super::group_git::OPEN_REPO.into()))
                }
            },
            || {
                git_target(workspace, data_dir).and_then(|target| {
                    let commit = str_arg(&args, "commit");
                    if commit.is_empty() {
                        super::super::git::git_diff(&target, str_arg(&args, "path"))
                    } else {
                        super::super::git::git_show(&target, commit)
                    }
                })
            },
        ),
        "git_log" => group_or_repo(
            workspace,
            |_| Err(Error::Other(super::super::group_git::OPEN_REPO.into())),
            || {
                git_target(workspace, data_dir).and_then(|target| {
                    let limit = args
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(20)
                        .clamp(1, 80) as u32;
                    super::super::git::git_log(&target, limit)
                        .and_then(|rows| serde_json::to_string_pretty(&rows).map_err(Error::from))
                })
            },
        ),
        "git_commit" => commit_files(workspace, data_dir, &args),
        "run_command" => run_shell(
            app,
            conversation_id,
            workspace,
            str_arg(&args, "command"),
            str_arg(&args, "description"),
            permission,
            live,
        ),
        "web_search" => search(app, data_dir, &call.arguments, &live.cancel),
        "list_chats" => {
            list_group_chats(data_dir, workspace, workspace_key, &args, conversation_id)
        }
        "read_chat" => read_group_chat(data_dir, workspace, workspace_key, &args),
        "create_chat" => create_group_chat(
            app,
            data_dir,
            workspace,
            workspace_key,
            &args,
            model,
            effort,
            context_window,
            permission,
            &live.service_tier,
        ),
        "todo_write" => Ok(todo_text(&call.arguments)),
        "update_journey_knowledge" => update_journey(data_dir, workspace_key, journey_id, &args),
        "enter_plan_mode" | "exit_plan_mode" => {
            if !plan {
                return format!("Error: {} is only available in a Grok chat.", call.name);
            }
            return ask_plan(app, conversation_id, &call.name, live);
        }
        "spawn_subagent" => {
            return spawn_subagent(
                app,
                conversation_id,
                workspace,
                data_dir,
                workspace_key,
                &call.arguments,
                &call.id,
                permission,
                journey_id,
                plan,
                allow_spawn,
                model,
                effort,
                context_window,
                live,
            );
        }
        other => return format!("Unknown tool: {other}"),
    };
    match result {
        Ok(text) => text,
        Err(err) => format!("Error: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::dispatch_file;

    #[test]
    fn list_dir_keeps_the_json_shape_and_an_empty_missing_folder() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "x").unwrap();
        let listed = dispatch_file(dir.path(), "ask", "list_dir", r#"{"path":""}"#);
        assert!(listed.contains("\"name\": \"a.txt\""), "{listed}");
        assert!(listed.contains("\"kind\": \"file\""), "{listed}");
        assert!(listed.contains("\"path\":"), "{listed}");
        assert!(!listed.contains("file\t"), "{listed}");
        let missing = dispatch_file(dir.path(), "ask", "list_dir", r#"{"path":"gone"}"#);
        assert_eq!(missing, "[]");
    }

    #[test]
    fn a_group_member_file_is_read_and_edited_outside_the_group_root() {
        let projects = tempfile::tempdir().unwrap();
        let api = projects.path().join("api");
        let web = projects.path().join("web");
        fs::create_dir_all(&api).unwrap();
        fs::create_dir_all(&web).unwrap();
        fs::write(api.join("hello.txt"), "hello from api\n").unwrap();
        let data = tempfile::tempdir().unwrap();
        let groups = tempfile::tempdir().unwrap();
        let row = crate::dev::group::create_group(
            data.path(),
            groups.path(),
            "apps",
            &[api.clone(), web.clone()],
        )
        .unwrap();
        let root = PathBuf::from(row.path);
        let listed = dispatch_file(&root, "ask", "list_dir", r#"{"path":""}"#);
        assert!(listed.contains("\"name\": \"api\""), "{listed}");
        assert!(listed.contains("\"kind\": \"dir\""), "{listed}");
        assert!(!listed.contains("file\tapi"), "{listed}");
        let read = dispatch_file(&root, "ask", "read_file", r#"{"path":"api/hello.txt"}"#);
        assert_eq!(read, "hello from api\n");
        let found = dispatch_file(&root, "ask", "grep", r#"{"pattern":"hello","path":"api"}"#);
        assert!(found.contains("api/hello.txt"), "{found}");
        let edited = dispatch_file(
            &root,
            "ask",
            "edit_file",
            r#"{"path":"api/hello.txt","old_string":"hello","new_string":"hi"}"#,
        );
        assert_eq!(edited, "Edited api/hello.txt");
        assert_eq!(
            fs::read_to_string(api.join("hello.txt")).unwrap(),
            "hi from api\n"
        );
        let wrote = dispatch_file(
            &root,
            "ask",
            "write_file",
            r#"{"path":"api/new.txt","contents":"n"}"#,
        );
        assert_eq!(wrote, "Wrote api/new.txt");
        assert_eq!(fs::read_to_string(api.join("new.txt")).unwrap(), "n");
    }
}
