use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::super::types::DevToolCall;
use super::subagent::{emit_subagent, spawn_subagent};
use super::tools::{
    ask_plan, commit_files, create_group_chat, git_target, group_or_repo, list_group_chats,
    read_group_chat, run_shell, search, send_group_prompt, todo_text, update_journey,
};
use super::{emit, parse_args, str_arg, LiveTurn};
use crate::error::{Error, Result};
use crate::state::AppState;

struct CachedCatalog {
    dir: String,
    project: String,
    generation: u64,
    catalog: twanagent_service::capabilities::TurnCatalog,
}

fn catalog_cache() -> &'static Mutex<Vec<CachedCatalog>> {
    static CACHE: OnceLock<Mutex<Vec<CachedCatalog>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

pub(super) fn turn_catalog(
    data_dir: &Path,
    project: &str,
) -> twanagent_service::capabilities::TurnCatalog {
    let generation = crate::appdb::catalog_generation();
    let dir = data_dir.to_string_lossy().into_owned();
    let project_key = project.to_string();
    if let Some(hit) = catalog_cache().lock().ok().and_then(|cache| {
        cache
            .iter()
            .find(|row| {
                row.generation == generation && row.dir == dir && row.project == project_key
            })
            .map(|row| row.catalog.clone())
    }) {
        return hit;
    }
    let Some(loaded) = read_turn_catalog(data_dir, project) else {
        return twanagent_service::capabilities::TurnCatalog::default();
    };
    // A write that landed during the read bumped the generation. Caching this
    // snapshot under the new number would skip the servers that write added.
    if crate::appdb::catalog_generation() == generation {
        if let Ok(mut cache) = catalog_cache().lock() {
            cache.retain(|row| !(row.dir == dir && row.project == project_key));
            cache.push(CachedCatalog {
                dir,
                project: project_key,
                generation,
                catalog: loaded.clone(),
            });
            if cache.len() > 8 {
                cache.remove(0);
            }
        }
    }
    loaded
}

fn read_turn_catalog(
    data_dir: &Path,
    project: &str,
) -> Option<twanagent_service::capabilities::TurnCatalog> {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        eprintln!("mcp catalog was not opened");
        return None;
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
    Some(twanagent_service::capabilities::TurnCatalog {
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
    })
}

pub(super) struct Round {
    pub(super) text: String,
    pub(super) reasoning: String,
    pub(super) tool_calls: Vec<DevToolCall>,
    pub(super) thinking: Vec<crate::model_providers::ThinkingBlock>,
    pub(super) reasoning_items: Vec<serde_json::Value>,
    /// Claude's reply in arrival order. Empty for other providers.
    pub(super) content_blocks: Vec<serde_json::Value>,
    pub(super) usage: Option<super::super::types::DevChatUsage>,
    /// The provider reported cache usage, so zero means a miss.
    pub(super) cache_known: bool,
    pub(super) error: Option<String>,
    /// True when the live stream already painted this text, so the dock must not append it again.
    pub(super) streamed_text: bool,
    pub(super) streamed_reasoning: bool,
    /// How long the request took, without time spent queued.
    pub(super) duration_ms: Option<i64>,
}

/// Times one model request. Waiting in the queue does not count.
struct RoundClock {
    since: std::time::Instant,
    spent: std::time::Duration,
    queued: bool,
}

impl RoundClock {
    fn start(now: std::time::Instant) -> Self {
        Self { since: now, spent: std::time::Duration::ZERO, queued: false }
    }

    fn note(&mut self, kind: &str, text: &str, now: std::time::Instant) {
        let queued = kind == "status" && text == super::super::chat::QUEUED_STATUS;
        if queued == self.queued {
            return;
        }
        if queued {
            self.spent += now.saturating_duration_since(self.since);
        }
        self.since = now;
        self.queued = queued;
    }

    fn finish(&self, now: std::time::Instant) -> Option<i64> {
        let mut spent = self.spent;
        if !self.queued {
            spent += now.saturating_duration_since(self.since);
        }
        i64::try_from(spent.as_millis()).ok()
    }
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
    /// When set, parent chunks go here instead of the chat event. The service loop emits them.
    relay: Option<std::sync::mpsc::Sender<(String, String)>>,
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
            mut messages,
            cancel,
            journey_id,
            quiet,
            extra_tools,
            relay,
        } = self;
        let state = app.state::<AppState>();
        let progress_app = app.clone();
        let progress_id = conversation_id.clone();
        let progress_child = subagent_id.clone();
        // Register before the request starts. Stop during the handshake has to find this flag,
        // not a map that is still empty until the HTTP call returns.
        if let Ok(mut map) = super::super::chat::streams().lock() {
            super::super::chat::claim_stream_flag(&mut map, &stream_id, cancel.clone());
        }
        let streamed_text_flag = Arc::new(AtomicBool::new(false));
        let streamed_reasoning_flag = Arc::new(AtomicBool::new(false));
        let streamed_text_progress = streamed_text_flag.clone();
        let streamed_reasoning_progress = streamed_reasoning_flag.clone();
        // Stored shots keep a path. The model needs the bytes on this request only.
        attach_stored_image_bytes(&app, &mut messages);
        let clock = Arc::new(Mutex::new(RoundClock::start(std::time::Instant::now())));
        let clock_progress = clock.clone();
        let cache_known = Arc::new(AtomicBool::new(false));
        let cache_progress = cache_known.clone();
        let scope = {
            use crate::anthropic::code::{Keep, Scope};
            Scope {
                key: stream_id.clone(),
                workspace: super::live(&conversation_id)
                    .or_else(|| super::member_turns().lock().ok()?.get(&conversation_id).cloned())
                    .map(|turn| turn.workspace.clone())
                    .unwrap_or_default(),
                turn: cancel.clone(),
                keep: if quiet {
                    Keep::Once
                } else if subagent_id.is_some() {
                    Keep::Turn
                } else {
                    Keep::Chat
                },
            }
        };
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
            super::live(&conversation_id)
                .or_else(|| super::member_turns().lock().ok()?.get(&conversation_id).cloned())
                .and_then(|turn| {
                let tier = turn.service_tier.trim();
                if tier.is_empty() {
                    None
                } else {
                    Some(tier.to_string())
                }
            }),
            super::live(&conversation_id)
                .or_else(|| super::member_turns().lock().ok()?.get(&conversation_id).cloned())
                .and_then(|turn| {
                let account = turn.provider_account.trim();
                if account.is_empty() {
                    None
                } else {
                    Some(account.to_string())
                }
            }),
            scope,
            move |progress| {
                if progress.kind == super::super::chat::CACHE_KNOWN {
                    cache_progress.store(true, Ordering::Relaxed);
                    return;
                }
                if let Ok(mut clock) = clock_progress.lock() {
                    clock.note(progress.kind, &progress.text, std::time::Instant::now());
                }
                if quiet || progress.text.is_empty() {
                    return;
                }
                // Only a parent chat paints these phases.
                if progress.kind == "status" && relay.is_none() {
                    return;
                }
                if let Some(relay) = relay.as_ref() {
                    if progress.kind == "delta" {
                        streamed_text_progress.store(true, Ordering::Relaxed);
                    }
                    if progress.kind == "reasoning" {
                        streamed_reasoning_progress.store(true, Ordering::Relaxed);
                    }
                    let _ = relay.send((progress.kind.to_string(), progress.text.clone()));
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
            content_blocks: collected.content_blocks,
            usage: collected.usage,
            cache_known: cache_known.load(Ordering::Relaxed),
            error,
            streamed_text: streamed_text_flag.load(Ordering::Relaxed),
            streamed_reasoning: streamed_reasoning_flag.load(Ordering::Relaxed),
            duration_ms: clock
                .lock()
                .ok()
                .and_then(|clock| clock.finish(std::time::Instant::now())),
        })
    }
}

/// Status for a round phase that has no text of its own. The page knows these as model phases.
pub(super) fn round_phase_label(kind: &str) -> Option<&'static str> {
    match kind {
        "reasoning" => Some("Thinking"),
        "delta" => Some("Writing a reply"),
        _ => None,
    }
}

/// Stored picture bytes stay on disk. Fill `dataUrl` on the request copy only.
fn attach_stored_image_bytes(app: &AppHandle, messages: &mut [Value]) {
    let data_dir = app.state::<AppState>().data_dir.clone();
    for message in messages {
        let Some(images) = message.get_mut("images").and_then(Value::as_array_mut) else {
            continue;
        };
        for image in images {
            let mime = image
                .get("mime")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !mime.is_empty() && !mime.starts_with("image/") {
                continue;
            }
            if image
                .get("dataUrl")
                .and_then(Value::as_str)
                .is_some_and(|url| !url.is_empty())
            {
                continue;
            }
            let Some(path) = image.get("path").and_then(Value::as_str) else {
                continue;
            };
            let Ok(url) = crate::image::image_data_url(&data_dir, path) else {
                continue;
            };
            if let Some(obj) = image.as_object_mut() {
                obj.insert("dataUrl".into(), Value::String(url));
            }
        }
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
        relay: None,
    }
}

/// Stream on another thread and report chunks here, so the service loop can emit them.
pub(super) fn await_round_reporting(
    wait: RoundWait,
    mut report: impl FnMut(&str, &str),
) -> Result<Round> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut wait = wait;
    wait.relay = Some(tx);
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let result = wait.await_round();
        let _ = done_tx.send(result);
    });
    loop {
        match rx.recv_timeout(std::time::Duration::from_millis(5)) {
            Ok((kind, text)) => report(&kind, &text),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if worker.is_finished() {
                    break;
                }
            }
        }
    }
    let _ = worker.join();
    while let Ok((kind, text)) = rx.try_recv() {
        report(&kind, &text);
    }
    done_rx
        .try_recv()
        .unwrap_or_else(|_| Err(Error::Other("the model round stopped unexpectedly".into())))
}

#[cfg(test)]
fn dispatch_file(workspace: &Path, permission: &str, name: &str, arguments: &str) -> String {
    dispatch_file_for(workspace, None, permission, name, arguments)
}

/// An absolute path inside the workspace, or inside a group member, as a relative one.
pub(super) fn relative_tool_path(workspace: &Path, path: &str) -> Option<String> {
    use twanagent_service::tool_paths::inside;
    if let Some(rel) = inside(workspace, path) {
        return Some(rel);
    }
    super::super::group::layout(workspace)?
        .members
        .iter()
        .find_map(|member| {
            let rel = inside(&member.path, path)?;
            Some(if rel.is_empty() {
                member.alias.clone()
            } else {
                format!("{}/{rel}", member.alias)
            })
        })
}

fn dispatch_file_for(
    workspace: &Path,
    chat: Option<&str>,
    permission: &str,
    name: &str,
    arguments: &str,
) -> String {
    use twanagent_service::tool_paths::{needs_route, route, shown, Target};
    let args = parse_args(arguments);
    let rel = str_arg(&args, "path");
    if !needs_route(rel) {
        return dispatch_relative(workspace, permission, name, arguments);
    }
    if let Some(inside) = relative_tool_path(workspace, rel) {
        return dispatch_relative(workspace, permission, name, &with_path(arguments, &inside));
    }
    match route(workspace, chat, name, rel) {
        Err(err) => format!("Error: {err}"),
        Ok(Target::Workspace(rel)) => {
            dispatch_relative(workspace, permission, name, &with_path(arguments, &rel))
        }
        Ok(Target::Outside { root, rel }) if name == "list_dir" => {
            match super::super::files::list_dir(&root, &rel) {
                Ok(mut rows) => {
                    for row in &mut rows {
                        row.path = shown(&root, &row.path);
                    }
                    serde_json::to_string_pretty(&rows)
                        .unwrap_or_else(|err| format!("Error: {err}"))
                }
                Err(err) => format!("Error: {err}"),
            }
        }
        // The shared dispatcher routes this again and names the full path in its result.
        Ok(Target::Outside { .. }) => dispatch_at(workspace, chat, permission, name, arguments),
    }
}

fn dispatch_relative(workspace: &Path, permission: &str, name: &str, arguments: &str) -> String {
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
        Ok(None) => dispatch_at(workspace, None, permission, name, arguments),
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
            let text = dispatch_at(&root, None, permission, name, &with_path(arguments, &member_rel));
            prefix_member_text(&text, name, &alias, &member_rel, rel)
        }
    }
}

fn dispatch_at(
    root: &Path,
    chat: Option<&str>,
    permission: &str,
    name: &str,
    arguments: &str,
) -> String {
    let files = twanagent_service::tools::LocalWorkspace {
        root: root.to_path_buf(),
    };
    struct Allow<'a>(Option<&'a str>);
    impl twanagent_service::tools::ToolHost for Allow<'_> {
        fn allow_shell(&self, _command: &str) -> bool {
            true
        }
        fn conversation(&self) -> Option<&str> {
            self.0
        }
    }
    match twanagent_service::tools::dispatch(&files, &Allow(chat), permission, name, arguments) {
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

fn prefix_member_text(text: &str, name: &str, alias: &str, rel: &str, original: &str) -> String {
    if text.starts_with("Error:") {
        return text.to_string();
    }
    match name {
        "write_file" => format!("Wrote {original}"),
        "edit_file" => {
            let rest = text.strip_prefix(&format!("Edited {rel}")).unwrap_or("");
            format!("Edited {original}{rest}")
        }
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
        let text = dispatch_at(&member.path, None, permission, name, &with_path(arguments, ""));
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

pub(super) struct RanTool {
    pub text: String,
    pub images: Vec<Value>,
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
) -> RanTool {
    if call.name == "browser_screenshot" {
        return match crate::browser_shot::capture(app, data_dir, conversation_id, &call.arguments) {
            Ok(shot) => RanTool {
                text: shot.text,
                images: shot.images,
            },
            Err(err) => RanTool {
                text: format!("Error: {err}"),
                images: Vec::new(),
            },
        };
    }
    RanTool {
        text: crate::credentials::redact_seen(run_tool_text(
            app,
            conversation_id,
            capability_id,
            workspace,
            data_dir,
            workspace_key,
            call,
            permission,
            journey_id,
            plan,
            allow_spawn,
            model,
            effort,
            context_window,
            live,
        )),
        images: Vec::new(),
    }
}

fn run_tool_text(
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
            "write_file"
                | "edit_file"
                | "run_command"
                | "git_commit"
                | "create_chat"
                | "send_prompt"
        )
    {
        return format!("Error: {} is blocked in read-only mode.", call.name);
    }
    let mut args = parse_args(&call.arguments);
    if call.name == "git_diff" {
        if let Some(rel) = relative_tool_path(workspace, str_arg(&args, "path")) {
            args.insert("path".into(), Value::String(rel));
        }
    }
    if call.name == "git_commit" {
        if let Some(paths) = args.get_mut("paths").and_then(Value::as_array_mut) {
            for path in paths {
                if let Some(rel) = path.as_str().and_then(|p| relative_tool_path(workspace, p)) {
                    *path = Value::String(if rel.is_empty() { ".".into() } else { rel });
                }
            }
        }
    }
    let result = match call.name.as_str() {
        "list_dir" | "grep" | "glob" | "read_file" | "write_file" | "edit_file" => {
            return dispatch_file_for(
                workspace,
                Some(capability_id),
                permission,
                &call.name,
                &call.arguments,
            );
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
            &live.provider_account,
        ),
        "send_prompt" => send_group_prompt(
            app,
            data_dir,
            workspace,
            workspace_key,
            &args,
            conversation_id,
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
        let row = crate::workspace::group::create_group(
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
        let abs = serde_json::json!({ "path": api.join("hello.txt") }).to_string();
        assert_eq!(dispatch_file(&root, "ask", "read_file", &abs), "hi from api\n");
        let many = r#"{"path":"api/hello.txt","edits":[{"old_string":"hi","new_string":"yo"},{"old_string":"api","new_string":"web"}]}"#;
        assert_eq!(
            dispatch_file(&root, "ask", "edit_file", many),
            "Edited api/hello.txt (2 replacements)"
        );
    }

    #[test]
    fn round_duration_leaves_out_queue_time() {
        let start = std::time::Instant::now();
        let at = |ms| start + std::time::Duration::from_millis(ms);
        let mut clock = super::RoundClock::start(start);
        assert_eq!(clock.finish(at(40)), Some(40));
        clock.note("status", crate::workspace::chat::QUEUED_STATUS, at(10));
        clock.note("status", crate::workspace::chat::WAITING_STATUS, at(1010));
        clock.note("delta", "hi", at(1100));
        assert_eq!(clock.finish(at(1510)), Some(510));
    }

    #[test]
    fn absolute_and_scratch_paths_reach_the_file_tools() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/a.txt"), "x").unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let call = |name: &str, args: serde_json::Value| {
            super::dispatch_file_for(dir.path(), Some(&id), "ask", name, &args.to_string())
        };
        assert_eq!(call("read_file", serde_json::json!({ "path": dir.path().join("src/a.txt") })), "x");
        let listed = call("list_dir", serde_json::json!({ "path": dir.path() }));
        assert!(listed.contains("\"name\": \"src\""), "{listed}");
        let wrote = call("write_file", serde_json::json!({ "path": "scratch://n.txt", "contents": "n" }));
        assert!(wrote.starts_with("Wrote "), "{wrote}");
        let listed = call("list_dir", serde_json::json!({ "path": "scratch://" }));
        let rows: serde_json::Value = serde_json::from_str(&listed).unwrap();
        assert_eq!(call("read_file", serde_json::json!({ "path": rows[0]["path"] })), "n");
        let other = tempfile::tempdir().unwrap();
        let outside = call("read_file", serde_json::json!({ "path": other.path().join("b") }));
        assert!(outside.contains("outside the workspace"), "{outside}");
        let _ = fs::remove_dir_all(twanagent_service::tool_paths::scratch_dir(&id));
    }

    #[test]
    fn turn_catalog_follows_a_server_added_after_the_first_read() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::appdb::open(dir.path()).unwrap();
        crate::appdb::set_setting(&conn, "mcp_catalog_imported", "1").unwrap();
        let project = dir.path().join("repo").to_string_lossy().into_owned();
        let draft = |name: &str| crate::appdb::McpDraft {
            name: name.into(),
            transport: "stdio".into(),
            url: String::new(),
            command: "echo".into(),
            args: Vec::new(),
            template: String::new(),
        };
        crate::appdb::add_mcp(&conn, draft("one")).unwrap();
        let first = super::turn_catalog(dir.path(), &project);
        assert!(first.servers.iter().any(|server| server.name == "one"));
        let again = super::turn_catalog(dir.path(), &project);
        assert!(again.servers.iter().any(|server| server.name == "one"));
        assert!(!again.servers.iter().any(|server| server.name == "two"));
        crate::appdb::add_mcp(&conn, draft("two")).unwrap();
        let third = super::turn_catalog(dir.path(), &project);
        assert!(
            third.servers.iter().any(|server| server.name == "two"),
            "a saved server has to show up on the next send"
        );
    }
}
