use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tauri::{AppHandle, Emitter, State};

#[cfg(test)]
pub(crate) use super::tool_schema::{tools_json, tools_json_for};
use super::types::{DevChatEvent, DevChatUsage};
use crate::error::{Error, Result};
use crate::grok_cli;
use crate::state::AppState;

fn http_client() -> &'static reqwest::Client {
    crate::model_providers::runner::http_client()
}

/// Parallel subagents each open their own chat stream. The Grok CLI proxy answers
/// that burst with an empty 403, which used to kill every child but one.
const XAI_IN_FLIGHT: usize = 2;
/// An accepted stream gives its burst slot back after this long. Two slow or
/// runaway rounds used to hold every other chat in the queue for many minutes.
const XAI_SLOT_HOLD: Duration = Duration::from_secs(15);
/// Ceiling on open Grok streams, counting those that gave their burst slot back.
const XAI_OPEN_STREAMS: usize = 8;

pub(crate) const WAITING_STATUS: &str = "Waiting for the model";
pub(crate) const QUEUED_STATUS: &str = "Queued behind other Grok chats";

fn xai_slots() -> &'static tokio::sync::Semaphore {
    static SLOTS: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    SLOTS.get_or_init(|| tokio::sync::Semaphore::new(XAI_IN_FLIGHT))
}

fn xai_open() -> &'static tokio::sync::Semaphore {
    static OPEN: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    OPEN.get_or_init(|| tokio::sync::Semaphore::new(XAI_OPEN_STREAMS))
}

/// Wait for a chat slot. Stop during the wait must not sit until some other stream ends.
/// The same acquire stays pending, so chats are served in the order they arrived.
async fn xai_permit(
    slots: &'static tokio::sync::Semaphore,
    cancel: &AtomicBool,
    on_wait: &mut impl FnMut(),
) -> Result<tokio::sync::SemaphorePermit<'static>> {
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Other("Stopped.".into()));
    }
    if let Ok(permit) = slots.try_acquire() {
        return Ok(permit);
    }
    on_wait();
    match crate::model_providers::runner::until_stopped(cancel, slots.acquire()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(Error::Other("xAI request failed: cancelled".into())),
        Err(()) => Err(Error::Other("Stopped.".into())),
    }
}

/// Run a stream and give `slot` back after `hold`, or when the stream ends.
async fn hold_briefly<T>(
    slot: tokio::sync::SemaphorePermit<'static>,
    hold: Duration,
    stream: impl std::future::Future<Output = T>,
) -> T {
    tokio::pin!(stream);
    tokio::select! {
        biased;
        result = &mut stream => return result,
        _ = tokio::time::sleep(hold) => drop(slot),
    }
    stream.await
}

pub(crate) fn streams() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static STREAMS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Register the flag this round's request will read.
pub(crate) fn claim_stream_flag(
    map: &mut HashMap<String, Arc<AtomicBool>>,
    id: &str,
    cancel: Arc<AtomicBool>,
) -> Arc<AtomicBool> {
    // Insert this round's flag. Cloning the one already in the map reuses a
    // cancelled previous round, so the new request is born stopped.
    map.insert(id.to_string(), Arc::clone(&cancel));
    cancel
}

/// Drop this call's registration when the round finishes.
/// A newer round may have replaced the flag; leave that one in place.
pub(crate) fn release_stream_flag(
    map: &mut HashMap<String, Arc<AtomicBool>>,
    id: &str,
    flag: &Arc<AtomicBool>,
) {
    if map
        .get(id)
        .is_some_and(|current| Arc::ptr_eq(current, flag))
    {
        map.remove(id);
    }
}

fn extra_tool_slot() -> &'static Mutex<HashMap<String, Vec<serde_json::Value>>> {
    static EXTRA: OnceLock<Mutex<HashMap<String, Vec<serde_json::Value>>>> = OnceLock::new();
    EXTRA.get_or_init(|| Mutex::new(HashMap::new()))
}

fn take_extra_tools(stream_id: &str) -> Vec<serde_json::Value> {
    extra_tool_slot()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(stream_id))
        .unwrap_or_default()
}

fn scope_slot() -> &'static Mutex<HashMap<String, crate::anthropic::code::Scope>> {
    static SCOPES: OnceLock<Mutex<HashMap<String, crate::anthropic::code::Scope>>> = OnceLock::new();
    SCOPES.get_or_init(|| Mutex::new(HashMap::new()))
}

const NO_TOOLS_KEY: &str = "no_tools";

/// Marks a round that only writes text.
pub(crate) fn no_tools_marker() -> serde_json::Value {
    serde_json::json!({ NO_TOOLS_KEY: true })
}

/// Some providers refuse an empty tool list.
pub(crate) fn drop_empty_tools(body: &mut serde_json::Value) {
    let empty = body.get("tools").and_then(|tools| tools.as_array()).is_some_and(Vec::is_empty);
    if let Some(fields) = body.as_object_mut().filter(|_| empty) {
        fields.remove("tools");
        fields.remove("tool_choice");
    }
}

pub(crate) fn merge_tools(base: serde_json::Value, extra: &[serde_json::Value]) -> serde_json::Value {
    if extra.iter().any(|tool| tool.get(NO_TOOLS_KEY).is_some()) {
        return serde_json::Value::Array(Vec::new());
    }
    let mut tools = base.as_array().cloned().unwrap_or_default();
    for tool in extra {
        let name = tool
            .get("function")
            .and_then(|row| row.get("name"))
            .and_then(|name| name.as_str())
            .unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let exists = tools.iter().any(|row| {
            row.get("function")
                .and_then(|item| item.get("name"))
                .and_then(|item| item.as_str())
                == Some(name)
        });
        if !exists {
            tools.push(tool.clone());
        }
    }
    super::local_turn::credentials::extend_run_command(&mut tools, extra);
    super::tool_schema::without_captain_denied(&mut tools, extra);
    super::tool_schema::without_subagent_denied(&mut tools, extra);
    serde_json::Value::Array(tools)
}

/// One model round collected inside this process. The local turn loop reads this
/// instead of the webview, so a reload does not drop the round.
pub struct CollectedRound {
    pub text: String,
    pub reasoning: String,
    pub tool_calls: Vec<super::types::DevToolCall>,
    pub thinking: Vec<crate::model_providers::ThinkingBlock>,
    pub reasoning_items: Vec<serde_json::Value>,
    /// Claude's reply in arrival order. Empty for other providers.
    pub content_blocks: Vec<serde_json::Value>,
    pub usage: Option<DevChatUsage>,
    pub error: Option<String>,
}

pub struct RoundProgress {
    pub kind: &'static str,
    pub text: String,
}

struct RoundSlot {
    tx: std::sync::mpsc::Sender<DevChatEvent>,
}

fn round_slots() -> &'static Mutex<HashMap<String, RoundSlot>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, RoundSlot>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Tells the local turn that the provider reported cache usage, even if it was zero.
pub(crate) const CACHE_KNOWN: &str = "cache-known";

pub(crate) fn publish_round_event(event: &DevChatEvent) {
    publish_round(event);
}

/// One small piece of a coalesced delta. The page appends these while the round is open.
pub(crate) fn note_round_piece(stream_id: &str, kind: &str, text: &str) {
    if text.is_empty() {
        return;
    }
    publish_round(&DevChatEvent {
        stream_id: stream_id.to_string(),
        kind: kind.to_string(),
        text: Some(text.to_string()),
        tool_calls: None,
        usage: None,
        thinking: None,
        reasoning_items: None,
        content_blocks: None,
        conversation: None,
        epoch: 0,
    });
}

fn publish_round(event: &DevChatEvent) {
    let Ok(map) = round_slots().lock() else {
        return;
    };
    if let Some(slot) = map.get(&event.stream_id) {
        let _ = slot.tx.send(event.clone());
    }
}

/// Run one model round and return when it finishes. Events are still emitted for a page
/// that is listening, and also queued for the turn that started this stream.
///
/// `stream_id` is the id Stop already knows. Replacing it with a fresh one leaves the
/// button flipping a flag the HTTP request never reads, so the first click does nothing
/// until the round happens to end.
pub async fn collect_chat_round(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: String,
    messages: serde_json::Value,
    model: Option<String>,
    effort: Option<String>,
    context_window: Option<u64>,
    journey_id: Option<String>,
    cancel: Arc<AtomicBool>,
    extra_tools: Vec<serde_json::Value>,
    service_tier: Option<String>,
    provider_account: Option<String>,
    scope: crate::anthropic::code::Scope,
    on_progress: impl Fn(RoundProgress) + Send + 'static,
) -> Result<CollectedRound> {
    let stream_id = {
        let trimmed = stream_id.trim();
        if trimmed.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            trimmed.to_string()
        }
    };
    let (tx, rx) = std::sync::mpsc::channel();
    if let Ok(mut map) = round_slots().lock() {
        map.insert(stream_id.clone(), RoundSlot { tx });
    }
    // Register this round's flag before the request. Stop must see that same Arc.
    // Reusing a previous round's flag would start this request already cancelled.
    let stop = RoundStop::new(cancel);
    if let Ok(mut map) = streams().lock() {
        claim_stream_flag(&mut map, &stream_id, stop.stream.clone());
    }
    if let Ok(mut map) = extra_tool_slot().lock() {
        map.insert(stream_id.clone(), extra_tools);
    }
    if let Ok(mut map) = scope_slot().lock() {
        map.insert(stream_id.clone(), scope);
    }
    let started = chat_start(
        app,
        state,
        stream_id.clone(),
        messages,
        model,
        effort,
        context_window,
        journey_id,
        service_tier,
        provider_account,
    )
    .await;
    if let Err(err) = started {
        if let Ok(mut map) = round_slots().lock() {
            map.remove(&stream_id);
        }
        if let Ok(mut map) = streams().lock() {
            release_stream_flag(&mut map, &stream_id, &stop.stream);
        }
        return Err(err);
    }
    let stream_id_for_wait = stream_id.clone();
    let round =
        tokio::task::spawn_blocking(move || wait_round(&stream_id_for_wait, rx, &stop, on_progress))
            .await
            .map_err(|err| Error::Other(format!("model round failed: {err}")))?;
    if let Ok(mut map) = round_slots().lock() {
        map.remove(&stream_id);
    }
    Ok(round)
}

/// How long a silent request may sit, before or after its headers. The hosted
/// runner and the Grok CLI use the same ten minutes.
const ROUND_IDLE: Duration = Duration::from_secs(600);
/// Backstop for a stream that keeps sending bytes and never finishes.
const ROUND_LIMIT: Duration = Duration::from_secs(30 * 60);

/// The request reads its own flag, so a timeout can end it without stopping the turn.
struct RoundStop {
    turn: Arc<AtomicBool>,
    stream: Arc<AtomicBool>,
    watch: tokio::task::JoinHandle<()>,
}

impl RoundStop {
    fn new(turn: Arc<AtomicBool>) -> Self {
        let stream = Arc::new(AtomicBool::new(turn.load(Ordering::Relaxed)));
        let (from, to) = (turn.clone(), stream.clone());
        let watch = tokio::spawn(async move {
            while !from.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            to.store(true, Ordering::Relaxed);
        });
        Self { turn, stream, watch }
    }
}

impl Drop for RoundStop {
    fn drop(&mut self) {
        self.watch.abort();
    }
}

/// The failure for a round that ran too long. Worded so it is not retried forever.
fn round_overdue(idle: Duration, total: Duration) -> Option<String> {
    if idle > ROUND_IDLE {
        Some(format!(
            "the model stream timed out. Nothing arrived for {} minutes.",
            ROUND_IDLE.as_secs() / 60
        ))
    } else if total > ROUND_LIMIT {
        Some(format!(
            "the model stream timed out. This step ran longer than {} minutes.",
            ROUND_LIMIT.as_secs() / 60
        ))
    } else {
        None
    }
}

fn wait_round(
    stream_id: &str,
    rx: std::sync::mpsc::Receiver<DevChatEvent>,
    stop: &RoundStop,
    on_progress: impl Fn(RoundProgress),
) -> CollectedRound {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_calls = Vec::new();
    let mut thinking = Vec::new();
    let mut reasoning_items = Vec::new();
    let mut content_blocks = Vec::new();
    let mut usage = None;
    let started = std::time::Instant::now();
    let mut sent = started;
    let mut last = started;
    let mut queued = false;
    loop {
        // Time in the queue is waiting on other chats, not on the model.
        if queued {
            sent = std::time::Instant::now();
            last = sent;
        }
        if let Some(message) = round_overdue(last.elapsed(), sent.elapsed()) {
            stop.stream.store(true, Ordering::Relaxed);
            return CollectedRound {
                text,
                reasoning,
                tool_calls,
                thinking,
                reasoning_items,
                content_blocks,
                usage,
                error: Some(message),
            };
        }
        let event = match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(event) => event,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let stopped = stop.turn.load(Ordering::Relaxed)
                    || stop.stream.load(Ordering::Relaxed)
                    || streams()
                    .lock()
                    .ok()
                    .and_then(|map| map.get(stream_id).map(|flag| flag.load(Ordering::Relaxed)))
                    .unwrap_or(false);
                if stopped {
                    return CollectedRound {
                        text,
                        reasoning,
                        tool_calls,
                        thinking,
                        reasoning_items,
                        content_blocks,
                        usage,
                        error: Some("Stopped.".into()),
                    };
                }
                let gone = streams()
                    .lock()
                    .ok()
                    .is_some_and(|map| !map.contains_key(stream_id));
                if gone && started.elapsed() > Duration::from_millis(500) {
                    return CollectedRound {
                        text,
                        reasoning,
                        tool_calls,
                        thinking,
                        reasoning_items,
                        content_blocks,
                        usage,
                        error: Some("the model stream closed".into()),
                    };
                }
                continue;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return CollectedRound {
                    text,
                    reasoning,
                    tool_calls,
                    thinking,
                    reasoning_items,
                    content_blocks,
                    usage,
                    error: Some("the model stream closed".into()),
                };
            }
        };
        last = std::time::Instant::now();
        match event.kind.as_str() {
            "status" => {
                if let Some(label) = event.text {
                    queued = label == QUEUED_STATUS;
                    on_progress(RoundProgress {
                        kind: "status",
                        text: label,
                    });
                }
            }
            "delta" => {
                if let Some(chunk) = event.text.clone() {
                    text.push_str(&chunk);
                    on_progress(RoundProgress {
                        kind: "delta",
                        text: chunk,
                    });
                }
            }
            "reasoning" => {
                if let Some(chunk) = event.text.clone() {
                    reasoning.push_str(&chunk);
                    on_progress(RoundProgress {
                        kind: "reasoning",
                        text: chunk,
                    });
                }
            }
            "usage" => usage = event.usage.or(usage),
            CACHE_KNOWN => on_progress(RoundProgress { kind: CACHE_KNOWN, text: String::new() }),
            "done" => {
                if let Some(calls) = event.tool_calls {
                    tool_calls = calls;
                }
                if let Some(blocks) = event.thinking {
                    thinking = blocks;
                }
                if let Some(items) = event.reasoning_items {
                    reasoning_items = items;
                }
                if let Some(blocks) = event.content_blocks {
                    content_blocks = blocks;
                }
                if let Some(next) = event.usage {
                    usage = Some(next);
                }
                if let Some(tail) = event.text.filter(|value| !value.is_empty()) {
                    // The page only hears deltas. The final message can hold the
                    // ending those deltas never sent, so it has to be sent as one too.
                    on_progress(RoundProgress {
                        kind: "delta",
                        text: tail.clone(),
                    });
                    text.push_str(&tail);
                }
                return CollectedRound {
                    text,
                    reasoning,
                    tool_calls,
                    thinking,
                    reasoning_items,
                    content_blocks,
                    usage,
                    error: None,
                };
            }
            "error" => {
                return CollectedRound {
                    text,
                    reasoning,
                    tool_calls,
                    thinking,
                    reasoning_items,
                    content_blocks,
                    usage,
                    error: Some(event.text.unwrap_or_else(|| "xAI request failed.".into())),
                };
            }
            _ => {}
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn web_search(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: String,
    arguments: String,
) -> Result<String> {
    let data_dir = state.data_dir.clone();
    let cancel = AtomicBool::new(false);
    crate::web_search::search(&app, &data_dir, &stream_id, &arguments, &cancel).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn chat_cancel(stream_id: String) {
    if let Ok(map) = streams().lock() {
        if let Some(existing) = map.get(&stream_id) {
            existing.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn chat_start(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: String,
    messages: serde_json::Value,
    model: Option<String>,
    effort: Option<String>,
    context_window: Option<u64>,
    journey_id: Option<String>,
    service_tier: Option<String>,
    provider_account: Option<String>,
) -> Result<()> {
    let extra_tools = take_extra_tools(&stream_id);
    let scope = scope_slot().lock().ok().and_then(|mut map| map.remove(&stream_id));
    let model = model
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| twanagent_service::xai::DEFAULT_MODEL.into());
    let provider = crate::model_providers::registry::find(&model);
    let stored_account = provider_account.as_deref();
    let auth = if provider == crate::model_providers::registry::ProviderId::Xai {
        let Some(auth) = grok_cli::resolve_auth_for_chat(&state.data_dir, stored_account) else {
            return Err(Error::Other(
                crate::model_providers::registry::sign_in_error(provider).into(),
            ));
        };
        Some(auth)
    } else {
        None
    };
    let mut claude_code = None;
    let anthropic_auth = if provider == crate::model_providers::registry::ProviderId::Anthropic {
        let auth = crate::anthropic::resolve_claude_for_chat_fresh(
            &state.data_dir,
            crate::model_providers::accounts::login_id(
                stored_account,
                crate::model_providers::accounts::ANTHROPIC,
            )
            .as_deref(),
        )
        .await;
        // Without a key, a Claude subscription runs through Claude Code itself.
        if auth.is_none() {
            claude_code = crate::anthropic::code::signed_in().await;
            if claude_code.is_none() {
                return Err(Error::Other(
                    crate::model_providers::registry::sign_in_error(provider).into(),
                ));
            }
        }
        auth
    } else {
        None
    };
    let minimax_auth = if provider == crate::model_providers::registry::ProviderId::Minimax {
        let Some(auth) =
            crate::minimax::resolve_minimax_auth_for_chat(&state.data_dir, stored_account).await
        else {
            return Err(Error::Other(
                crate::model_providers::registry::sign_in_error(provider).into(),
            ));
        };
        Some(auth)
    } else {
        None
    };
    let openai_auth = if provider == crate::model_providers::registry::ProviderId::OpenAi {
        let Some(auth) =
            crate::openai::resolve_openai_auth_for_chat(&state.data_dir, stored_account)
        else {
            return Err(Error::Other(
                crate::model_providers::registry::sign_in_error(provider).into(),
            ));
        };
        Some(auth)
    } else {
        None
    };
    let deepseek_auth = if provider == crate::model_providers::registry::ProviderId::DeepSeek {
        let Some(auth) =
            crate::deepseek::resolve_deepseek_auth_for_chat(&state.data_dir, stored_account)
        else {
            return Err(Error::Other(
                crate::model_providers::registry::sign_in_error(provider).into(),
            ));
        };
        Some(auth)
    } else {
        None
    };
    let effort = effort.filter(|s| !s.trim().is_empty());
    let service_tier = service_tier.filter(|s| !s.trim().is_empty());
    let context_window = context_window.filter(|n| *n > 0);
    let pdf_documents = provider == crate::model_providers::registry::ProviderId::Anthropic;
    let data_dir = state.data_dir.clone();
    let messages = crate::state::run_blocking(move || {
        Ok(crate::attachment::expand_messages(
            &data_dir,
            messages,
            pdf_documents,
        ))
    })
    .await?;
    // A local turn already registered this stream's cancel flag. Keep that one so Stop
    // reaches the request. A page-started chat has no flag yet.
    let cancel = streams()
        .lock()
        .ok()
        .and_then(|map| map.get(&stream_id).cloned())
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    if let Ok(mut map) = streams().lock() {
        claim_stream_flag(&mut map, &stream_id, cancel.clone());
    }
    let release_flag = Arc::clone(&cancel);
    let app2 = app.clone();
    let sid = stream_id.clone();
    tauri::async_runtime::spawn(async move {
        let include_journey = journey_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        let result = if let Some(bin) = claude_code {
            let tools = merge_tools(
                super::tool_schema::tools_json_for(
                    include_journey,
                    crate::model_providers::registry::plan_mode(provider),
                ),
                &extra_tools,
            );
            let scope = scope.unwrap_or_else(|| crate::anthropic::code::Scope::once(cancel.clone()));
            crate::anthropic::code::stream(
                &app2,
                &sid,
                bin,
                scope,
                &messages,
                &model,
                effort.as_deref(),
                &tools,
                &cancel,
            )
            .await
        } else if provider == crate::model_providers::registry::ProviderId::Anthropic {
            stream_anthropic(
                &app2,
                &sid,
                anthropic_auth.as_ref().expect("claude auth"),
                messages,
                model,
                effort,
                include_journey,
                cancel,
                extra_tools.clone(),
            )
            .await
        } else if provider == crate::model_providers::registry::ProviderId::Minimax {
            stream_minimax(
                &app2,
                &sid,
                minimax_auth.as_ref().expect("minimax auth"),
                messages,
                model,
                include_journey,
                cancel,
                extra_tools.clone(),
            )
            .await
        } else if provider == crate::model_providers::registry::ProviderId::OpenAi {
            let tools = merge_tools(
                super::tool_schema::tools_json_for(
                    include_journey,
                    crate::model_providers::registry::plan_mode(
                        crate::model_providers::registry::ProviderId::OpenAi,
                    ),
                ),
                &extra_tools,
            );
            let token = openai_auth.expect("openai auth");
            crate::openai::stream(
                &app2,
                &sid,
                &token,
                messages,
                &model,
                effort.as_deref(),
                &tools,
                cancel,
                service_tier.as_deref(),
            )
            .await
        } else if provider == crate::model_providers::registry::ProviderId::DeepSeek {
            let tools = merge_tools(
                super::tool_schema::tools_json_for(
                    include_journey,
                    crate::model_providers::registry::plan_mode(
                        crate::model_providers::registry::ProviderId::DeepSeek,
                    ),
                ),
                &extra_tools,
            );
            let token = deepseek_auth.expect("deepseek auth");
            crate::deepseek::stream(
                &app2,
                &sid,
                &token,
                messages,
                &model,
                effort.as_deref(),
                &tools,
                cancel,
            )
            .await
        } else {
            stream_chat(
                &app2,
                &sid,
                auth.as_ref().expect("xai auth"),
                messages,
                model,
                effort,
                context_window,
                include_journey,
                cancel,
                extra_tools,
            )
            .await
        };
        if let Err(e) = result {
            let event = DevChatEvent {
                stream_id: sid.clone(),
                kind: "error".into(),
                text: Some(e.to_string()),
                tool_calls: None,
                usage: None,
                thinking: None,
                reasoning_items: None,
                content_blocks: None,
                conversation: None,
                epoch: 0,
            };
            publish_round(&event);
            let _ = app2.emit("dev-chat", event);
        }
        if let Ok(mut map) = streams().lock() {
            release_stream_flag(&mut map, &stream_id, &release_flag);
        }
    });
    Ok(())
}

async fn stream_anthropic(
    app: &AppHandle,
    stream_id: &str,
    auth: &crate::anthropic::ClaudeAuth,
    messages: serde_json::Value,
    model: String,
    effort: Option<String>,
    include_journey: bool,
    cancel: Arc<AtomicBool>,
    extra_tools: Vec<serde_json::Value>,
) -> Result<()> {
    let body = crate::anthropic::to_messages_body(
        &messages,
        &model,
        effort.as_deref(),
        &merge_tools(
            super::tool_schema::tools_json_for(
                include_journey,
                crate::model_providers::registry::plan_mode(
                    crate::model_providers::registry::ProviderId::Anthropic,
                ),
            ),
            &extra_tools,
        ),
    );
    let mut req = http_client()
        .post(crate::anthropic::MESSAGES_URL)
        .header("anthropic-version", crate::anthropic::ANTHROPIC_VERSION);
    req = if auth.via_cli {
        req.bearer_auth(&auth.token)
            .header("anthropic-beta", crate::anthropic::OAUTH_BETA)
    } else {
        req.header("x-api-key", &auth.token)
    };
    let resp = match crate::model_providers::runner::until_stopped(
        &cancel,
        req.header("content-type", "application/json")
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .json(&body)
            .send(),
    )
    .await
    {
        Err(()) => return Err(Error::Other("Stopped.".into())),
        Ok(Err(e)) => return Err(Error::Other(format!("Anthropic request failed: {e}"))),
        Ok(Ok(resp)) => resp,
    };
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(Error::Other(crate::anthropic::http_error_message(
            status.as_u16(),
            &text,
        )));
    }
    crate::model_providers::runner::consume_sse(
        app,
        stream_id,
        resp,
        cancel,
        |data| crate::anthropic::parse_sse_data(data).into_iter().collect(),
        |_| None,
    )
    .await
}

async fn stream_minimax(
    app: &AppHandle,
    stream_id: &str,
    auth: &crate::minimax::MinimaxAuth,
    messages: serde_json::Value,
    model: String,
    include_journey: bool,
    cancel: Arc<AtomicBool>,
    extra_tools: Vec<serde_json::Value>,
) -> Result<()> {
    let body = crate::minimax::to_minimax_body(
        &messages,
        &model,
        &merge_tools(
            super::tool_schema::tools_json_for(
                include_journey,
                crate::model_providers::registry::plan_mode(
                    crate::model_providers::registry::ProviderId::Minimax,
                ),
            ),
            &extra_tools,
        ),
    );
    let resp = match crate::model_providers::runner::until_stopped(
        &cancel,
        http_client()
            .post(crate::minimax::messages_url(&auth.base_url))
            .header("x-api-key", &auth.token)
            .header("content-type", "application/json")
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .json(&body)
            .send(),
    )
    .await
    {
        Err(()) => return Err(Error::Other("Stopped.".into())),
        Ok(Err(e)) => return Err(Error::Other(format!("MiniMax request failed: {e}"))),
        Ok(Ok(resp)) => resp,
    };
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(Error::Other(crate::minimax::http_error_message(
            status.as_u16(),
            &text,
        )));
    }
    crate::model_providers::runner::consume_sse(
        app,
        stream_id,
        resp,
        cancel,
        |data| crate::anthropic::parse_sse_data(data).into_iter().collect(),
        |_| None,
    )
    .await
}

async fn stream_chat(
    app: &AppHandle,
    stream_id: &str,
    auth: &grok_cli::GrokAuth,
    messages: serde_json::Value,
    model: String,
    effort: Option<String>,
    context_window: Option<u64>,
    include_journey: bool,
    cancel: Arc<AtomicBool>,
    extra_tools: Vec<serde_json::Value>,
) -> Result<()> {
    let mut body = twanagent_service::xai::chat_body(
        &model,
        effort.as_deref(),
        &messages,
        &merge_tools(
            super::tool_schema::tools_json(include_journey),
            &extra_tools,
        ),
    );
    drop_empty_tools(&mut body);
    // SSE breaks when the body is gzip-decoded mid-stream: reqwest then reports
    // "error decoding response body" and the turn stops after the last tool.
    let mut req = http_client()
        .post(grok_cli::endpoint(auth.via_cli))
        .bearer_auth(&auth.token)
        .header("content-type", "application/json")
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .header("x-grok-conv-id", stream_id);
    if auth.via_cli {
        if let Some(tokens) = grok_cli::context_window_header_value(context_window) {
            req = req.header("x-grok-context-window", tokens);
        }
        let headers = grok_cli::cli_proxy_headers(&grok_cli::cached_cli_version());
        req = req
            .header("x-grok-client-version", headers.client_version)
            .header("X-XAI-Token-Auth", headers.token_auth)
            .header("x-grok-client-identifier", headers.client_identifier)
            .header(reqwest::header::USER_AGENT, headers.user_agent)
            .header("x-grok-model-override", &model);
    }
    let mut queued = false;
    let mut on_wait = || {
        if !queued {
            queued = true;
            note_round_piece(stream_id, "status", QUEUED_STATUS);
        }
    };
    let _open = xai_permit(xai_open(), &cancel, &mut on_wait).await?;
    let permit = xai_permit(xai_slots(), &cancel, &mut on_wait).await?;
    if queued {
        note_round_piece(stream_id, "status", WAITING_STATUS);
    }
    let resp = loop {
        let Some(attempt) = req.try_clone() else {
            return Err(Error::Other("xAI request failed: could not build it".into()));
        };
        let resp = match crate::model_providers::runner::until_stopped(
            &cancel,
            attempt.json(&body).send(),
        )
        .await
        {
            Err(()) => return Err(Error::Other("Stopped.".into())),
            Ok(Err(e)) => return Err(Error::Other(format!("xAI request failed: {e}"))),
            Ok(Ok(resp)) => resp,
        };
        if resp.status().is_success() {
            break resp;
        }
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let msg = if status.as_u16() == 401 && auth.via_cli {
            "Grok CLI login expired. Run grok login, or add an API key in Settings.".to_string()
        } else {
            twanagent_service::xai::http_error_message(status.as_u16(), &text)
        };
        if !twanagent_service::xai::drop_refused_cap(&mut body, status.as_u16(), &text) {
            return Err(Error::Other(msg));
        }
    };
    let fallback = Arc::new(Mutex::new(XaiFallback::default()));
    let parse_slot = fallback.clone();
    let stop_slot = fallback.clone();
    let stream = crate::model_providers::runner::consume_sse(
        app,
        stream_id,
        resp,
        cancel,
        move |data| parse_xai_data(data, &parse_slot),
        move |session| {
            let held = stop_slot
                .lock()
                .ok()
                .map(|slot| slot.clone())
                .unwrap_or_default();
            // The local turn reads the round channel, not `dev-chat`. Emitting only
            // there dropped final-message reasoning and the turn looked empty.
            if !session.saw_reasoning() && !held.reasoning.is_empty() {
                note_round_piece(stream_id, "reasoning", &held.reasoning);
                let _ = app.emit(
                    "dev-chat",
                    DevChatEvent {
                        stream_id: stream_id.into(),
                        kind: "reasoning".into(),
                        text: Some(held.reasoning),
                        tool_calls: None,
                        usage: None,
                        thinking: None,
                        reasoning_items: None,
                        content_blocks: None,
                        conversation: None,
                        epoch: 0,
                    },
                );
            }
            if !session.has_tools() {
                push_message_tools(session, &held.message_tools);
            }
            twanagent_service::xai::unseen_reply_tail(&session.streamed_text(), &held.text)
        },
    );
    hold_briefly(permit, XAI_SLOT_HOLD, stream).await
}

#[derive(Clone, Default)]
struct XaiFallback {
    text: String,
    reasoning: String,
    message_tools: Vec<twanagent_service::xai::ToolFragment>,
}

fn push_message_tools(
    session: &mut crate::model_providers::runner::StreamSession,
    calls: &[twanagent_service::xai::ToolFragment],
) {
    use crate::model_providers::event::StreamPiece;
    for call in calls {
        if call.name.is_empty() {
            continue;
        }
        session.push(StreamPiece::ToolStart {
            index: call.index,
            id: call.id.clone(),
            name: call.name.clone(),
        });
        if !call.arguments.is_empty() {
            session.push(StreamPiece::ToolDelta {
                index: call.index,
                partial: call.arguments.clone(),
            });
        }
    }
}

fn parse_xai_data(
    data: &str,
    fallback: &Mutex<XaiFallback>,
) -> Vec<crate::model_providers::event::StreamPiece> {
    use crate::model_providers::event::StreamPiece;
    let Ok(json) = serde_json::from_str::<serde_json::Value>(data) else {
        return Vec::new();
    };
    if let Some(message) = twanagent_service::xai::stream_error_message(&json) {
        return vec![StreamPiece::Failed(message)];
    }
    let mut pieces = Vec::new();
    if let Some(usage) = parse_usage(&json) {
        pieces.push(StreamPiece::Usage {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            cache_read_tokens: twanagent_service::xai::reported_cache(&json).unwrap_or(u64::MAX),
            cache_creation_tokens: usage.cache_creation_tokens,
        });
    }
    let Some(choice) = json.get("choices").and_then(|c| c.get(0)) else {
        return pieces;
    };
    let delta = choice
        .get("delta")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let text = delta
        .get("content")
        .map(twanagent_service::xai::text_from_content)
        .unwrap_or_default();
    if !text.is_empty() {
        pieces.push(StreamPiece::Delta(text));
    }
    let thought = twanagent_service::xai::reasoning_from_delta(&delta);
    if !thought.is_empty() {
        pieces.push(StreamPiece::Reasoning(thought));
    }
    let message_text = twanagent_service::xai::fallback_choice_text(choice);
    let message_thought = twanagent_service::xai::message_reasoning(choice);
    let message_tools = twanagent_service::xai::message_tool_calls(choice);
    if !message_text.is_empty() || !message_thought.is_empty() || !message_tools.is_empty() {
        if let Ok(mut slot) = fallback.lock() {
            if !message_text.is_empty() {
                slot.text = message_text;
            }
            if !message_thought.is_empty() {
                slot.reasoning = message_thought;
            }
            if !message_tools.is_empty() {
                slot.message_tools = message_tools;
            }
        }
    }
    for call in twanagent_service::xai::tool_fragments(&delta) {
        if !call.id.is_empty() || !call.name.is_empty() {
            pieces.push(StreamPiece::ToolStart {
                index: call.index,
                id: call.id,
                name: call.name,
            });
        }
        if !call.arguments.is_empty() {
            pieces.push(StreamPiece::ToolDelta {
                index: call.index,
                partial: call.arguments,
            });
        }
    }
    if let Some(message) = twanagent_service::xai::choice_stop_error(choice) {
        pieces.push(StreamPiece::Failed(message.to_string()));
    }
    pieces
}

fn parse_usage(json: &serde_json::Value) -> Option<DevChatUsage> {
    let usage = twanagent_service::xai::parse_usage(json)?;
    Some(DevChatUsage {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cache_creation_tokens: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_and_endless_rounds_fail_as_timeouts() {
        assert!(round_overdue(Duration::from_secs(60), Duration::from_secs(16 * 60)).is_none());
        for message in [
            round_overdue(ROUND_IDLE + Duration::from_secs(1), ROUND_IDLE).unwrap(),
            round_overdue(Duration::ZERO, ROUND_LIMIT + Duration::from_secs(1)).unwrap(),
        ] {
            assert!(message.contains("model stream timed out"), "{message}");
            assert!(!twanagent_service::transient_provider_error(&message));
        }
    }

    #[tokio::test]
    async fn stop_reaches_the_stream_and_a_slot_wait_is_announced() {
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let turn = Arc::new(AtomicBool::new(false));
        let stop = RoundStop::new(turn.clone());
        let mut waits = 0;
        let slot = xai_permit(&SLOTS, &stop.stream, &mut || waits += 1).await.unwrap();
        assert_eq!(waits, 0);
        // A long stream lets the next chat in.
        let next = hold_briefly(slot, Duration::from_millis(5), async {
            xai_permit(&SLOTS, &stop.stream, &mut || waits += 1).await
        });
        let held = next.await.unwrap();
        assert_eq!(waits, 1);
        turn.store(true, Ordering::Relaxed);
        let err = xai_permit(&SLOTS, &stop.stream, &mut || {}).await.unwrap_err();
        assert_eq!(err.to_string(), "Stopped.");
        drop(held);
    }

    #[tokio::test]
    async fn phase_labels_reach_the_turn() {
        let (tx, rx) = std::sync::mpsc::channel();
        round_slots().lock().unwrap().insert("phase-test".into(), RoundSlot { tx });
        note_round_piece("phase-test", "status", QUEUED_STATUS);
        note_round_piece("phase-test", "alive", "1");
        note_round_piece("phase-test", "status", WAITING_STATUS);
        note_round_piece("phase-test", "done", "ok");
        let stop = RoundStop::new(Arc::new(AtomicBool::new(false)));
        let seen = Mutex::new(Vec::new());
        let round = wait_round("phase-test", rx, &stop, |p| seen.lock().unwrap().push(p.kind));
        round_slots().lock().unwrap().remove("phase-test");
        assert_eq!(round.text, "ok");
        assert_eq!(*seen.lock().unwrap(), ["status", "status", "delta"]);
    }

    #[test]
    fn a_new_round_does_not_reuse_a_cancelled_stream_flag() {
        let mut map = HashMap::new();
        let previous = Arc::new(AtomicBool::new(true));
        map.insert("conv".into(), previous.clone());
        let next = Arc::new(AtomicBool::new(false));
        let claimed = claim_stream_flag(&mut map, "conv", next.clone());
        assert!(
            Arc::ptr_eq(&claimed, &next),
            "new round must insert its own flag"
        );
        assert!(!claimed.load(Ordering::Relaxed));
        release_stream_flag(&mut map, "conv", &previous);
        assert!(
            map.get("conv").is_some_and(|flag| Arc::ptr_eq(flag, &next)),
            "finishing the old round must not drop the new flag"
        );
        release_stream_flag(&mut map, "conv", &next);
        assert!(!map.contains_key("conv"));
    }

    #[test]
    fn reclaiming_this_rounds_flag_does_not_clear_stop() {
        let mut map = HashMap::new();
        let flag = Arc::new(AtomicBool::new(false));
        claim_stream_flag(&mut map, "conv", flag.clone());
        flag.store(true, Ordering::Relaxed);
        let again = claim_stream_flag(&mut map, "conv", flag.clone());
        assert!(again.load(Ordering::Relaxed));
        assert!(Arc::ptr_eq(&again, &flag));
    }

    #[test]
    fn stop_sets_the_flag_the_round_registered() {
        let id = format!("stop-{}", uuid::Uuid::new_v4());
        let flag = Arc::new(AtomicBool::new(false));
        streams().lock().unwrap().insert(id.clone(), flag.clone());
        chat_cancel(id.clone());
        assert!(flag.load(Ordering::Relaxed));
        streams().lock().unwrap().remove(&id);
    }

    #[test]
    fn a_second_registration_keeps_a_stop_that_already_landed() {
        let id = format!("stop-{}", uuid::Uuid::new_v4());
        let flag = Arc::new(AtomicBool::new(false));
        streams().lock().unwrap().insert(id.clone(), flag.clone());
        chat_cancel(id.clone());
        let again = streams().lock().unwrap().get(&id).cloned().unwrap();
        streams().lock().unwrap().insert(id.clone(), again.clone());
        assert!(again.load(Ordering::Relaxed));
        assert!(Arc::ptr_eq(&flag, &again));
        streams().lock().unwrap().remove(&id);
    }

    #[test]
    fn parse_usage_reads_openai_style_counts() {
        let json = serde_json::json!({
            "choices": [],
            "usage": {
                "prompt_tokens": 24100,
                "completion_tokens": 800,
                "total_tokens": 24900
            }
        });
        assert_eq!(
            parse_usage(&json),
            Some(DevChatUsage {
                prompt_tokens: 24100,
                completion_tokens: 800,
                total_tokens: 24900,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
            })
        );
    }

    #[test]
    fn parse_usage_folds_reasoning_tokens_into_completion() {
        let json = serde_json::json!({
            "usage": {
                "prompt_tokens": 136,
                "completion_tokens": 3,
                "total_tokens": 736,
                "completion_tokens_details": { "reasoning_tokens": 597 }
            }
        });
        assert_eq!(
            parse_usage(&json),
            Some(DevChatUsage {
                prompt_tokens: 136,
                completion_tokens: 600,
                total_tokens: 736,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
            })
        );
    }

    #[test]
    fn parse_usage_returns_none_without_prompt_tokens() {
        assert_eq!(parse_usage(&serde_json::json!({})), None);
        assert_eq!(
            parse_usage(&serde_json::json!({ "usage": { "completion_tokens": 3 } })),
            None
        );
    }

    #[test]
    fn text_from_content_reads_string_and_text_parts() {
        assert_eq!(
            twanagent_service::xai::text_from_content(&serde_json::json!("Hello")),
            "Hello"
        );
        assert_eq!(
            twanagent_service::xai::text_from_content(&serde_json::json!([
                { "type": "text", "text": "Hi " },
                { "type": "output_text", "text": "there" }
            ])),
            "Hi there"
        );
        assert_eq!(
            twanagent_service::xai::text_from_content(&serde_json::json!(null)),
            ""
        );
    }

    #[test]
    fn fallback_choice_text_uses_message_when_delta_is_empty() {
        let choice = serde_json::json!({
            "delta": { "content": null },
            "message": { "role": "assistant", "content": "Saved." }
        });
        assert_eq!(
            twanagent_service::xai::fallback_choice_text(&choice),
            "Saved."
        );
    }

    #[test]
    fn the_final_message_keeps_an_ending_the_deltas_skipped() {
        assert_eq!(
            twanagent_service::xai::unseen_reply_tail("Hello", "Hello world."),
            Some(" world.".into())
        );
        assert_eq!(
            twanagent_service::xai::unseen_reply_tail("", "Saved."),
            Some("Saved.".into())
        );
        assert_eq!(
            twanagent_service::xai::unseen_reply_tail("Saved.", "Saved."),
            None
        );
    }

    #[test]
    fn reasoning_from_delta_reads_reasoning_content() {
        let delta = serde_json::json!({ "reasoning_content": "The ", "role": "assistant" });
        assert_eq!(twanagent_service::xai::reasoning_from_delta(&delta), "The ");
    }

    #[test]
    fn text_and_reasoning_stay_split_in_content_parts() {
        let delta = serde_json::json!({
            "content": [
                { "type": "reasoning", "text": "secret" },
                { "type": "text", "text": "Hi" }
            ]
        });
        assert_eq!(
            twanagent_service::xai::text_from_content(delta.get("content").unwrap()),
            "Hi"
        );
        assert_eq!(
            twanagent_service::xai::reasoning_from_delta(&delta),
            "secret"
        );
    }

    #[test]
    fn claude_tools_omit_grok_plan_mode() {
        use super::super::tool_schema::{tools_json, tools_json_for};
        let names = |tools: serde_json::Value| {
            tools
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|tool| {
                    tool.get("function")
                        .and_then(|row| row.get("name"))
                        .and_then(|name| name.as_str())
                        .map(str::to_string)
                })
                .collect::<Vec<_>>()
        };
        let grok = names(tools_json(false));
        assert!(grok.iter().any(|name| name == "enter_plan_mode"));
        assert!(grok.iter().any(|name| name == "exit_plan_mode"));
        assert!(grok.iter().any(|name| name == "grep"));
        assert!(grok.iter().any(|name| name == "glob"));
        #[cfg(target_os = "macos")]
        assert!(grok.iter().any(|name| name == "browser_screenshot"));
        let claude = names(tools_json_for(true, false));
        assert!(!claude.iter().any(|name| name == "enter_plan_mode"));
        assert!(!claude.iter().any(|name| name == "exit_plan_mode"));
        assert!(claude.iter().any(|name| name == "grep"));
        assert!(claude.iter().any(|name| name == "glob"));
        assert!(!claude.iter().any(|name| name == "update_journey_knowledge"));
    }

    #[test]
    fn read_file_tool_accepts_a_line_range() {
        use super::super::tool_schema::tools_json;
        let tools = tools_json(false);
        let read = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| {
                tool.get("function")
                    .and_then(|row| row.get("name"))
                    .and_then(|name| name.as_str())
                    == Some("read_file")
            })
            .unwrap();
        let props = &read["function"]["parameters"]["properties"];
        assert!(props.get("offset").is_some());
        assert!(props.get("limit").is_some());
    }

    #[test]
    fn a_final_message_tool_call_is_kept_when_the_delta_is_empty() {
        let fallback = std::sync::Mutex::new(XaiFallback::default());
        let data = r#"{"choices":[{"delta":{},"finish_reason":"tool_calls","message":{"content":null,"tool_calls":[{"id":"call-1","function":{"name":"read_file","arguments":"{\"path\":\"src/lib/tool-reveal.ts\"}"}}]}}]}"#;
        let pieces = parse_xai_data(data, &fallback);
        assert!(pieces.iter().all(|piece| !matches!(
            piece,
            crate::model_providers::event::StreamPiece::ToolStart { .. }
        )));
        let held = fallback.lock().unwrap();
        assert_eq!(held.message_tools.len(), 1);
        assert_eq!(held.message_tools[0].name, "read_file");
        assert!(held.message_tools[0].arguments.contains("tool-reveal.ts"));
    }

    #[test]
    fn a_provider_error_event_is_not_an_empty_completion() {
        let fallback = std::sync::Mutex::new(XaiFallback::default());
        let pieces = parse_xai_data(r#"{"error":{"message":"overloaded"}}"#, &fallback);
        assert_eq!(
            pieces,
            vec![crate::model_providers::event::StreamPiece::Failed(
                "xAI request failed: overloaded".into()
            )]
        );
    }

    #[test]
    fn message_reasoning_reads_the_final_message() {
        let choice = serde_json::json!({
            "message": { "reasoning_content": "Thought.", "content": "Answer" }
        });
        assert_eq!(
            twanagent_service::xai::message_reasoning(&choice),
            "Thought."
        );
    }
}
