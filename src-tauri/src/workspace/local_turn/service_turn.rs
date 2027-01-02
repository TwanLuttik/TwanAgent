//! The local chat door. The service owns the turn. This module calls the model,
//! runs the desktop-only tools, and paints service frames on `dev-local-turn`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;
use twanagent_service::captain_runtime as runtime;

use super::context::agent_instructions;
use super::credentials;
use super::drive::{self, await_round_reporting, stream_round};
use super::tools::{capability_roots, turn_tools};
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
    let owner = twanagent_service::captain_db::get(data_dir, id)
        .ok()
        .flatten()
        .filter(|_| super::conversation_kind(data_dir, &request.workspace, id) == "captain");
    let choice = owner
        .as_ref()
        .map(|_| runtime::scope_for(data_dir, id))
        .unwrap_or_default();
    // MCP connect is the slow part. Save the transcript while those servers answer.
    let cap_id = id.to_string();
    let (cap_tx, cap_rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let guard = twanagent_service::capabilities::install_scoped(
            &cap_id,
            &roots,
            &home,
            Some(&catalog),
            &choice,
        );
        let _ = cap_tx.send(guard);
    });
    let mut model = if request.model.trim().is_empty() {
        twanagent_service::xai::DEFAULT_MODEL.to_string()
    } else {
        request.model.trim().to_string()
    };
    if let Some(owner) = &owner {
        model = runtime::model_for(owner, &model);
    }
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
    let mut turn = twanagent_service::TurnRequest {
        conversation_id: id.to_string(),
        prompt,
        model: model.clone(),
        effort: request.effort.clone(),
        permission: permission.clone(),
        project: request.workspace.clone(),
        context_window: request.context_window.filter(|value| *value > 0),
        service_tier: request.service_tier.clone(),
        models_used: Vec::new(),
        already_prompted,
    };
    // Captain data lives in the app database, not beside this project's store.
    let captain_service = twanagent_service::ProjectService {
        data_dir: data_dir.to_path_buf(),
        ..service.clone()
    };
    let captain_turn = match service.get_conversation(id) {
        Ok(row) if row.kind == "captain" => {
            match runtime::begin(&captain_service, &row, &request.workspace, &mut turn, true, live.cancel.clone()) {
                Ok(begun) => Some(begun),
                Err(err) => {
                    emit(app, id, "error", Some(err.to_string()), None, None);
                    return;
                }
            }
        }
        _ => None,
    };
    let own_model = runtime::ModelChoice { model: model.clone(), effort: request.effort.clone(), context_window: request.context_window.filter(|value| *value > 0) };
    let route = match &captain_turn {
        Some(lead) => lead.route(&turn, own_model.clone(), |_| true),
        None => runtime::Fallback::new(own_model.clone(), None),
    };
    let permission = turn.permission.clone();
    let brief = captain_turn.as_ref().map(|turn| turn.brief().to_string());
    let asker = credentials::Asker {
        app: app.clone(),
        data_dir: data_dir.to_path_buf(),
        root: workspace.to_path_buf(),
        chat: id.to_string(),
        home: id.to_string(),
        captain: captain_turn.is_some(),
        who: String::new(),
        permission: permission.clone(),
        live: live.clone(),
    };
    let files = DesktopWorkspace { root: workspace.to_path_buf(), asker: asker.clone() };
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
            if credentials::handles(name) {
                return Some(twanagent_service::ExtraOutput { text: credentials::call(&asker, name, arguments), images: Vec::new() });
            }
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
    // Only shapes the prompt and tool list. Calls are still checked against `permission`.
    let permission_model = captain_turn.as_ref().map_or(permission.clone(), |turn| turn.standing_permission().to_string());
    let journey_model = request.journey_id.clone();
    let live_model = live.clone();
    let mut complete = move |messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
        let choice = route.now();
        let (model_call, effort_model, window_model) = (choice.model, choice.effort, choice.context_window.unwrap_or(0));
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
                brief.as_deref(),
            );
            add_instructions(&mut prompt_messages, &credentials::prompt_block(&data_model, &workspace_model, &id_model, &permission_model));
        }
        let tools = if summary {
            Vec::new()
        } else if brief.is_some() {
            let mut tools = turn_tools(&workspace_model, &id_model);
            tools.extend(runtime::tool_defs());
            tools.extend(credentials::tool_defs(&permission_model));
            tools.push(super::super::tool_schema::captain_scope_marker(&id_model));
            tools
        } else {
            let mut tools = turn_tools(&workspace_model, &id_model);
            tools.extend(credentials::tool_defs(&permission_model));
            tools
        };
        // xAI keys its prompt cache on this id, so it has to stay the conversation's.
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
        if summary {
            emit(&app_model, &id_model, "status", Some(COMPACTING_STATUS.into()), None, None);
        }
        let mut phase = String::new();
        let round = await_round_reporting(wait, |kind, text| {
            if text.is_empty() {
                return;
            }
            // The service loop paints deltas at once, so this status stays in order.
            if let Some(label) = next_phase(&mut phase, kind, text) {
                emit(&app_model, &id_model, "status", Some(label), None, None);
            }
            if kind == "reasoning" {
                on_delta(&format!("{}{text}", twanagent_service::REASONING_MARK));
            } else if kind == "delta" {
                on_delta(text);
            }
        })
        .inspect(|_| {
            if summary {
                emit(
                    &app_model,
                    &id_model,
                    "status",
                    Some(super::super::chat::WAITING_STATUS.into()),
                    None,
                    None,
                );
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
                round.duration_ms,
                round.cache_known,
            );
        }
        Ok(service_round(round))
    };
    let app_paint = app.clone();
    let id_paint = id.to_string();
    let data_paint = data_dir.to_path_buf();
    let workspace_paint = request.workspace.clone();
    let live_paint = live.clone();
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
    let outcome = if let Some(lead) = captain_turn {
        let mut drive_member = |child_id: &str| {
            let (child, cancel) = lead.reserve(child_id)?;
            let started = lead.started_text(&child);
            let member = Member {
                app: app.clone(),
                service: captain_service.clone(),
                workspace_key: request.workspace.clone(),
                parent_id: id.to_string(),
                model: model.clone(),
                effort: request.effort.clone(),
                context_window: own_model.context_window.unwrap_or(0),
                live: super::new_live(workspace, cancel.clone(), &live.service_tier, &live.provider_account),
                caps: twanagent_service::capabilities::share(id, child_id),
            };
            std::thread::spawn(move || run_member(member, child, cancel));
            Ok(started)
        };
        let outcome = twanagent_service::run_live_turn_driven(
            &service,
            &turn,
            &files,
            &mut complete,
            lead.ask(),
            Some(extra),
            Some(live.cancel.clone()),
            paint_event,
            None,
            Some(&mut drive_member),
        );
        lead.finish(
            live.cancel.load(Ordering::Relaxed),
            outcome.as_ref().err().map(ToString::to_string),
        );
        outcome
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

struct Member {
    app: AppHandle,
    service: twanagent_service::ProjectService,
    workspace_key: String,
    parent_id: String,
    model: String,
    effort: String,
    context_window: u64,
    live: Arc<LiveTurn>,
    caps: Option<twanagent_service::capabilities::Guard>,
}

/// Continue a member the user wrote to, without a captain turn.
pub(super) fn resume_member(
    app: &AppHandle,
    captain: &twanagent_service::captain_db::Captain,
    parent: &twanagent_service::Conversation,
    service: twanagent_service::ProjectService,
    child: twanagent_service::Conversation,
    cancel: Arc<AtomicBool>,
) {
    let mut model = runtime::model_for(captain, parent.model.as_deref().unwrap_or(""));
    if model.is_empty() {
        model = twanagent_service::xai::DEFAULT_MODEL.to_string();
    }
    let mut member = Member {
        app: app.clone(),
        live: super::new_live(&service.project, cancel.clone(), "", parent.provider_account.as_deref().unwrap_or("")),
        service,
        workspace_key: captain.home.clone(),
        parent_id: captain.id.clone(),
        model,
        effort: runtime::effort_for(captain, parent),
        context_window: parent.context_window.unwrap_or(0),
        caps: None,
    };
    std::thread::spawn(move || {
        let data_dir = member.service.data_dir.clone();
        let home = crate::workspace::paths::home_dir().unwrap_or_default();
        let catalog = drive::turn_catalog(&data_dir, &member.workspace_key);
        member.caps = Some(twanagent_service::capabilities::install_scoped(
            &child.id,
            &capability_roots(&member.service.project),
            &home,
            Some(&catalog),
            &runtime::scope_for(&data_dir, &member.parent_id),
        ));
        run_member(member, child, cancel);
    });
}

/// The member runs after the lead's turn has already moved on.
fn run_member(member: Member, mut child: twanagent_service::Conversation, cancel: Arc<AtomicBool>) {
    let Member { app, service, workspace_key, parent_id, model, effort, context_window, mut live, caps } = member;
    let base = runtime::ModelChoice { model, effort, context_window: (context_window > 0).then_some(context_window) };
    let route = runtime::member_route(&service, &mut child, base.clone(), |_| true);
    if route.now().model != base.model && !live.service_tier.is_empty() {
        live = super::new_live(&service.project, cancel.clone(), "", &live.provider_account);
    }
    let route_extra = route.clone();
    let data_dir = service.data_dir.clone();
    let workspace = service.project.clone();
    let permission = child.permission.clone().unwrap_or_default();
    if let Ok(mut map) = super::member_turns().lock() {
        map.insert(child.id.clone(), live.clone());
    }
    let asker = credentials::Asker {
        app: app.clone(),
        data_dir: data_dir.clone(),
        root: workspace.clone(),
        chat: child.id.clone(),
        home: parent_id.clone(),
        captain: true,
        who: child.title.clone(),
        permission: permission.clone(),
        live: live.clone(),
    };
    let files = DesktopWorkspace { root: workspace.clone(), asker: asker.clone() };
    let shells = twanagent_service::captain::runs_shell(&twanagent_service::captain::teammate_role(&child));
    let home_round = parent_id.clone();
    let (app_extra, data_extra, workspace_extra, key_extra) = (app.clone(), data_dir.clone(), workspace.clone(), workspace_key.clone());
    let (id_extra, parent_extra, permission_extra) = (child.id.clone(), parent_id.clone(), permission.clone());
    let extra = Arc::new(move |call_id: &str, name: &str, arguments: &str| {
        if credentials::handles(name) {
            return Some(twanagent_service::ExtraOutput { text: credentials::call(&asker, name, arguments), images: Vec::new() });
        }
        if !desktop_tool(name) {
            return None;
        }
        let call = crate::workspace::types::DevToolCall {
            id: call_id.to_string(),
            name: name.to_string(),
            arguments: arguments.to_string(),
        };
        // Chat tools list from the captain's point of view. Images belong to the member.
        let owner = if name == "browser_screenshot" { &id_extra } else { &parent_extra };
        let now = route_extra.now();
        let ran = drive::run_tool(
            &app_extra,
            owner,
            &id_extra,
            &workspace_extra,
            &data_extra,
            &key_extra,
            &call,
            &permission_extra,
            None,
            false,
            false,
            &now.model,
            &now.effort,
            now.context_window,
            &live,
        );
        Some(twanagent_service::ExtraOutput { text: ran.text, images: ran.images })
    });
    // stop_member only sets the flag. Carry that to the stream and any running command.
    let done = Arc::new(AtomicBool::new(false));
    let (watch_done, watch_stop, watch_id) = (done.clone(), cancel.clone(), child.id.clone());
    std::thread::spawn(move || {
        while !watch_done.load(Ordering::Relaxed) {
            if watch_stop.load(Ordering::Relaxed) {
                super::cancel_turn(watch_id);
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    });
    let app_hook = app.clone();
    let data_hook = data_dir.clone();
    let workspace_hook = workspace.clone();
    let key_hook = workspace_key.clone();
    let parent_hook = parent_id.clone();
    let round_cancel = cancel.clone();
    let ended = cancel.clone();
    let round_child = child.id.clone();
    let route_round = route.clone();
    let complete = move |brief: &str, messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
        let choice = route_round.now();
        let (model, effort, context_window) = (choice.model, choice.effort, choice.context_window.unwrap_or(0));
        let summary = summary_request(messages);
        let mut prompt_messages = messages.to_vec();
        let mut tools = Vec::new();
        if !summary {
            install_instructions(&mut prompt_messages, &workspace, "", &permission, &model, false, &round_child, Some(brief));
            tools = turn_tools(&workspace, &round_child);
            tools.extend(runtime::member_tool_defs());
            if shells {
                add_instructions(&mut prompt_messages, &credentials::prompt_block(&data_dir, &workspace, &home_round, &permission));
                tools.extend(credentials::tool_defs(&permission));
            }
            tools.push(super::super::tool_schema::captain_scope_marker(&round_child));
        }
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
            summary,
            tools,
        );
        let round = await_round_reporting(wait, |kind, text| {
            if !text.is_empty() && kind == "delta" {
                on_delta(text);
            }
        })
        .map_err(|err| twanagent_service::Error::Other(err.to_string()))?;
        if round.error.is_none() {
            record_round_usage(&data_dir, &workspace_key, &round_child, &model, round.usage.as_ref(), round.duration_ms, round.cache_known);
        }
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
            runtime::run_member(&service, &files, &child, cancel, Some(extra), |member, run| {
                member.follow(&route);
                let _ = run(&mut |messages, on_delta| complete(member.brief(), messages, on_delta));
            });
            Ok(String::new())
        },
    );
    done.store(true, Ordering::Relaxed);
    crate::anthropic::code::end_turn(&ended);
    drop(caps);
    if let Ok(mut map) = super::member_turns().lock() {
        map.remove(&child.id);
    }
}

/// One quiet model call without tools for a macro step.
pub(super) fn macro_round(
    app: &AppHandle,
    data_dir: &Path,
    root: &Path,
    account: &str,
    call: twanagent_service::captain_macros::ModelCall,
) -> twanagent_service::Result<twanagent_service::captain_macros::ModelReply> {
    let model = if call.model.trim().is_empty() { twanagent_service::xai::DEFAULT_MODEL } else { call.model.trim() };
    let stream = format!("macro:{}", call.run_id);
    let live = super::new_live(root, call.cancel.clone(), "", account);
    if let Ok(mut map) = super::member_turns().lock() {
        map.insert(stream.clone(), live);
    }
    let wait = stream_round(app, &stream, &stream, None, model, &call.effort, 0, call.messages, &call.cancel, None, true, vec![super::super::chat::no_tools_marker()]);
    let round = await_round_reporting(wait, |_, _| {});
    crate::anthropic::code::end_turn(&call.cancel);
    if let Ok(mut map) = super::member_turns().lock() {
        map.remove(&stream);
    }
    let round = round.map_err(|err| twanagent_service::Error::Other(err.to_string()))?;
    if let Some(error) = round.error {
        return Err(twanagent_service::Error::Other(error));
    }
    let owner = if call.captain_id.is_empty() { stream.as_str() } else { call.captain_id.as_str() };
    record_round_usage(data_dir, &call.project, owner, model, round.usage.as_ref(), round.duration_ms, round.cache_known);
    let tokens = round.usage.as_ref().map_or(0, |u| u.prompt_tokens + u.completion_tokens);
    Ok(twanagent_service::captain_macros::ModelReply { text: round.text, tokens })
}

/// Skills and MCP servers a captain in this project may choose from.
pub(super) fn available(data_dir: &Path, workspace: &Path, key: &str) -> (Vec<String>, Vec<String>) {
    let home = crate::workspace::paths::home_dir().unwrap_or_default();
    let catalog = drive::turn_catalog(data_dir, key);
    twanagent_service::capabilities::available(&capability_roots(workspace), &home, Some(&catalog))
}

struct DesktopWorkspace {
    root: PathBuf,
    asker: credentials::Asker,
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
    fn edit_many(&self, path: &str, edits: &[twanagent_service::FileEdit]) -> twanagent_service::Result<usize> {
        local_files(&self.root).edit_many(path, edits)
    }
    fn root(&self) -> Option<&Path> {
        Some(&self.root)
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
    fn redact(&self, text: String) -> String {
        crate::credentials::redact_seen(text)
    }
    fn run(&self, command: &str) -> twanagent_service::Result<String> {
        self.run_described(command, "")
    }
    fn run_described(&self, command: &str, description: &str) -> twanagent_service::Result<String> {
        self.run_call(command, description, &Value::Null)
    }
    fn run_call(&self, command: &str, description: &str, args: &Value) -> twanagent_service::Result<String> {
        // Approval already happened. Running here keeps the command card and Stop.
        credentials::run(&self.asker, command, description, args)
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

const COMPACTING_STATUS: &str = "Compacting the conversation";

/// The status to paint when a round moves to another phase.
fn next_phase(phase: &mut String, kind: &str, text: &str) -> Option<String> {
    let label = match kind {
        "status" => text,
        _ => drive::round_phase_label(kind)?,
    };
    if phase == label {
        return None;
    }
    // Reasoning that trails a reply or a tool call does not start a new phase.
    if kind == "reasoning" && matches!(phase.as_str(), "Writing a reply" | "Preparing a tool call") {
        return None;
    }
    *phase = label.to_string();
    Some(label.to_string())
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

fn install_instructions(
    messages: &mut Vec<Value>,
    workspace: &Path,
    system: &str,
    permission: &str,
    model: &str,
    plan: bool,
    conversation_id: &str,
    brief: Option<&str>,
) {
    let block = twanagent_service::capabilities::prompt_block(conversation_id);
    let instructions = if let Some(brief) = brief {
        let with_block = if block.is_empty() {
            brief.to_string()
        } else {
            format!("{brief}\n\n{block}")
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

fn add_instructions(messages: &mut [Value], text: &str) {
    if text.is_empty() {
        return;
    }
    if let Some(first) = messages.first_mut().filter(|m| m["role"] == "system") {
        let now = first["content"].as_str().unwrap_or("");
        first["content"] = Value::String(format!("{now}\n\n{text}"));
    }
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

/// A server turn's event in the shape a local turn paints, so both look alike.
pub(super) fn remote_frame(id: &str, phase: &mut String, event: twanagent_service::TurnEvent) -> Value {
    use twanagent_service::TurnEvent;
    let lead = match &event {
        TurnEvent::Delta(text) => next_phase(phase, "delta", text),
        TurnEvent::Reasoning(text) => next_phase(phase, "reasoning", text),
        TurnEvent::Status(text) => {
            *phase = text.clone();
            None
        }
        _ => None,
    };
    let painted = painted(id, event);
    json!({
        "kind": painted.kind,
        "text": painted.text,
        "tool": painted.tool,
        "saved": painted.saved,
        "phase": lead,
    })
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
    fn each_round_phase_is_painted_once() {
        let mut phase = String::new();
        let mut next = |kind: &str, text: &str| next_phase(&mut phase, kind, text);
        let queued = super::super::super::chat::QUEUED_STATUS;
        assert_eq!(next("status", queued).as_deref(), Some(queued));
        assert_eq!(
            next("status", "Waiting for the model").as_deref(),
            Some("Waiting for the model")
        );
        assert_eq!(next("reasoning", "hm").as_deref(), Some("Thinking"));
        assert_eq!(next("reasoning", "more"), None);
        assert_eq!(next("delta", "Hi").as_deref(), Some("Writing a reply"));
        assert_eq!(next("delta", " there"), None);
        assert_eq!(next("reasoning", "late"), None);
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
