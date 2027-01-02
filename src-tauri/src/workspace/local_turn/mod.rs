//! A local chat turn runs in this process, not in the webview.
//! Reloading the window, or a React crash that remounts it, leaves the turn running.
//! The new page asks which turns are still going and keeps painting their events.

pub mod captains;
mod context;
pub mod credentials;
mod drive;
pub mod inspect;
mod service_turn;
mod subagent;
mod tools;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use super::types::{DevChatEvent, DevToolCall};
use crate::error::{Error, Result};
use crate::state::AppState;

use drive::Round;

const EVENT: &str = "dev-local-turn";
pub(crate) const FAILURE_PREFIX: &str = "Couldn't continue: ";
const EMPTY_REPLY: &str = "Grok returned an empty reply.";
const CONTEXT_LIMIT_MESSAGE: &str =
    "This conversation is over the context size you chose. Start a new chat, or pick a larger context size.";

#[derive(Debug, Clone, Deserialize)]
pub struct LocalTurnStart {
    pub workspace: String,
    pub conversation_id: String,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub permission: String,
    #[serde(default)]
    pub system: String,
    #[serde(default)]
    pub journey_id: Option<String>,
    #[serde(default)]
    pub allow_spawn: bool,
    /// OpenAI speed: standard, flex, fast, or ultrafast. Empty on other providers.
    #[serde(default)]
    pub service_tier: String,
    /// Claude login for this chat. Empty and `default` use the saved key, then the CLI.
    #[serde(default)]
    pub provider_account: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct LocalTurnInfo {
    pub conversation_id: String,
    pub workspace: String,
    /// Epoch ms when this turn started. A reloaded page keeps this instead of stamping now.
    pub started_at: u64,
}

struct ShellWait {
    command: String,
    tx: std::sync::mpsc::Sender<bool>,
}

struct PlanWait {
    tx: std::sync::mpsc::Sender<PlanAnswer>,
}

struct PlanAnswer {
    decision: String,
    note: String,
}

struct LiveTurn {
    workspace: PathBuf,
    started_at: u64,
    cancel: Arc<AtomicBool>,
    shell: Mutex<Vec<ShellWait>>,
    plan: Mutex<Vec<PlanWait>>,
    /// Subagents still running for this chat. Stopping the parent stops them too.
    children: Mutex<Vec<Arc<AtomicBool>>>,
    /// Model streams opened by those children. Stop cancels these as well as the parent.
    child_streams: Mutex<Vec<String>>,
    /// Shell processes this chat started. Stop kills them instead of waiting out the command.
    commands: Mutex<Vec<String>>,
    service_tier: String,
    /// Login copied from the chat. Empty stays on the saved key.
    provider_account: String,
    /// First transcript index not yet written. A fold sets this back to zero.
    saved_len: AtomicUsize,
}

/// A named login stays. Empty and `default` mean the saved key, not another account.
fn chat_account(value: &str) -> String {
    let value = value.trim();
    if value.is_empty() || value == "default" {
        String::new()
    } else {
        value.to_string()
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn turns() -> &'static Mutex<HashMap<String, Arc<LiveTurn>>> {
    static TURNS: OnceLock<Mutex<HashMap<String, Arc<LiveTurn>>>> = OnceLock::new();
    TURNS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn remote_frame(id: &str, phase: &mut String, event: twanagent_service::TurnEvent) -> Value {
    service_turn::remote_frame(id, phase, event)
}

fn emit(
    app: &AppHandle,
    conversation_id: &str,
    kind: &str,
    text: Option<String>,
    tool: Option<DevToolCall>,
    saved: Option<Value>,
) {
    {
        use twanagent_service::mobile::live as track;
        match kind {
            "status" => {
                if let Some(t) = text.as_deref() {
                    track::status(conversation_id, t);
                }
            }
            "delta" => track::delta(conversation_id, text.as_deref().unwrap_or("")),
            "tool" => {
                if let Some(t) = &tool {
                    track::tool(conversation_id, &t.id, &t.name, &t.arguments);
                }
            }
            "saved" => track::saved(conversation_id, saved.as_ref().and_then(|s| s["messages"].as_array()).map_or(&[], Vec::as_slice)),
            "reasoning" | "refresh" | "reply" => {}
            _ => track::touch(),
        }
    }
    let _ = app.emit(
        EVENT,
        DevChatEvent {
            stream_id: conversation_id.to_string(),
            kind: kind.to_string(),
            text,
            tool_calls: tool.map(|call| vec![call]),
            usage: None,
            thinking: None,
            reasoning_items: None,
            content_blocks: None,
            conversation: saved,
            epoch: 0,
        },
    );
}

#[tauri::command(rename_all = "snake_case")]
pub fn local_turns() -> Vec<LocalTurnInfo> {
    let Ok(map) = turns().lock() else {
        return Vec::new();
    };
    map.iter()
        .filter(|(_, turn)| !turn.cancel.load(Ordering::Relaxed))
        .map(|(id, turn)| LocalTurnInfo {
            conversation_id: id.clone(),
            workspace: turn.workspace.to_string_lossy().into_owned(),
            started_at: turn.started_at,
        })
        .collect()
}

#[tauri::command(rename_all = "snake_case")]
pub fn local_turn_stop(conversation_id: String) {
    // Members keep running after the lead's turn ends. Stop still reaches them.
    twanagent_service::captain_runtime::user_stopped(&conversation_id);
    twanagent_service::captain::stop_members(&conversation_id);
    cancel_turn(conversation_id);
}

/// Live state of background members, so their rounds keep the captain's login.
fn member_turns() -> &'static Mutex<HashMap<String, Arc<LiveTurn>>> {
    static MEMBERS: OnceLock<Mutex<HashMap<String, Arc<LiveTurn>>>> = OnceLock::new();
    MEMBERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_turn(conversation_id: String) {
    let Some(turn) = live(&conversation_id) else {
        return;
    };
    turn.cancel.store(true, Ordering::Relaxed);
    if let Ok(mut waits) = turn.shell.lock() {
        for wait in waits.drain(..) {
            let _ = wait.tx.send(false);
        }
    }
    if let Ok(mut waits) = turn.plan.lock() {
        for wait in waits.drain(..) {
            let _ = wait.tx.send(PlanAnswer {
                decision: "decline".into(),
                note: String::new(),
            });
        }
    };
    if let Ok(children) = turn.children.lock() {
        for child in children.iter() {
            child.store(true, Ordering::Relaxed);
        }
    };
    if let Ok(mut streams) = turn.child_streams.lock() {
        for stream_id in streams.drain(..) {
            super::chat::chat_cancel(stream_id);
        }
    };
    // The parent round uses the chat id. A compaction round uses compact:<chat id>.
    // Child rounds use their own ids, cancelled above. One click has to reach all of them.
    super::chat::chat_cancel(conversation_id.clone());
    super::chat::chat_cancel(format!("compact:{conversation_id}"));
    if let Ok(mut commands) = turn.commands.lock() {
        for command_id in commands.drain(..) {
            let _ = super::cmd::stop_command(&command_id);
        }
    };
}

#[tauri::command(rename_all = "snake_case")]
pub fn local_turn_shell(conversation_id: String, command: String, allow: bool) -> Result<()> {
    let turn = live(&conversation_id)
        .ok_or_else(|| Error::Other("that chat is not waiting on a command".into()))?;
    let mut waits = turn
        .shell
        .lock()
        .map_err(|_| Error::Other("shell wait is busy".into()))?;
    let Some(index) = waits.iter().position(|wait| wait.command == command) else {
        return Err(Error::Other(
            "that chat is not waiting on that command".into(),
        ));
    };
    let wait = waits.remove(index);
    let _ = wait.tx.send(allow);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn local_turn_plan(
    conversation_id: String,
    decision: String,
    note: Option<String>,
) -> Result<()> {
    let turn = live(&conversation_id)
        .ok_or_else(|| Error::Other("that chat is not waiting on a plan".into()))?;
    let mut waits = turn
        .plan
        .lock()
        .map_err(|_| Error::Other("plan wait is busy".into()))?;
    let Some(wait) = waits.pop() else {
        return Err(Error::Other("that chat is not waiting on a plan".into()));
    };
    let _ = wait.tx.send(PlanAnswer {
        decision,
        note: note.unwrap_or_default(),
    });
    Ok(())
}

fn live(id: &str) -> Option<Arc<LiveTurn>> {
    turns()
        .lock()
        .ok()
        .and_then(|map| map.get(id).cloned())
        .or_else(|| member_turns().lock().ok()?.get(id).cloned())
}

/// The command this turn waits on approval for.
pub(crate) fn waiting_shell(id: &str) -> Option<String> {
    live(id)?.shell.lock().ok()?.first().map(|w| w.command.clone())
}

/// True while that chat's turn is still in this process. A second start would cancel it.
pub(crate) fn turn_is_running(id: &str) -> bool {
    let id = id.trim();
    !id.is_empty() && turns().lock().is_ok_and(|map| map.contains_key(id))
}

/// Start the turn and return. Events arrive on `dev-local-turn` until `idle`.
#[tauri::command(rename_all = "snake_case")]
pub async fn local_turn_start(
    app: AppHandle,
    state: State<'_, AppState>,
    request: LocalTurnStart,
) -> Result<()> {
    let id = request.conversation_id.trim().to_string();
    if id.is_empty() {
        return Err(Error::Other("conversation id is empty".into()));
    }
    let workspace = state.require_workspace(&request.workspace)?;
    if let Some(old) = live(&id) {
        old.cancel.store(true, Ordering::Relaxed);
    }
    let data_dir = state.data_dir.clone();
    spawn_local_turn(&app, &data_dir, &workspace, request);
    Ok(())
}

fn new_live(workspace: &Path, cancel: Arc<AtomicBool>, service_tier: &str, account: &str) -> Arc<LiveTurn> {
    Arc::new(LiveTurn {
        workspace: workspace.to_path_buf(),
        started_at: epoch_ms(),
        cancel,
        shell: Mutex::new(Vec::new()),
        plan: Mutex::new(Vec::new()),
        children: Mutex::new(Vec::new()),
        child_streams: Mutex::new(Vec::new()),
        commands: Mutex::new(Vec::new()),
        service_tier: service_tier.trim().to_string(),
        provider_account: chat_account(account),
        saved_len: AtomicUsize::new(0),
    })
}

/// Register the turn, then run it off this thread. Safe to call from a turn that is already running.
pub(crate) fn spawn_local_turn(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    mut request: LocalTurnStart,
) {
    let id = request.conversation_id.trim().to_string();
    if id.is_empty() {
        return;
    }
    // The composer's effort, window, speed, and login belong to the model it chose.
    if let Some(own) = twanagent_service::captain_db::get(data_dir, &id)
        .ok()
        .flatten()
        .map(|owner| owner.settings.model)
        .filter(|own| !own.is_empty() && own != request.model.trim())
    {
        use crate::model_providers::registry::find;
        if find(&own) != find(request.model.trim()) {
            request.effort.clear();
            request.service_tier.clear();
            request.provider_account.clear();
        }
        request.context_window = None;
        request.model = own;
    }
    if let Some(old) = live(&id) {
        old.cancel.store(true, Ordering::Relaxed);
    }
    let live_turn = new_live(
        workspace,
        Arc::new(AtomicBool::new(false)),
        &request.service_tier,
        &request.provider_account,
    );
    if let Ok(mut map) = turns().lock() {
        map.insert(id.clone(), live_turn.clone());
    }
    twanagent_service::mobile::live::begin(&id);
    let app_for_turn = app.clone();
    let data_dir = data_dir.to_path_buf();
    let workspace = workspace.to_path_buf();
    let background = request.messages.is_empty();
    tauri::async_runtime::spawn_blocking(move || {
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            service_turn::run(&app_for_turn, &data_dir, &workspace, &request, &live_turn)
        }));
        crate::anthropic::code::end_turn(&live_turn.cancel);
        if let Err(panic) = outcome {
            let text = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_string()))
                .unwrap_or_else(|| "the turn stopped unexpectedly".into());
            emit(&app_for_turn, &id, "error", Some(text), None, None);
        }
        // A background turn that failed before it began must not stay marked busy.
        if background
            && live(&id).is_some_and(|slot| Arc::ptr_eq(&slot, &live_turn))
            && twanagent_service::captain_db::get(&data_dir, &id).ok().flatten().is_some_and(|c| c.busy)
        {
            twanagent_service::captain_runtime::lost_turn(&data_dir, &id);
            let _ = twanagent_service::captain_db::set_busy(&data_dir, &id, false);
        }
        emit(&app_for_turn, &id, "idle", None, None, None);
        if let Ok(mut map) = turns().lock() {
            if map
                .get(&id)
                .is_some_and(|slot| Arc::ptr_eq(slot, &live_turn))
            {
                map.remove(&id);
                twanagent_service::mobile::live::end(&id);
            }
        }
    });
}

fn assistant_value(
    text: &str,
    reasoning: &str,
    tools: &[DevToolCall],
    thinking: &[crate::model_providers::ThinkingBlock],
    reasoning_items: &[Value],
    model: &str,
) -> Value {
    let mut message = json!({ "role": "assistant", "content": text });
    if !reasoning.trim().is_empty() {
        message["reasoning"] = Value::String(reasoning.trim().to_string());
    }
    if !tools.is_empty() {
        message["tool_calls"] = serde_json::to_value(tools).unwrap_or(Value::Null);
    }
    if !thinking.is_empty() {
        if let Ok(value) = serde_json::to_value(thinking) {
            message["thinking"] = value;
        }
    }
    if !reasoning_items.is_empty() {
        message["reasoning_items"] = Value::Array(reasoning_items.to_vec());
    }
    let model_id = model.trim();
    if !model_id.is_empty() {
        message["model"] = Value::String(model_id.to_string());
    }
    message
}

fn close_dangling(transcript: &mut Vec<Value>) {
    let mut answered = HashSet::new();
    // A captain's open question is answered by the next message.
    if let Some(id) = twanagent_service::captain::pending_ask_id(transcript) {
        answered.insert(id);
    }
    for message in transcript.iter() {
        if message.get("role").and_then(Value::as_str) == Some("tool") {
            if let Some(id) = message.get("tool_call_id").and_then(Value::as_str) {
                answered.insert(id.to_string());
            }
        }
    }
    let mut missing = Vec::new();
    for message in transcript.iter() {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(calls) = message.get("tool_calls").and_then(Value::as_array) else {
            continue;
        };
        for call in calls {
            let Some(id) = call.get("id").and_then(Value::as_str) else {
                continue;
            };
            if id.is_empty() || !answered.insert(id.to_string()) {
                continue;
            }
            missing.push(json!({
                "role": "tool",
                "tool_call_id": id,
                "content": "Error: the command did not finish.",
            }));
        }
    }
    transcript.extend(missing);
}

/// One model round, including a tool round. The usage screen reads this database.
/// A reload can drop the page, so the turn records it here instead of waiting for the webview.
fn record_round_usage(
    data_dir: &Path,
    workspace: &str,
    conversation_id: &str,
    model: &str,
    usage: Option<&super::types::DevChatUsage>,
    duration_ms: Option<i64>,
    cache_known: bool,
) {
    let Some(usage) = usage else {
        return;
    };
    if usage.prompt_tokens == 0 && usage.completion_tokens == 0 {
        return;
    }
    let title =
        crate::store::with_conn(&super::conv::conv_store_dir(data_dir, workspace), |conn| {
            crate::store::get_conversation(conn, conversation_id).map(|row| row.title)
        })
        .ok()
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| "Chat".into());
    let _ = crate::usage::record_round(
        data_dir,
        crate::usage::UsageRecord {
            workspace_path: workspace.to_string(),
            workspace_name: workspace_name(workspace),
            conversation_id: conversation_id.to_string(),
            conversation_title: title,
            model: model.to_string(),
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            duration_ms,
        },
        cache_known,
    );
}

fn workspace_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Folder")
        .to_string()
}

pub(super) fn service_compaction(
    state: &super::types::DevCompaction,
) -> twanagent_service::compact::Compaction {
    twanagent_service::compact::Compaction {
        summary: state.summary.clone(),
        through: state.through,
    }
}

pub(super) fn dirty_index(stored: &[Value], transcript: &[Value]) -> usize {
    // A shorter client list is not proof the prefix was removed. Rewriting
    // from 0 would delete those rows.
    if stored.len() > transcript.len() {
        return stored.len();
    }
    if stored
        .iter()
        .zip(transcript.iter())
        .all(|(left, right)| same_transcript_row(left, right))
    {
        stored.len()
    } else {
        0
    }
}

/// The model and the database both see the stored prefix. A client list is
/// accepted when it continues that prefix (the open tail, plus any new rows),
/// even if a painted page has caught up to the stored length. A shorter or
/// equal list that does not continue it keeps the stored rows.
fn extend_with_stored_prefix(stored: &[Value], client: &[Value]) -> Vec<Value> {
    if stored.is_empty() || shared_prefix_len(stored, client) == stored.len() {
        return client.to_vec();
    }
    if let Some(cut) = stored_tail_cut(stored, client) {
        let mut full = Vec::with_capacity(cut + client.len());
        full.extend_from_slice(&stored[..cut]);
        // Client rows keep dataUrl. The stored copies of this page do not.
        full.extend_from_slice(client);
        return full;
    }
    // Not a suffix. A shorter or equal client list must not be published as
    // the whole transcript: that rewrites from 0 and deletes earlier rows.
    if client.len() <= stored.len() {
        if shared_prefix_len(stored, client) == client.len() {
            return stored.to_vec();
        }
        // Keep every stored row and add only a last row that is not already
        // the end of the database.
        let mut full = stored.to_vec();
        if let Some(row) = client.last() {
            let already = stored
                .last()
                .is_some_and(|last| same_transcript_row(last, row));
            if !already {
                full.push(row.clone());
            }
        }
        return full;
    }
    client.to_vec()
}

/// The store owns a captain channel. Members and automatic turns write to it
/// while the window holds its own copy, which can be older, only the last
/// turns, or carry other stamps. The window adds just the prompt it ends on.
/// Taking history from that copy stored member posts twice, above their turn.
fn merge_captain_transcript(stored: &[Value], client: &[Value]) -> Vec<Value> {
    if stored.is_empty() {
        return client.to_vec();
    }
    let mut merged = stored.to_vec();
    let Some(prompt) = client.last().filter(|row| is_user_row(row)) else {
        return merged;
    };
    // A caller that saved the prompt itself sends that same row again.
    let stamp = |row: &Value| row.get("finishedAt").and_then(Value::as_str).map(str::to_string);
    let saved = waiting_prompt(stored).is_some_and(|row| {
        message_plain(row).trim() == message_plain(prompt).trim() && stamp(row) == stamp(prompt)
    });
    if !saved {
        merged.push(prompt.clone());
    }
    merged
}

fn is_user_row(row: &Value) -> bool {
    row.get("role").and_then(Value::as_str) == Some("user")
}

/// The prompt a captain channel ends on. Members may have posted after it.
fn waiting_prompt(messages: &[Value]) -> Option<&Value> {
    messages
        .iter()
        .rev()
        .find(|row| row.get("author_kind").and_then(Value::as_str) != Some("teammate"))
        .filter(|row| is_user_row(row))
}

fn conversation_kind(data_dir: &Path, workspace: &str, id: &str) -> String {
    let dir = super::conv::conv_store_dir(data_dir, workspace);
    crate::store::with_conn(&dir, |conn| crate::store::get_conversation(conn, id))
        .map(|row| row.kind)
        .unwrap_or_default()
}

fn shared_prefix_len(stored: &[Value], client: &[Value]) -> usize {
    stored
        .iter()
        .zip(client.iter())
        .take_while(|(left, right)| same_transcript_row(left, right))
        .count()
}

/// Start index of the longest stored suffix that is a prefix of `client`.
/// The cut is always past 0. The client may be longer than `stored` when the
/// painted tail has caught up and a tool-close row was appended.
fn stored_tail_cut(stored: &[Value], client: &[Value]) -> Option<usize> {
    if client.is_empty() || stored.len() < 2 {
        return None;
    }
    let max_overlap = client.len().min(stored.len() - 1);
    for overlap in (1..=max_overlap).rev() {
        let start = stored.len() - overlap;
        if stored[start..]
            .iter()
            .zip(client.iter())
            .all(|(left, right)| same_transcript_row(left, right))
        {
            return Some(start);
        }
    }
    None
}

/// Picture bytes are filled in on the client tail. Stored rows do not have them.
fn same_transcript_row(left: &Value, right: &Value) -> bool {
    left == right || row_without_image_urls(left) == row_without_image_urls(right)
}

fn row_without_image_urls(value: &Value) -> Value {
    let mut copy = value.clone();
    let Some(images) = copy.get_mut("images").and_then(Value::as_array_mut) else {
        return copy;
    };
    for image in images {
        if let Some(obj) = image.as_object_mut() {
            obj.remove("dataUrl");
            obj.remove("previewUrl");
        }
    }
    copy
}

fn prepare_transcript(
    live: &LiveTurn,
    data_dir: &Path,
    workspace: &str,
    id: &str,
    client: Vec<Value>,
) -> (Vec<Value>, bool) {
    let stored = stored_messages(data_dir, workspace, id);
    let captain = conversation_kind(data_dir, workspace, id) == "captain";
    let transcript = if captain {
        merge_captain_transcript(&stored, &client)
    } else {
        extend_with_stored_prefix(&stored, &client)
    };
    live.saved_len
        .store(dirty_index(&stored, &transcript), Ordering::Relaxed);
    let prompt = last_user_text(&transcript);
    // Skills and MCP can take seconds to start. A member post that lands in
    // that time must not make the turn store this prompt a second time.
    let already = !prompt.is_empty()
        && (last_user_text(&stored) == prompt || (captain && waiting_prompt(&transcript).is_some()));
    (transcript, already)
}

pub(super) fn last_user_text(messages: &[Value]) -> String {
    messages
        .iter()
        .rev()
        .find(|message| message.get("role").and_then(Value::as_str) == Some("user"))
        .map(message_plain)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn message_plain(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| part.as_str())
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn stored_messages(data_dir: &Path, workspace: &str, id: &str) -> Vec<Value> {
    let dir = super::conv::conv_store_dir(data_dir, workspace);
    crate::store::with_conn(&dir, |conn| crate::store::get_conversation(conn, id))
        .map(|row| row.messages)
        .unwrap_or_default()
}

pub(super) fn compaction(
    state: twanagent_service::compact::Compaction,
) -> super::types::DevCompaction {
    super::types::DevCompaction {
        summary: state.summary,
        through: state.through,
    }
}

fn save(
    data_dir: &Path,
    workspace: &str,
    id: &str,
    messages: &[Value],
    from_index: usize,
    usage: Option<&super::types::DevChatUsage>,
) {
    let dir = super::conv::conv_store_dir(data_dir, workspace);
    // A prompt or a tool snapshot is not a finished reply. An empty stamp keeps
    // the clock already stored, so the sidebar does not jump until the turn ends.
    let saved = crate::store::with_conn(&dir, |conn| {
        crate::store::save_conversation_suffix_with_usage(conn, id, "", messages, from_index, usage)
    });
    // The sidebar index is not this table. Copy the saved row, including the
    // clock the store kept. The finish save is what moves that clock.
    if saved.is_ok() {
        index_saved_later(data_dir, workspace, id);
    }
}

/// The sidebar index can scan every chat. That work does not have to finish
/// before the model request starts, or between tool rounds.
pub(super) fn index_saved_later(data_dir: &Path, workspace: &str, id: &str) {
    let data_dir = data_dir.to_path_buf();
    let workspace = workspace.to_string();
    let id = id.to_string();
    std::thread::spawn(move || {
        let _ = super::conv::index_saved_conversation(&data_dir, &workspace, &id);
    });
}

fn emit_saved(
    app: &AppHandle,
    id: &str,
    messages: &[Value],
    from_index: usize,
    usage: Option<&super::types::DevChatUsage>,
    compaction: Option<&super::types::DevCompaction>,
) {
    let from_index = from_index.min(messages.len());
    let mut conversation = json!({
        "id": id,
        "messages": &messages[from_index..],
        "from_index": from_index,
    });
    if let Some(usage) = usage {
        conversation["context_usage"] = serde_json::to_value(usage).unwrap_or(Value::Null);
    }
    if let Some(compaction) = compaction {
        conversation["compaction"] = serde_json::to_value(compaction).unwrap_or(Value::Null);
    }
    emit(app, id, "saved", None, None, Some(conversation));
}

fn stopped(live: &LiveTurn) -> bool {
    stopped_flag(&live.cancel)
}

fn stopped_flag(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::Relaxed)
}

enum ProviderHold {
    Retry,
    Stopped,
    Pass,
}

/// A Grok outage ("service temporarily unavailable", "the model did not respond")
/// and the same class of provider failure. The turn keeps asking until it answers.
fn provider_outage(error: &str) -> bool {
    retryable_model_error(error) && twanagent_service::transient_provider_error(error)
}

fn wait_for_provider(cancel: &AtomicBool, attempt: u32) -> bool {
    let slice = std::time::Duration::from_millis(200);
    let mut left = twanagent_service::provider_retry_pause(attempt);
    while !left.is_zero() {
        if stopped_flag(cancel) {
            return false;
        }
        let step = if left < slice { left } else { slice };
        std::thread::sleep(step);
        left = left.saturating_sub(step);
    }
    !stopped_flag(cancel)
}

/// Pause and ask again. `Pass` means this error is not an outage.
fn hold_provider_outage(
    app: &AppHandle,
    id: &str,
    cancel: &AtomicBool,
    tries: &mut u32,
    error: &str,
) -> ProviderHold {
    if !provider_outage(error) {
        return ProviderHold::Pass;
    }
    emit(
        app,
        id,
        "status",
        Some(twanagent_service::provider_retry_status(
            tries.saturating_add(1),
        )),
        None,
        None,
    );
    let attempt = *tries;
    *tries = tries.saturating_add(1);
    if !wait_for_provider(cancel, attempt) {
        return ProviderHold::Stopped;
    }
    emit(app, id, "status", None, None, None);
    ProviderHold::Retry
}

fn normalize_permission(raw: &str) -> String {
    match raw.trim() {
        "approve-all" => "approve-all".into(),
        "read-only" => "read-only".into(),
        _ => "ask".into(),
    }
}

fn parse_args(raw: &str) -> serde_json::Map<String, Value> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn str_arg<'a>(args: &'a serde_json::Map<String, Value>, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

fn int_arg(args: &serde_json::Map<String, Value>, key: &str) -> Option<u32> {
    args.get(key).and_then(twanagent_service::parse_line_int)
}

fn round_is_empty(round: &Round) -> bool {
    round.error.is_none()
        && round.tool_calls.is_empty()
        && round.text.trim().is_empty()
        && round.reasoning.trim().is_empty()
}

/// Transport and provider failures.
/// An outage keeps the turn alive until the provider answers. Anything else here is tried once.
/// Context-length errors are not included: those fold the transcript instead.
fn retryable_model_error(error: &str) -> bool {
    if twanagent_service::compact::is_context_length_error(error) {
        return false;
    }
    let text = error.to_lowercase();
    if text.is_empty()
        || text.contains("stopped")
        || text.contains("signed in")
        || text.contains("401")
        || text.contains("api key")
        || text.contains("login expired")
    {
        return false;
    }
    text.contains("xai request failed")
        || twanagent_service::bare_status_error(error, "403")
        || text.contains("429")
        || text.contains("500")
        || text.contains("502")
        || text.contains("503")
        || text.contains("504")
        || text.contains("timed out")
        || text.contains("timeout")
        || text.contains("decoding response body")
        || text.contains("connection reset")
        || text.contains("broken pipe")
        || text.contains("model stream closed")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use super::*;

    struct RemoveTurn(String);

    impl Drop for RemoveTurn {
        fn drop(&mut self) {
            if let Ok(mut map) = turns().lock() {
                map.remove(&self.0);
            }
        }
    }

    fn parked_turn(shell: Vec<ShellWait>, plan: Vec<PlanWait>) -> Arc<LiveTurn> {
        Arc::new(LiveTurn {
            workspace: PathBuf::new(),
            started_at: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            shell: Mutex::new(shell),
            plan: Mutex::new(plan),
            children: Mutex::new(Vec::new()),
            child_streams: Mutex::new(Vec::new()),
            commands: Mutex::new(Vec::new()),
            service_tier: String::new(),
            provider_account: String::new(),
            saved_len: AtomicUsize::new(0),
        })
    }

    #[test]
    fn a_stale_shell_answer_does_not_approve_the_next_command() {
        let id = "stale-shell-answer".to_string();
        let _remove = RemoveTurn(id.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        turns().lock().unwrap().insert(
            id.clone(),
            parked_turn(
                vec![ShellWait {
                    command: "echo next".into(),
                    tx,
                }],
                Vec::new(),
            ),
        );
        let err = local_turn_shell(id.clone(), "echo old".into(), true).unwrap_err();
        assert!(err.to_string().contains("not waiting on that command"));
        assert!(rx.try_recv().is_err());
        local_turn_shell(id, "echo next".into(), false).unwrap();
        assert_eq!(rx.try_recv().unwrap(), false);
    }

    #[test]
    fn a_plan_answer_is_consumed_once() {
        let id = "plan-answer-once".to_string();
        let _remove = RemoveTurn(id.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        turns()
            .lock()
            .unwrap()
            .insert(id.clone(), parked_turn(Vec::new(), vec![PlanWait { tx }]));
        local_turn_plan(id.clone(), "approve".into(), None).unwrap();
        assert_eq!(rx.try_recv().unwrap().decision, "approve");
        let err = local_turn_plan(id, "approve".into(), None).unwrap_err();
        assert!(err.to_string().contains("not waiting on a plan"));
    }

    #[test]
    fn a_missing_tool_result_is_closed() {
        let mut messages = vec![json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{ "id": "call-1", "name": "read_file", "arguments": "{}" }]
        })];
        close_dangling(&mut messages);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["role"], "tool");
        assert_eq!(messages[1]["tool_call_id"], "call-1");
    }

    #[test]
    fn an_open_question_is_not_closed() {
        let mut messages = vec![json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [
                { "id": "ask-1", "name": "ask_user", "arguments": "{\"question\":\"Where?\"}" },
                { "id": "call-1", "name": "read_file", "arguments": "{}" }
            ]
        })];
        close_dangling(&mut messages);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["tool_call_id"], "call-1");
    }

    #[test]
    fn a_minimax_round_is_written_to_the_usage_database() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("billing");
        std::fs::create_dir_all(&workspace).unwrap();
        record_round_usage(
            dir.path(),
            workspace.to_str().unwrap(),
            "9d5099c0-f864-48d7-9754-e1a5aecd0ed0",
            "MiniMax-M3",
            Some(&crate::workspace::types::DevChatUsage {
                prompt_tokens: 1200,
                completion_tokens: 80,
                total_tokens: 1280,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
            }),
            Some(1500),
            true,
        );
        let rows = crate::usage::list_since(dir.path(), None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].model, "MiniMax-M3");
        assert_eq!(rows[0].prompt_tokens, 1200);
        assert_eq!(rows[0].completion_tokens, 80);
        assert_eq!(rows[0].workspace_name, "billing");
        assert_eq!(rows[0].duration_ms, Some(1500));
        record_round_usage(
            dir.path(),
            workspace.to_str().unwrap(),
            "c1",
            "MiniMax-M3",
            None,
            None,
            false,
        );
        assert_eq!(crate::usage::list_since(dir.path(), None).unwrap().len(), 1);
        assert!(crate::usage::analytics_rows(dir.path()).unwrap()[0].cache_known);
    }

    #[test]
    fn permission_defaults_to_ask() {
        assert_eq!(normalize_permission(""), "ask");
        assert_eq!(normalize_permission("approve-all"), "approve-all");
        assert_eq!(normalize_permission("nope"), "ask");
    }

    #[test]
    fn a_blank_round_is_empty_and_a_real_reply_is_not() {
        let mut round = Round {
            text: "  ".into(),
            reasoning: String::new(),
            tool_calls: Vec::new(),
            thinking: Vec::new(),
            reasoning_items: Vec::new(),
            content_blocks: Vec::new(),
            usage: None,
            cache_known: false,
            error: None,
            streamed_text: false,
            streamed_reasoning: false,
            duration_ms: None,
        };
        assert!(round_is_empty(&round));
        round.text = "done".into();
        assert!(!round_is_empty(&round));
        round.text.clear();
        round.reasoning = "looked".into();
        assert!(!round_is_empty(&round));
        round.reasoning.clear();
        round.tool_calls.push(DevToolCall {
            id: "1".into(),
            name: "read_file".into(),
            arguments: "{}".into(),
        });
        assert!(!round_is_empty(&round));
        round.tool_calls.clear();
        round.error = Some("xAI request failed: overloaded".into());
        assert!(!round_is_empty(&round));
    }

    #[test]
    fn empty_and_transport_failures_are_retried_once_but_auth_and_context_are_not() {
        assert!(retryable_model_error("xAI request failed: overloaded"));
        assert!(retryable_model_error("error decoding response body"));
        assert!(retryable_model_error("the model stream closed"));
        assert!(!retryable_model_error("Stopped."));
        assert!(!retryable_model_error(
            "Grok CLI login expired. Run grok login."
        ));
        assert!(!retryable_model_error("xAI rejected the API key."));
        assert!(!retryable_model_error(
            "This model's maximum context length was exceeded"
        ));
    }

    #[test]
    fn a_grok_outage_holds_the_turn_and_a_decode_error_does_not() {
        let grok = "xAI request failed: Service temporarily unavailable. The model did not respond to this request.";
        assert!(provider_outage(grok));
        assert!(provider_outage("xAI error 503: unavailable"));
        assert!(provider_outage("xAI error 403: "));
        assert!(provider_outage("xAI error 403:"));
        assert!(!provider_outage("xAI error 403: permission denied"));
        assert!(provider_outage("xAI request failed: error sending request"));
        assert!(!provider_outage("error decoding response body"));
        assert!(!provider_outage("Stopped."));
        assert!(!provider_outage("Grok CLI login expired. Run grok login."));
        assert!(!provider_outage("xAI rejected the API key."));
        assert_eq!(twanagent_service::provider_retry_pause(0).as_secs(), 2);
        assert_eq!(twanagent_service::provider_retry_pause(3).as_secs(), 16);
        assert_eq!(twanagent_service::provider_retry_pause(9).as_secs(), 30);
    }

    #[test]
    fn int_arg_reads_string_and_number_line_counts() {
        let args = parse_args(r#"{"offset":"10","limit":51}"#);
        assert_eq!(int_arg(&args, "offset"), Some(10));
        assert_eq!(int_arg(&args, "limit"), Some(51));
        assert_eq!(int_arg(&args, "missing"), None);
    }

    #[test]
    fn a_shorter_client_tail_keeps_the_stored_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("proj");
        std::fs::create_dir_all(&workspace).unwrap();
        let ws = workspace.to_str().unwrap();
        let row = crate::workspace::Conversation {
            id: "tail".into(),
            title: "Hello".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![
                json!({"role":"user","content":"one"}),
                json!({"role":"assistant","content":"two"}),
                json!({"role":"user","content":"three"}),
                json!({"role":"assistant","content":"four"}),
            ],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 0,
            effort: None,
            model: None,
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived: false,
            instructions: String::new(),
            parent_id: None,
            provider_account: None,
        };
        let store = crate::workspace::conv::conv_store_dir(dir.path(), ws);
        crate::store::with_conn(&store, |conn| crate::store::save_conversation(conn, &row))
            .unwrap();
        let stored = stored_messages(dir.path(), ws, "tail");
        assert_eq!(stored.len(), 4);
        let mut client = stored[stored.len() - 2..].to_vec();
        client.push(json!({"role":"user","content":"five"}));
        assert_eq!(dirty_index(&stored, &client), stored.len());
        let transcript = extend_with_stored_prefix(&stored, &client);
        assert_eq!(transcript.len(), stored.len() + 1);
        assert_eq!(transcript[0]["content"], "one");
        assert_eq!(transcript[2]["content"], "three");
        assert_eq!(dirty_index(&stored, &transcript), stored.len());
        let live = LiveTurn {
            workspace: workspace.clone(),
            started_at: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            shell: Mutex::new(Vec::new()),
            plan: Mutex::new(Vec::new()),
            children: Mutex::new(Vec::new()),
            child_streams: Mutex::new(Vec::new()),
            commands: Mutex::new(Vec::new()),
            service_tier: String::new(),
            provider_account: String::new(),
            saved_len: AtomicUsize::new(0),
        };
        let (prepared, already) = prepare_transcript(&live, dir.path(), ws, "tail", client);
        assert!(!already);
        let from = live.saved_len.load(Ordering::Relaxed);
        assert!(!already);
        assert_eq!(from, stored.len());
        assert_eq!(prepared.last().unwrap()["content"], "five");
        save(dir.path(), ws, "tail", &prepared, from, None);
        let loaded = stored_messages(dir.path(), ws, "tail");
        let clock =
            crate::store::with_conn(&store, |conn| crate::store::get_conversation(conn, "tail"))
                .unwrap()
                .updated_at;
        assert_eq!(clock, "2026-01-01T00:00:00Z");
        assert_eq!(loaded.len(), 5);
        assert_eq!(loaded[0]["content"], "one");
        assert_eq!(loaded[1]["content"], "two");
        assert_eq!(loaded[4]["content"], "five");
    }

    #[test]
    fn a_client_tail_with_image_urls_stays_one_copy_and_keeps_the_pictures() {
        let stored = vec![
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"two"}),
            json!({
                "role":"user",
                "content":"see",
                "images":[{"name":"a.png","path":"/a.png"}]
            }),
            json!({"role":"assistant","content":"four"}),
        ];
        let client = vec![
            json!({
                "role":"user",
                "content":"see",
                "images":[{
                    "name":"a.png",
                    "path":"/a.png",
                    "dataUrl":"data:image/png;base64,aaa",
                    "previewUrl":"blob:1"
                }]
            }),
            json!({"role":"assistant","content":"four"}),
            json!({"role":"user","content":"five"}),
        ];
        let transcript = extend_with_stored_prefix(&stored, &client);
        assert_eq!(transcript.len(), stored.len() + 1);
        assert_eq!(transcript[0]["content"], "one");
        assert_eq!(
            transcript[2]["images"][0]["dataUrl"],
            "data:image/png;base64,aaa"
        );
        assert_eq!(transcript.last().unwrap()["content"], "five");
        assert_eq!(dirty_index(&stored, &transcript), stored.len());
    }

    #[test]
    fn a_short_client_list_that_matches_neither_end_appends_only_the_new_row() {
        let stored = vec![
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"two"}),
            json!({"role":"user","content":"three"}),
            json!({"role":"assistant","content":"four"}),
        ];
        let client = vec![
            json!({"role":"user","content":"nope"}),
            json!({"role":"assistant","content":"nope"}),
            json!({"role":"user","content":"five"}),
        ];
        let transcript = extend_with_stored_prefix(&stored, &client);
        assert_eq!(transcript.len(), stored.len() + 1);
        assert_eq!(transcript[0]["content"], "one");
        assert_eq!(transcript[3]["content"], "four");
        assert_eq!(transcript[4]["content"], "five");

        let already = vec![
            json!({"role":"user","content":"nope"}),
            json!({"role":"assistant","content":"four"}),
        ];
        let kept = extend_with_stored_prefix(&stored, &already);
        assert_eq!(kept.len(), stored.len());
        assert_eq!(kept[0]["content"], "one");
        assert_eq!(kept[3]["content"], "four");
    }

    #[test]
    fn a_shorter_client_prefix_with_image_urls_does_not_drop_stored_rows() {
        let stored = vec![
            json!({
                "role":"user",
                "content":"see",
                "images":[{"name":"a.png","path":"/a.png"}]
            }),
            json!({"role":"assistant","content":"two"}),
            json!({"role":"user","content":"three"}),
            json!({"role":"assistant","content":"four"}),
        ];
        let client = vec![
            json!({
                "role":"user",
                "content":"see",
                "images":[{
                    "name":"a.png",
                    "path":"/a.png",
                    "dataUrl":"data:image/png;base64,aaa",
                    "previewUrl":"blob:1"
                }]
            }),
            json!({"role":"assistant","content":"two"}),
        ];
        let transcript = extend_with_stored_prefix(&stored, &client);
        assert_eq!(transcript.len(), stored.len());
        assert_eq!(transcript[0]["content"], "see");
        assert!(transcript[0]["images"][0].get("dataUrl").is_none());
        assert_eq!(transcript[3]["content"], "four");
    }

    #[test]
    fn an_equal_length_painted_tail_keeps_the_stored_prefix() {
        let mut stored: Vec<Value> = (0..49)
            .map(|i| {
                json!({
                    "role": if i % 2 == 0 { "user" } else { "assistant" },
                    "content": format!("m{i}"),
                })
            })
            .collect();
        stored[48]["images"] = json!([{"name":"a.png","path":"/a.png"}]);
        let mut client = stored[stored.len() - 48..].to_vec();
        client[47]["images"][0]["dataUrl"] = json!("data:image/png;base64,aaa");
        client[47]["images"][0]["previewUrl"] = json!("blob:1");
        client.push(json!({"role":"user","content":"new prompt"}));
        assert_eq!(client.len(), 49);
        assert_eq!(stored.len(), 49);
        assert_ne!(client[0]["content"], stored[0]["content"]);

        let transcript = extend_with_stored_prefix(&stored, &client);
        assert_eq!(transcript.len(), 50);
        assert_eq!(transcript[0]["content"], "m0");
        assert_eq!(
            transcript[48]["images"][0]["dataUrl"],
            "data:image/png;base64,aaa"
        );
        assert_eq!(transcript.last().unwrap()["content"], "new prompt");
        assert_eq!(dirty_index(&stored, &transcript), stored.len());

        let mut longer = client.clone();
        longer.push(json!({
            "role": "tool",
            "tool_call_id": "call-1",
            "content": "Error: the command did not finish."
        }));
        assert_eq!(longer.len(), stored.len() + 1);
        let restored = extend_with_stored_prefix(&stored, &longer);
        assert_eq!(restored.len(), 51);
        assert_eq!(restored[0]["content"], "m0");
        assert_eq!(
            restored[48]["images"][0]["dataUrl"],
            "data:image/png;base64,aaa"
        );
        assert_eq!(restored[49]["content"], "new prompt");
        assert_eq!(restored[50]["role"], "tool");
        assert_eq!(dirty_index(&stored, &restored), stored.len());

        let mut unrelated = vec![json!({"role":"user","content":"nope"}); 48];
        unrelated.push(json!({"role":"user","content":"fresh"}));
        assert_eq!(unrelated.len(), stored.len());
        let kept = extend_with_stored_prefix(&stored, &unrelated);
        assert_eq!(kept[0]["content"], "m0");
        assert_eq!(kept[48]["content"], "m48");
        assert_eq!(kept.last().unwrap()["content"], "fresh");
        assert_eq!(dirty_index(&stored, &kept), stored.len());
    }

    #[test]
    fn a_restamped_window_copy_does_not_repeat_or_move_member_posts() {
        let loaded = |mut row: Value| {
            for key in ["author_kind", "author_name", "author_id"] {
                if row.get(key).is_none() {
                    row[key] = json!("");
                }
            }
            row
        };
        let asked = json!({"role":"user","content":"three","finishedAt":"2027-01-01T10:00:00.000Z"});
        let call = json!({"role":"assistant","content":"","model":"m",
            "tool_calls":[{"id":"c1","name":"assign","arguments":"{}"}]});
        let result = json!({"role":"tool","tool_call_id":"c1","content":"Scout started."});
        let post = json!({"role":"assistant","content":"Working.","author_kind":"teammate",
            "author_name":"Scout","author_id":"m1","finishedAt":"2027-01-01T10:00:05Z"});
        let stored: Vec<Value> = [
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"two","model":"m"}),
            asked.clone(),
            call.clone(),
            result.clone(),
            post.clone(),
            json!({"role":"assistant","content":"On it.","model":"m","finishedAt":"2027-01-01T10:00:06Z"}),
        ]
        .into_iter()
        .map(loaded)
        .collect();
        // The window's copy of the turn it ran has no empty authors and its own stamps.
        let mut stamped = post;
        stamped["model"] = json!("m");
        let next = json!({"role":"user","content":"four","finishedAt":"2027-01-01T10:01:00.000Z"});
        let mut client = stored[..2].to_vec();
        client.extend([
            asked,
            call,
            result,
            stamped,
            json!({"role":"assistant","content":"On it.","model":"m","durationMs":9000,
                "finishedAt":"2027-01-01T10:00:06.100Z"}),
            next.clone(),
        ]);
        let mut want = stored.clone();
        want.push(next);
        let merged = merge_captain_transcript(&stored, &client);
        assert_eq!(merged, want);
        assert_eq!(dirty_index(&stored, &merged), stored.len());
        // Only the last turns were on screen.
        assert_eq!(merge_captain_transcript(&stored, &client[3..]), want);
    }

    #[test]
    fn a_captain_prompt_is_stored_once_beside_member_posts() {
        let post = json!({"role":"assistant","content":"Done.","author_kind":"teammate","author_id":"m1"});
        let first = json!({"role":"user","content":"yes","finishedAt":"2027-01-01T10:00:00.000Z"});
        let again = json!({"role":"user","content":"yes","finishedAt":"2027-01-01T10:05:00.000Z"});
        let stored = vec![first.clone(), post.clone()];
        assert_eq!(merge_captain_transcript(&stored, std::slice::from_ref(&first)), stored);
        assert_eq!(merge_captain_transcript(&stored, &[]), stored);
        assert_eq!(merge_captain_transcript(&[], std::slice::from_ref(&first)), vec![first.clone()]);
        let merged = merge_captain_transcript(&stored, &[first.clone(), again.clone()]);
        assert_eq!(merged, vec![first, post.clone(), again.clone()]);
        assert_eq!(waiting_prompt(&[again.clone(), post.clone()]), Some(&again));
        assert_eq!(waiting_prompt(&[again, json!({"role":"assistant","content":"ok"}), post]), None);
    }
}
