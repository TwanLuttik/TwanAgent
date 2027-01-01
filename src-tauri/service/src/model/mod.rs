//! One model round on the machine that owns the project.
//!
//! The desktop does not call the model for a hosted turn. This module reads the
//! provider keys copied onto the server and streams the reply itself. Each provider
//! lives in its own file. The request body and SSE parsing come from `crate::providers`,
//! which the desktop uses too.

mod anthropic;
mod deepseek;
mod minimax;
mod openai;
mod xai;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::error::{Error, Result};
use crate::keys::ProviderKeys;
use crate::providers::{self, ProviderId};

/// Token counts from one model round. Absent when the provider sent none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RoundUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cache_read_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Round {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    pub error: Option<String>,
    pub usage: Option<RoundUsage>,
    /// Not streamed to the desktop. A summary uses it when the reply text is empty.
    pub reasoning: String,
    /// OpenAI reasoning items with `encrypted_content`. Replay them unchanged.
    pub reasoning_items: Vec<Value>,
    /// Signed Anthropic thinking blocks, in stream order. Replay them unchanged.
    pub thinking: Vec<Value>,
    /// The Claude reply in the order it arrived: thinking, text, and `tool_use` ids.
    /// Empty when the provider has no block order to keep.
    pub content_blocks: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// Tools the server can run next to the project files. The GUI does not get these calls.
pub fn tool_defs() -> Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "list_dir",
                "description": "List files and folders relative to the workspace root.",
                "parameters": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "grep",
                "description": "Search file contents in the workspace. Returns matching lines as path:line:text. The pattern is a case-insensitive substring, not a regular expression. Every text file is searched, including .ts and .tsx, unless glob says otherwise. Skips node_modules, target, dist, build, and .git. A miss means the substring was not found. It does not mean a file type was skipped. Use this instead of a shell search.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Literal text to find. Matched case-insensitively. Not a regular expression: dots and brackets match themselves." },
                        "path": { "type": "string", "description": "Folder or file relative to the workspace. Empty searches the whole workspace." },
                        "glob": { "type": "string", "description": "Optional file glob, such as *.rs, *.ts, or src/**/*.tsx. * matches any file name, including .ts and .tsx. Empty searches every text file." }
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "glob",
                "description": "Find files and folders by path pattern. Returns workspace-relative paths. Skips node_modules, target, dist, build, and .git. Use this instead of a shell find.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob such as **/*.ts or src/**/mod.rs. * stays in one segment. ** crosses folders." },
                        "path": { "type": "string", "description": "Folder relative to the workspace. Empty starts at the workspace root." }
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 text file in the workspace. Optional offset and limit return a 1-based line range. Use them for large files instead of reading everything. Returned lines are prefixed with their line numbers.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": crate::tools::PATH_HELP },
                        "offset": { "type": "integer", "description": "1-based starting line. Omit to start at line 1." },
                        "limit": { "type": "integer", "description": "Max number of lines to return. Omit to read to the end." }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Create or overwrite a UTF-8 text file in the workspace. Send the full contents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": crate::tools::PATH_HELP },
                        "contents": { "type": "string" }
                    },
                    "required": ["path", "contents"]
                }
            }
        },
        crate::tools::edit_file_def(),
        crate::tools::load_skill_def(),
        {
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Run a shell command in the workspace. $SCRATCH is this chat's scratch folder, and output may be redirected there or to a temp folder.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" },
                        "description": { "type": "string" }
                    },
                    "required": ["command", "description"]
                }
            }
        }
    ])
}

pub fn run_round(
    keys: &ProviderKeys,
    model: &str,
    effort: &str,
    service_tier: &str,
    messages: &[Value],
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    let mut tools = tool_defs();
    if let Some(list) = tools.as_array_mut() {
        list.extend(crate::capabilities::current_extra_tools());
    }
    run_round_with(
        keys,
        model,
        effort,
        service_tier,
        messages,
        &tools,
        cancel,
        on_delta,
    )
}

/// One model round with the given tools.
/// `cancel` aborts the provider call. The body read used to ignore it, so Stop left the last
/// tool status ("Running …") up until the socket closed on its own.
pub fn run_round_with(
    keys: &ProviderKeys,
    model: &str,
    effort: &str,
    service_tier: &str,
    messages: &[Value],
    tools: &Value,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    let provider = providers::find(model);
    let token = key_for(keys, provider)?;
    if stopped(cancel) {
        return Err(Error::Other("Stopped.".into()));
    }
    #[cfg(windows)]
    let messages = Value::Array(with_shell_note(messages));
    #[cfg(not(windows))]
    let messages = Value::Array(messages.to_vec());
    match provider {
        ProviderId::Xai => xai::round(&token, model, effort, &messages, tools, cancel, on_delta),
        ProviderId::Anthropic => {
            anthropic::round(&token, model, effort, &messages, tools, cancel, on_delta)
        }
        ProviderId::Minimax => minimax::round(&token, model, &messages, tools, cancel, on_delta),
        ProviderId::OpenAi => openai::round(
            &token,
            model,
            effort,
            service_tier,
            &messages,
            tools,
            cancel,
            on_delta,
        ),
        ProviderId::DeepSeek => {
            deepseek::round(&token, model, effort, &messages, tools, cancel, on_delta)
        }
    }
}

thread_local! {
    static CONVERSATION: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// Run `send` for one conversation, so the provider can route its rounds to the same prompt cache.
pub(crate) fn for_conversation<T>(id: &str, send: impl FnOnce() -> T) -> T {
    let id: String = id.chars().filter(|c| c.is_ascii_graphic()).collect();
    let before = CONVERSATION.with(|slot| slot.replace(id));
    let out = send();
    CONVERSATION.with(|slot| *slot.borrow_mut() = before);
    out
}

#[cfg(any(windows, test))]
const SHELL_NOTE: &str = "This server runs Windows. run_command uses cmd.exe, not a Unix shell. Use cmd syntax such as dir, type, where, and %VAR%, or wrap PowerShell in powershell -NoProfile -Command \"...\". Several lines run as a batch file.";

/// Tell the model which shell a server-run turn has.
#[cfg(any(windows, test))]
fn with_shell_note(messages: &[Value]) -> Vec<Value> {
    let mut out = messages.to_vec();
    let first = out.first().filter(|m| m["role"] == "system").and_then(|m| m["content"].as_str()).map(str::to_string);
    match first {
        Some(text) if text.starts_with("Reply with the summary only.") || text == crate::captain_macros::AI_SYSTEM || text.contains(SHELL_NOTE) => {}
        Some(text) => out[0]["content"] = Value::String(format!("{text}\n\n{SHELL_NOTE}")),
        None => out.insert(0, serde_json::json!({"role": "system", "content": SHELL_NOTE})),
    }
    out
}

/// Some providers refuse an empty tool list.
fn drop_empty_tools(body: &mut Value) {
    let empty = body.get("tools").and_then(Value::as_array).is_some_and(Vec::is_empty);
    if let Some(fields) = body.as_object_mut().filter(|_| empty) {
        fields.remove("tools");
        fields.remove("tool_choice");
    }
}

/// Whether this server holds a key for the model's provider.
pub(crate) fn can_run(keys: &ProviderKeys, model: &str) -> bool {
    key_for(keys, providers::find(model)).is_ok()
}

fn key_for(keys: &ProviderKeys, provider: ProviderId) -> Result<String> {
    let value = match provider {
        ProviderId::Xai => keys.xai.trim(),
        ProviderId::Anthropic => keys.anthropic.trim(),
        ProviderId::Minimax => keys.minimax.trim(),
        ProviderId::OpenAi => keys.openai.trim(),
        ProviderId::DeepSeek => keys.deepseek.trim(),
    };
    if value.is_empty() || value == "local-try" {
        return Err(Error::Other(
            "Copy provider keys to this server in Settings.".into(),
        ));
    }
    Ok(value.to_string())
}

pub(super) struct OpenRound {
    text: String,
    reasoning: String,
    pending: String,
    calls: Vec<ToolCall>,
    /// Anthropic content-block index to the tool slot. A thinking block must not shift the tool.
    block_slots: Vec<Option<usize>>,
    stop: bool,
    error: Option<String>,
    usage: Option<RoundUsage>,
    /// Cache writes from the last Anthropic usage event. `RoundUsage` does not store them,
    /// and a later event that omits the field must not drop them from the prompt.
    cache_creation_tokens: u64,
    pub(super) reasoning_items: Vec<Value>,
    pub(super) sse: crate::providers::openai::SseState,
    /// Set when reasoning arrived. The next push tells the turn, once, so the
    /// activity line does not sit on "Waiting for the model" for the whole think.
    thinking_ping: bool,
    /// Anthropic thinking blocks, keyed by content-block index, in arrival order.
    thinking: Vec<OpenThinking>,
    pub(super) order: crate::providers::anthropic::BlockOrder,
}

impl Default for OpenRound {
    fn default() -> Self {
        Self {
            text: String::new(),
            reasoning: String::new(),
            pending: String::new(),
            calls: Vec::new(),
            block_slots: Vec::new(),
            stop: false,
            error: None,
            usage: None,
            cache_creation_tokens: 0,
            reasoning_items: Vec::new(),
            sse: crate::providers::openai::SseState::default(),
            thinking_ping: false,
            thinking: Vec::new(),
            order: Default::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenThinking {
    index: u32,
    redacted: bool,
    thinking: String,
    signature: String,
    data: String,
}

/// One delta that is not reply text. The turn paints "Thinking" and drops it.
pub const THINKING_PING: &str = "\u{E000}";

impl OpenRound {
    fn push_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.text.push_str(text);
        self.pending.push_str(text);
    }

    pub(super) fn push_reasoning(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.reasoning.push_str(text);
        self.thinking_ping = true;
        if let Some(row) = self.thinking.iter_mut().rev().find(|row| !row.redacted) {
            row.thinking.push_str(text);
        }
    }

    pub(super) fn begin_thinking(&mut self, index: u32) {
        if self.thinking.iter().any(|row| row.index == index) {
            return;
        }
        self.thinking.push(OpenThinking {
            index,
            redacted: false,
            thinking: String::new(),
            signature: String::new(),
            data: String::new(),
        });
    }

    pub(super) fn note_thinking_signature(&mut self, index: u32, signature: &str) {
        if signature.is_empty() {
            return;
        }
        if let Some(row) = self
            .thinking
            .iter_mut()
            .find(|row| row.index == index && !row.redacted)
        {
            row.signature.push_str(signature);
            return;
        }
        if let Some(row) = self
            .thinking
            .iter_mut()
            .rev()
            .find(|row| !row.redacted && row.signature.is_empty())
        {
            row.signature.push_str(signature);
        }
    }

    pub(super) fn note_redacted_thinking(&mut self, index: u32, data: &str) {
        if data.is_empty() {
            return;
        }
        if let Some(row) = self.thinking.iter_mut().find(|row| row.index == index) {
            row.redacted = true;
            row.data = data.to_string();
            return;
        }
        self.thinking.push(OpenThinking {
            index,
            redacted: true,
            thinking: String::new(),
            signature: String::new(),
            data: data.to_string(),
        });
    }

    fn take_thinking_ping(&mut self) -> bool {
        let ping = self.thinking_ping;
        self.thinking_ping = false;
        ping
    }

    /// xAI tool indexes are already tool-relative. Anthropic block indexes are not.
    pub(super) fn ensure_call(&mut self, index: usize) -> &mut ToolCall {
        while self.calls.len() <= index {
            let id = format!("tool_{}", self.calls.len());
            self.calls.push(ToolCall {
                id,
                name: String::new(),
                arguments: String::new(),
            });
        }
        &mut self.calls[index]
    }

    /// MiniMax can finish a tool block, then send the rest of its JSON on the next
    /// thinking block. That fragment belongs to the tool that is still open.
    pub(super) fn absorb_late_tool_delta(&mut self, index: u32, partial: &str) -> bool {
        if !self.thinking.iter().any(|row| row.index == index) {
            return false;
        }
        let Some(call) = self
            .calls
            .iter_mut()
            .rev()
            .find(|call| !call.name.is_empty())
        else {
            return false;
        };
        if !Self::tool_json_open(&call.arguments) {
            return false;
        }
        call.arguments.push_str(partial);
        true
    }

    /// One tool for this content block. A later delta for the same block appends to it.
    pub(super) fn tool_block(&mut self, block: usize) -> &mut ToolCall {
        if let Some(Some(slot)) = self.block_slots.get(block).copied() {
            return &mut self.calls[slot];
        }
        while self.block_slots.len() <= block {
            self.block_slots.push(None);
        }
        let slot = self.calls.len();
        let id = format!("tool_{slot}");
        self.calls.push(ToolCall {
            id,
            name: String::new(),
            arguments: String::new(),
        });
        self.block_slots[block] = Some(slot);
        &mut self.calls[slot]
    }

    fn take_delta(&mut self) -> Option<String> {
        if self.pending.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.pending))
        }
    }

    fn tool_json_open(arguments: &str) -> bool {
        let trimmed = arguments.trim();
        !trimmed.is_empty() && serde_json::from_str::<Value>(trimmed).is_err()
    }

    /// A later usage event fills in only the sides it actually reported.
    pub(super) fn note_usage(
        &mut self,
        prompt: Option<u64>,
        completion: Option<u64>,
        cache_read: Option<u64>,
    ) {
        let usage = self.usage.get_or_insert(RoundUsage::default());
        if let Some(prompt) = prompt.filter(|value| *value != u64::MAX) {
            usage.prompt_tokens = prompt;
        }
        if let Some(completion) = completion.filter(|value| *value != u64::MAX) {
            usage.completion_tokens = completion;
        }
        if let Some(cache_read) = cache_read.filter(|value| *value != u64::MAX) {
            usage.cache_read_tokens = cache_read;
        }
    }

    fn finish(self) -> Round {
        let indexed = self.finished_thinking_indexed();
        let tools: Vec<(u32, String)> = self
            .block_slots
            .iter()
            .enumerate()
            .filter_map(|(index, slot)| {
                let call = &self.calls[(*slot)?];
                (!call.name.is_empty()).then(|| (index as u32, call.id.clone()))
            })
            .collect();
        let content_blocks = self.order.blocks(&indexed, &tools);
        let thinking = indexed.into_iter().map(|(_, block)| block).collect();
        Round {
            text: self.text,
            tool_calls: self
                .calls
                .into_iter()
                .filter(|call| !call.name.is_empty())
                .collect(),
            error: self.error,
            usage: self.usage,
            reasoning: self.reasoning,
            reasoning_items: self.reasoning_items,
            thinking,
            content_blocks,
        }
    }

    /// Blocks worth replaying, with their content index. A thinking block without its signature is dropped.
    fn finished_thinking_indexed(&self) -> Vec<(u32, Value)> {
        let mut rows = self.thinking.clone();
        rows.sort_by_key(|row| row.index);
        rows.into_iter()
            .filter_map(|row| {
                if row.redacted {
                    if row.data.is_empty() {
                        return None;
                    }
                    return Some((
                        row.index,
                        serde_json::json!({
                            "type": "redacted_thinking",
                            "data": row.data,
                        }),
                    ));
                }
                if row.signature.is_empty() {
                    return None;
                }
                Some((
                    row.index,
                    serde_json::json!({
                        "type": "thinking",
                        "thinking": row.thinking,
                        "signature": row.signature,
                    }),
                ))
            })
            .collect()
    }

    /// Reasoning and a tool name are not a reply. Text already sent ends the
    /// stream without failing the round, and the partial tool call is dropped.
    /// An empty reply keeps the error so the turn does not save "Done."
    fn note_failure(&mut self, message: String) {
        if self.text.trim().is_empty() {
            self.error = Some(message);
        }
        self.calls.clear();
        self.block_slots.clear();
        self.stop = true;
    }
}

/// How long a silent provider socket may sit before the round fails.
/// The blocking client timeout covered the headers only. A body that never
/// sent another byte kept the last tool status up for hours.
const STREAM_IDLE: Duration = Duration::from_secs(600);

/// No total request timeout. A long reply must keep flowing. `read_chunks`
/// still fails the round when nothing arrives for `STREAM_IDLE`.
fn stream_request_timeout() -> Option<Duration> {
    None
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

fn stream_client() -> std::result::Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder().connect_timeout(CONNECT_TIMEOUT);
    if let Some(timeout) = stream_request_timeout() {
        builder = builder.timeout(timeout);
    }
    builder.build()
}

pub(super) struct Posted {
    pub name: &'static str,
    pub url: String,
    pub body: Value,
    pub bearer: Option<String>,
    pub api_key: Option<String>,
    pub version: Option<&'static str>,
    pub accept: Option<&'static str>,
}

pub(super) fn complete_sse(
    posted: Posted,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
    parse: fn(&str, &mut OpenRound),
) -> Result<Round> {
    if stopped(cancel) {
        return Err(Error::Other("Stopped.".into()));
    }
    let client = stream_client()
        .map_err(|err| Error::Other(format!("could not start the model request: {err}")))?;
    let mut request = client
        .post(&posted.url)
        .header("content-type", "application/json");
    if let Some(token) = &posted.bearer {
        request = request.bearer_auth(token);
    }
    if let Some(key) = &posted.api_key {
        request = request.header("x-api-key", key);
    }
    if let Some(version) = posted.version {
        request = request.header("anthropic-version", version);
    }
    if let Some(accept) = posted.accept {
        request = request.header("accept", accept);
    }
    if posted.name == "xAI" {
        let id = CONVERSATION.with(|slot| slot.borrow().clone());
        if !id.is_empty() {
            request = request.header("x-grok-conv-id", id);
        }
    }
    let request = request.json(&posted.body);
    let name = posted.name;
    block_on(async move {
        let response = match until_stopped(cancel, request.send()).await {
            Err(()) => return Err(Error::Other("Stopped.".into())),
            Ok(Err(err)) => {
                return Err(Error::Other(format!("{name} request failed: {err}")));
            }
            Ok(Ok(response)) => response,
        };
        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            return Ok(failed(name, status, &text));
        }
        read_chunks(name, response, cancel, on_delta, parse).await
    })
}

fn block_on<T>(work: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("model runtime")
        .block_on(work)
}

/// Dropping `work` aborts the provider socket, so Stop does not wait for the next byte.
async fn until_stopped<T>(
    cancel: Option<&AtomicBool>,
    work: impl std::future::Future<Output = T>,
) -> std::result::Result<T, ()> {
    if cancel.is_none() {
        return Ok(work.await);
    }
    tokio::pin!(work);
    loop {
        if stopped(cancel) {
            return Err(());
        }
        tokio::select! {
            biased;
            result = &mut work => return Ok(result),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    }
}

async fn read_chunks(
    name: &str,
    mut response: reqwest::Response,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
    parse: fn(&str, &mut OpenRound),
) -> Result<Round> {
    let mut open = OpenRound::default();
    let mut buf = String::new();
    let mut last = Instant::now();
    loop {
        if stopped(cancel) {
            return Err(Error::Other("Stopped.".into()));
        }
        match tokio::time::timeout(Duration::from_millis(100), response.chunk()).await {
            Err(_) => {
                if last.elapsed() > STREAM_IDLE {
                    return Err(Error::Other(format!("{name} model stream timed out")));
                }
            }
            Ok(Err(err)) => {
                return Err(Error::Other(format!("{name} model stream failed: {err}")));
            }
            Ok(Ok(None)) => {
                let _ = push_sse("\n", &mut buf, &mut open, on_delta, parse);
                break;
            }
            Ok(Ok(Some(bytes))) => {
                last = Instant::now();
                let text = String::from_utf8_lossy(&bytes);
                if push_sse(&text, &mut buf, &mut open, on_delta, parse) {
                    break;
                }
            }
        }
    }
    Ok(open.finish())
}

/// One SSE chunk. `true` when the stream should end.
fn push_sse(
    chunk: &str,
    buf: &mut String,
    open: &mut OpenRound,
    on_delta: &mut dyn FnMut(&str),
    parse: fn(&str, &mut OpenRound),
) -> bool {
    buf.push_str(chunk);
    while let Some(index) = buf.find('\n') {
        let line = buf[..index].trim().to_string();
        buf.drain(..=index);
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() {
            continue;
        }
        if data == "[DONE]" {
            return true;
        }
        parse(data, open);
        if open.take_thinking_ping() {
            on_delta(THINKING_PING);
        }
        if let Some(text) = open.take_delta() {
            on_delta(&text);
        }
        if open.stop {
            return true;
        }
    }
    false
}

fn stopped(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::Relaxed))
}

pub(super) fn failed(name: &str, status: reqwest::StatusCode, body: &str) -> Round {
    let message = match name {
        "xAI" => crate::providers::xai::http_error_message(status.as_u16(), body),
        "MiniMax" => crate::providers::minimax::http_error_message(status.as_u16(), body),
        "OpenAI" => crate::providers::openai::http_error_message(status.as_u16(), body),
        "DeepSeek" => crate::providers::deepseek::http_error_message(status.as_u16(), body),
        _ => crate::providers::anthropic::http_error_message(status.as_u16(), body),
    };
    Round {
        text: String::new(),
        tool_calls: Vec::new(),
        error: Some(message),
        usage: None,
        reasoning: String::new(),
        reasoning_items: Vec::new(),
        thinking: Vec::new(),
        content_blocks: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_note_joins_the_system_message_once() {
        let user = serde_json::json!({"role": "user", "content": "hi"});
        let out = with_shell_note(std::slice::from_ref(&user));
        assert_eq!(out[0]["content"], SHELL_NOTE);
        assert_eq!(with_shell_note(&out), out);
        let out = with_shell_note(&[serde_json::json!({"role": "system", "content": "brief"}), user]);
        assert_eq!(out.len(), 2);
        assert!(out[0]["content"].as_str().unwrap().starts_with("brief\n\nThis server runs Windows"));
    }

    #[test]
    fn provider_follows_the_model_id() {
        assert_eq!(providers::find("grok-4.6"), ProviderId::Xai);
        assert_eq!(providers::find("claude-sonnet-4-6"), ProviderId::Anthropic);
        assert_eq!(providers::find("MiniMax-M3"), ProviderId::Minimax);
        assert_eq!(providers::find("gpt-6.1-sol"), ProviderId::OpenAi);
        assert_eq!(providers::find("deepseek-flash"), ProviderId::DeepSeek);
        assert_eq!(providers::find("gpt-"), ProviderId::Xai);
        assert_eq!(providers::find("not-a-model"), ProviderId::Xai);
    }

    #[test]
    fn a_set_cancel_does_not_call_the_model() {
        let cancel = AtomicBool::new(true);
        let err = run_round_with(
            &ProviderKeys {
                xai: "test-key".into(),
                ..ProviderKeys::default()
            },
            "grok-4.6",
            "",
            "",
            &[serde_json::json!({ "role": "user", "content": "hi" })],
            &serde_json::json!([]),
            Some(&cancel),
            &mut |_| {},
        )
        .unwrap_err();
        assert!(err.to_string().contains("Stopped"), "{err}");
    }

    #[test]
    fn sse_chunks_split_across_packets_still_parse() {
        fn parse(data: &str, open: &mut OpenRound) {
            open.push_text(data);
        }
        let mut open = OpenRound::default();
        let mut buf = String::new();
        let mut seen = String::new();
        assert!(!push_sse(
            "data: Hel",
            &mut buf,
            &mut open,
            &mut |text| seen.push_str(text),
            parse,
        ));
        assert!(seen.is_empty());
        assert!(
            push_sse(
                "lo\n",
                &mut buf,
                &mut open,
                &mut |text| seen.push_str(text),
                parse,
            ) == false
        );
        assert_eq!(seen, "Hello");
        assert!(push_sse(
            "data: [DONE]\n",
            &mut buf,
            &mut open,
            &mut |_| {},
            parse,
        ));
    }

    #[test]
    fn a_missing_key_does_not_call_the_model() {
        let err = key_for(&ProviderKeys::default(), ProviderId::Xai).unwrap_err();
        assert!(err.to_string().contains("Copy provider keys"));
        let marker = key_for(
            &ProviderKeys {
                xai: "local-try".into(),
                ..ProviderKeys::default()
            },
            ProviderId::Xai,
        );
        assert!(marker.is_err());
    }

    #[test]
    fn reasoning_or_a_tool_name_does_not_hide_a_failure() {
        let mut open = OpenRound::default();
        open.push_reasoning("checking the map");
        open.tool_block(1).name = "read_file".into();
        open.note_failure("overloaded".into());
        let round = open.finish();
        assert_eq!(round.error.as_deref(), Some("overloaded"));
        assert!(round.tool_calls.is_empty());
    }

    #[test]
    fn text_already_sent_ends_the_round_without_an_error_or_tools() {
        let mut open = OpenRound::default();
        open.push_text("hello");
        open.tool_block(1).name = "read_file".into();
        open.note_failure("overloaded".into());
        let round = open.finish();
        assert!(round.error.is_none());
        assert!(round.tool_calls.is_empty());
        assert_eq!(round.text, "hello");
    }

    #[test]
    fn an_empty_round_keeps_the_failure() {
        let mut open = OpenRound::default();
        open.note_failure("overloaded".into());
        let round = open.finish();
        assert_eq!(round.error.as_deref(), Some("overloaded"));
        assert!(round.tool_calls.is_empty());
    }

    #[test]
    fn the_model_stream_is_not_cut_off_at_ten_minutes() {
        assert!(stream_request_timeout().is_none());
    }
}
