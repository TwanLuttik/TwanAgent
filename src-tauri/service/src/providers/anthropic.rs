//! Claude Messages wire format. Auth, the model catalog, and the HTTP call stay with the caller.
//! MiniMax sends the same shape, so it builds on `to_messages_body` and `parse_sse_data`.

use serde_json::Value;

pub const MESSAGES_URL: &str = "https://api.anthropic.com/v1/messages";
pub const ANTHROPIC_VERSION: &str = "2023-06-01";
pub const KEY_REJECTED: &str = "Anthropic rejected the API key.";

/// One picker row: id, display name, context window, output cap, effort ids.
const CLAUDE_MODELS: &[(&str, &str, u64, u32, &[&str])] = &[
    (
        "claude-fable-5-1",
        "Claude Fable 5.1",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-opus-5-5",
        "Claude Opus 5.5",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-sonnet-5-5",
        "Claude Sonnet 5.5",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-haiku-5-5",
        "Claude Haiku 5.5",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-opus-4-8",
        "Claude Opus 4.8",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-opus-4-7",
        "Claude Opus 4.7",
        1_000_000,
        128_000,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "claude-opus-4-6",
        "Claude Opus 4.6",
        1_000_000,
        128_000,
        &["low", "medium", "high", "max"],
    ),
    (
        "claude-sonnet-4-6",
        "Claude Sonnet 4.6",
        1_000_000,
        64_000,
        &["low", "medium", "high", "max"],
    ),
    (
        "claude-sonnet-4-5",
        "Claude Sonnet 4.5",
        200_000,
        64_000,
        &["low", "medium", "high"],
    ),
    (
        "claude-haiku-4-5",
        "Claude Haiku 4.5",
        200_000,
        64_000,
        &["low", "medium", "high"],
    ),
];

pub fn claude_model(
    id: &str,
) -> Option<&'static (
    &'static str,
    &'static str,
    u64,
    u32,
    &'static [&'static str],
)> {
    let id = id.trim();
    CLAUDE_MODELS.iter().find(|(row_id, ..)| *row_id == id)
}

/// A chat model id from Anthropic. Dated snapshots (`claude-sonnet-4-5-20250929`) count.
pub fn is_claude_model(id: &str) -> bool {
    has_prefix(id) || super::custom::claimed_by(id, super::ProviderId::Anthropic)
}

pub(super) fn has_prefix(id: &str) -> bool {
    let id = id.trim();
    if claude_model(id).is_some() {
        return true;
    }
    let rest = id.strip_prefix("claude-").unwrap_or("");
    !rest.is_empty()
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.')
}

/// Context window for a Claude id. A dated snapshot uses the undated row it starts with.
/// An unknown Claude id uses 200k, the smaller window, rather than assuming 1M.
pub fn context_window_for(id: &str) -> Option<u64> {
    let id = id.trim();
    if let Some(row) = claude_model(id) {
        return Some(row.2);
    }
    let family = id.strip_suffix("-latest").unwrap_or(id);
    if let Some(row) = claude_model(family) {
        return Some(row.2);
    }
    if let Some(row) = CLAUDE_MODELS
        .iter()
        .find(|(row_id, ..)| id.starts_with(row_id))
    {
        return Some(row.2);
    }
    if is_claude_model(id) {
        Some(200_000)
    } else {
        None
    }
}

/// Output cap for the Messages API. Not the context window.
pub fn max_tokens_for(id: &str) -> u32 {
    super::custom::output_cap(id, default_max_tokens(id))
}

fn default_max_tokens(id: &str) -> u32 {
    let id = id.trim();
    if let Some(row) = claude_model(id) {
        return row.3;
    }
    let family = id.strip_suffix("-latest").unwrap_or(id);
    if let Some(row) = claude_model(family) {
        return row.3;
    }
    if id.contains("haiku") && !id.contains("haiku-5") {
        64_000
    } else if is_claude_model(id) {
        128_000
    } else {
        16_000
    }
}

/// Claude 4.6 and later use adaptive thinking and `output_config.effort`.
/// Older lines (Haiku 4.5, Sonnet and Opus 4.5 and earlier, Claude 3) only take a
/// fixed `budget_tokens`. Haiku 5.5 is adaptive: a budget there is a 400.
pub fn supports_adaptive_thinking(id: &str) -> bool {
    let id = id.trim();
    is_claude_model(id) && !uses_thinking_budget(id)
}

fn uses_thinking_budget(id: &str) -> bool {
    const LEGACY: &[&str] = &[
        "claude-3",
        "claude-haiku-4",
        "claude-sonnet-4-5",
        "claude-sonnet-4-0",
        "claude-sonnet-4-2",
        "claude-opus-4-5",
        "claude-opus-4-1",
        "claude-opus-4-0",
        "claude-opus-4-2",
    ];
    id == "claude-sonnet-4"
        || id == "claude-opus-4"
        || LEGACY.iter().any(|prefix| id.starts_with(prefix))
}

/// Manual thinking budget for a model that cannot use adaptive thinking.
/// Must stay below the output cap. `None` means send no thinking field.
pub fn manual_thinking_budget(id: &str, effort: Option<&str>) -> Option<u32> {
    if supports_adaptive_thinking(id) {
        return None;
    }
    let effort = effort.map(str::trim).filter(|value| !value.is_empty())?;
    let cap = max_tokens_for(id);
    let budget = match effort {
        "low" => 1_024,
        "medium" => 4_096,
        "high" | "xhigh" | "max" => 8_192,
        _ => return None,
    };
    Some(
        budget
            .min(cap.saturating_sub(1))
            .max(1_024)
            .min(cap.saturating_sub(1)),
    )
}

/// Effort ids the catalog lists for this model. A dated snapshot uses its family row.
pub(super) fn catalog_efforts(id: &str) -> Option<&'static [&'static str]> {
    let id = id.trim();
    if let Some(row) = claude_model(id) {
        return Some(row.4);
    }
    let family = id.strip_suffix("-latest").unwrap_or(id);
    if let Some(row) = claude_model(family) {
        return Some(row.4);
    }
    CLAUDE_MODELS
        .iter()
        .find(|(row_id, ..)| id.starts_with(row_id))
        .map(|row| row.4)
}

/// Effort to send on an adaptive request. A saved `xhigh` on a model that no
/// longer lists it becomes `max` or `high`, so the call does not 400.
fn adaptive_effort<'a>(model: &str, effort: Option<&'a str>) -> Option<&'a str> {
    let effort = effort.map(str::trim).filter(|value| !value.is_empty())?;
    let Some(allowed) = catalog_efforts(model) else {
        return Some(effort);
    };
    if allowed.iter().any(|item| *item == effort) {
        return Some(effort);
    }
    if effort == "xhigh" {
        if allowed.iter().any(|item| *item == "max") {
            return Some("max");
        }
        if allowed.iter().any(|item| *item == "high") {
            return Some("high");
        }
    }
    None
}

pub fn http_error_message(status: u16, body: &str) -> String {
    if status == 401 {
        return KEY_REJECTED.into();
    }
    format!(
        "Anthropic error {status}: {}",
        body.chars().take(400).collect::<String>()
    )
}

/// OpenAI-shaped chat messages become a Messages API body. No I/O.
pub fn to_messages_body(
    messages: &Value,
    model: &str,
    effort: Option<&str>,
    tools: &Value,
) -> Value {
    to_messages_body_with_images(messages, model, effort, tools, true)
}

/// `images` is false for a MiniMax model that only accepts text. Claude and MiniMax M3 pass true.
pub fn to_messages_body_with_images(
    messages: &Value,
    model: &str,
    effort: Option<&str>,
    tools: &Value,
    include_images: bool,
) -> Value {
    let rows = messages.as_array().cloned().unwrap_or_default();
    let mut system = String::new();
    let mut out: Vec<Value> = Vec::new();
    for msg in rows {
        let role = msg.get("role").and_then(|item| item.as_str()).unwrap_or("");
        if role == "system" {
            let text = content_string(msg.get("content"));
            if text.is_empty() {
                continue;
            }
            if !system.is_empty() {
                system.push_str("\n\n");
            }
            system.push_str(&text);
            continue;
        }
        if role == "tool" {
            let text = content_string(msg.get("content"));
            let images = if include_images {
                image_field_blocks(msg.get("images"), &[])
            } else {
                Vec::new()
            };
            let content = if images.is_empty() {
                serde_json::Value::String(text)
            } else {
                let mut parts = Vec::new();
                if !text.is_empty() {
                    parts.push(serde_json::json!({ "type": "text", "text": text }));
                }
                parts.extend(images);
                serde_json::Value::Array(parts)
            };
            let block = serde_json::json!({
                "type": "tool_result",
                "tool_use_id": msg.get("tool_call_id").and_then(|item| item.as_str()).unwrap_or(""),
                "content": content,
            });
            if let Some(last) = out.last_mut() {
                if last.get("role").and_then(|item| item.as_str()) == Some("user") {
                    if let Some(content) =
                        last.get_mut("content").and_then(|item| item.as_array_mut())
                    {
                        content.push(block);
                        continue;
                    }
                }
            }
            out.push(serde_json::json!({ "role": "user", "content": [block] }));
            continue;
        }
        if role == "assistant" {
            if let Some(blocks) = replay_content_blocks(&msg) {
                out.push(serde_json::json!({ "role": "assistant", "content": blocks }));
                continue;
            }
            let mut blocks = Vec::new();
            blocks.extend(replay_thinking(msg.get("thinking")));
            let text = content_string(msg.get("content"));
            if !text.trim().is_empty() {
                blocks.push(serde_json::json!({ "type": "text", "text": text }));
            }
            if let Some(calls) = msg.get("tool_calls").and_then(|item| item.as_array()) {
                for call in calls {
                    let (name, arguments) = tool_call_fields(call);
                    if name.is_empty() {
                        continue;
                    }
                    blocks.push(serde_json::json!({
                        "type": "tool_use",
                        "id": call.get("id").and_then(|item| item.as_str()).unwrap_or(""),
                        "name": name,
                        "input": tool_input(&arguments),
                    }));
                }
            }
            if blocks.is_empty() {
                continue;
            }
            out.push(serde_json::json!({ "role": "assistant", "content": blocks }));
            continue;
        }
        let images = if include_images {
            msg.get("images")
        } else {
            None
        };
        let blocks = user_blocks(msg.get("content"), images);
        if blocks.is_empty() {
            continue;
        }
        // Claude rejects two user turns in a row. A per-turn status note is
        // appended after the transcript, and tool results are already a user
        // turn, so fold the text into the open user turn.
        if let Some(last) = out.last_mut() {
            if last.get("role").and_then(|item| item.as_str()) == Some("user") {
                if let Some(content) = last.get_mut("content").and_then(|item| item.as_array_mut())
                {
                    content.extend(blocks);
                    continue;
                }
            }
        }
        out.push(serde_json::json!({ "role": "user", "content": blocks }));
    }
    let shaped = reshape_tools(tools);
    let mut body = serde_json::json!({
        "model": model,
        "max_tokens": max_tokens_for(model),
        "stream": true,
        "messages": out,
    });
    // An empty list is not "no tools". MiniMax rejects `"tools": []` on a summary call.
    if !shaped.is_empty() {
        body["tools"] = Value::Array(shaped);
        body["tool_choice"] = serde_json::json!({ "type": "auto" });
    }
    if supports_adaptive_thinking(model) {
        body["thinking"] = serde_json::json!({ "type": "adaptive" });
    } else if let Some(budget) = manual_thinking_budget(model, effort) {
        body["thinking"] = serde_json::json!({ "type": "enabled", "budget_tokens": budget });
    }
    if !system.is_empty() {
        body["system"] = Value::String(system);
    }
    if supports_adaptive_thinking(model) {
        if let Some(effort) = adaptive_effort(model, effort) {
            body["output_config"] = serde_json::json!({ "effort": effort });
        }
    }
    // Without a breakpoint Claude caches nothing, and every round of a tool loop
    // pays full price for the whole transcript again. The top-level marker caches
    // up to the last block, so the next round reads tools, system, and history back.
    // MiniMax shares this builder and is left as it was.
    if is_claude_model(model) {
        body["cache_control"] = serde_json::json!({ "type": "ephemeral" });
    }
    body
}

/// The reply as Claude sent it: thinking, text, and tool calls in their original order.
/// Claude checks that earlier turns come back unchanged. Putting every thinking block
/// first, or joining text blocks, is an edit, and the reasoning after it is lost.
/// `None` for a message saved before the order was kept, or one with nothing to send.
fn replay_content_blocks(msg: &Value) -> Option<Vec<Value>> {
    let rows = msg.get("content_blocks")?.as_array()?;
    if rows.is_empty() {
        return None;
    }
    let calls: Vec<&Value> = msg
        .get("tool_calls")
        .and_then(|item| item.as_array())
        .map(|rows| rows.iter().collect())
        .unwrap_or_default();
    let mut used = vec![false; calls.len()];
    let mut out = Vec::new();
    for row in rows {
        match row.get("type").and_then(|item| item.as_str()).unwrap_or("") {
            "thinking" | "redacted_thinking" => {
                out.extend(replay_thinking(Some(&Value::Array(vec![row.clone()]))));
            }
            "text" => {
                let text = row.get("text").and_then(|item| item.as_str()).unwrap_or("");
                // Keep the saved characters. Trimming would edit a signed prefix.
                if !text.is_empty() {
                    out.push(serde_json::json!({ "type": "text", "text": text }));
                }
            }
            "tool_use" => {
                let id = row.get("id").and_then(|item| item.as_str()).unwrap_or("");
                let found = calls.iter().enumerate().find(|(at, call)| {
                    !used[*at] && call.get("id").and_then(|item| item.as_str()) == Some(id)
                });
                if let Some((at, call)) = found {
                    used[at] = true;
                    if let Some(block) = tool_use_block(call) {
                        out.push(block);
                    }
                }
            }
            _ => {}
        }
    }
    // A call the saved order does not name still has to answer its tool result.
    for (at, call) in calls.iter().enumerate() {
        if !used[at] {
            if let Some(block) = tool_use_block(call) {
                out.push(block);
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn tool_use_block(call: &Value) -> Option<Value> {
    let (name, arguments) = tool_call_fields(call);
    if name.is_empty() {
        return None;
    }
    Some(serde_json::json!({
        "type": "tool_use",
        "id": call.get("id").and_then(|item| item.as_str()).unwrap_or(""),
        "name": name,
        "input": tool_input(&arguments),
    }))
}

/// Where each content block sat in one Claude response.
/// Thinking and tool blocks are filled in from their own collectors when the round ends.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BlockOrder {
    rows: Vec<OrderRow>,
    /// Set by a text or thinking block. A stream with only tool calls has no order to keep.
    shaped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OrderRow {
    Text { text: String },
    Thinking { index: u32 },
    Tool { index: u32 },
}

impl BlockOrder {
    pub fn text_start(&mut self) {
        self.shaped = true;
        self.rows.push(OrderRow::Text {
            text: String::new(),
        });
    }

    /// Text belongs to the text block that is open. A delta with no open block
    /// opens one, so a stream that skips `text` start still keeps the reply.
    pub fn text(&mut self, delta: &str) {
        if delta.is_empty() {
            return;
        }
        if !matches!(self.rows.last(), Some(OrderRow::Text { .. })) {
            self.text_start();
        }
        if let Some(OrderRow::Text { text }) = self.rows.last_mut() {
            text.push_str(delta);
        }
    }

    pub fn thinking_start(&mut self, index: u32) {
        self.shaped = true;
        if !self
            .rows
            .iter()
            .any(|row| matches!(row, OrderRow::Thinking { index: seen } if *seen == index))
        {
            self.rows.push(OrderRow::Thinking { index });
        }
    }

    pub fn tool_start(&mut self, index: u32) {
        if !self
            .rows
            .iter()
            .any(|row| matches!(row, OrderRow::Tool { index: seen } if *seen == index))
        {
            self.rows.push(OrderRow::Tool { index });
        }
    }

    /// The saved order. `thinking` holds the blocks worth replaying, by content index.
    /// `tools` holds the id each tool block was saved under. Empty when there is no order.
    pub fn blocks(&self, thinking: &[(u32, Value)], tools: &[(u32, String)]) -> Vec<Value> {
        if !self.shaped {
            return Vec::new();
        }
        let mut out = Vec::new();
        for row in &self.rows {
            match row {
                OrderRow::Text { text } => {
                    if !text.is_empty() {
                        out.push(serde_json::json!({ "type": "text", "text": text }));
                    }
                }
                OrderRow::Thinking { index } => {
                    if let Some((_, block)) = thinking.iter().find(|(at, _)| at == index) {
                        out.push(block.clone());
                    }
                }
                OrderRow::Tool { index } => {
                    if let Some((_, id)) = tools.iter().find(|(at, _)| at == index) {
                        out.push(serde_json::json!({ "type": "tool_use", "id": id }));
                    }
                }
            }
        }
        out
    }
}

/// Desktop transcripts nest the call under `function`. The server stores `name` and `arguments` flat.
fn tool_call_fields(call: &Value) -> (String, String) {
    if let Some(function) = call.get("function") {
        let name = function
            .get("name")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        if !name.is_empty() {
            let arguments = function
                .get("arguments")
                .and_then(|item| item.as_str())
                .unwrap_or("");
            return (name.to_string(), arguments.to_string());
        }
    }
    let name = call
        .get("name")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let arguments = call
        .get("arguments")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    (name.to_string(), arguments.to_string())
}

fn replay_thinking(value: Option<&Value>) -> Vec<Value> {
    let Some(rows) = value.and_then(|item| item.as_array()) else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|block| {
            let kind = block.get("type").and_then(|item| item.as_str()).unwrap_or("");
            match kind {
                "thinking" => {
                    let signature = block.get("signature").and_then(|item| item.as_str()).unwrap_or("");
                    if signature.is_empty() {
                        return None;
                    }
                    Some(serde_json::json!({
                        "type": "thinking",
                        "thinking": block.get("thinking").and_then(|item| item.as_str()).unwrap_or(""),
                        "signature": signature,
                    }))
                }
                "redacted_thinking" => {
                    let data = block.get("data").and_then(|item| item.as_str()).unwrap_or("");
                    if data.is_empty() {
                        return None;
                    }
                    Some(serde_json::json!({ "type": "redacted_thinking", "data": data }))
                }
                _ => None,
            }
        })
        .collect()
}

pub fn reshape_tools(tools: &Value) -> Vec<Value> {
    let Some(rows) = tools.as_array() else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|tool| {
            let function = tool.get("function").unwrap_or(tool);
            let name = function.get("name").and_then(|item| item.as_str())?;
            if name.is_empty() {
                return None;
            }
            let mut row = serde_json::json!({
                "name": name,
                "input_schema": function.get("parameters").cloned().unwrap_or_else(|| serde_json::json!({
                    "type": "object",
                    "properties": {}
                })),
            });
            if let Some(description) = function.get("description").and_then(|item| item.as_str()) {
                if !description.is_empty() {
                    row["description"] = Value::String(description.to_string());
                }
            }
            Some(row)
        })
        .collect()
}

fn content_string(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if value.is_null() {
        return String::new();
    }
    let Some(parts) = value.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for part in parts {
        if let Some(text) = part.as_str() {
            out.push_str(text);
            continue;
        }
        if part.get("type").and_then(|item| item.as_str()) == Some("text") {
            if let Some(text) = part.get("text").and_then(|item| item.as_str()) {
                out.push_str(text);
            }
        }
    }
    out
}

fn user_blocks(value: Option<&Value>, images: Option<&Value>) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(text) = value.and_then(|item| item.as_str()) {
        let text = strip_image_tokens(text, images);
        if !text.is_empty() {
            out.push(serde_json::json!({ "type": "text", "text": text }));
        }
    } else if let Some(parts) = value.and_then(|item| item.as_array()) {
        for part in parts {
            let kind = part
                .get("type")
                .and_then(|item| item.as_str())
                .unwrap_or("");
            if kind == "text" {
                if let Some(text) = part.get("text").and_then(|item| item.as_str()) {
                    let text = strip_image_tokens(text, images);
                    if !text.is_empty() {
                        out.push(serde_json::json!({ "type": "text", "text": text }));
                    }
                }
                continue;
            }
            if kind == "image_url" {
                let url = part
                    .get("image_url")
                    .and_then(|item| item.get("url"))
                    .and_then(|item| item.as_str())
                    .unwrap_or("");
                if let Some(image) = media_block(url, None) {
                    out.push(image);
                }
            }
        }
    }
    // The local turn stores pictures on `images`, not as content parts.
    // A data URL already present above is not attached a second time.
    out.extend(image_field_blocks(images, &out));
    out
}

/// `[filename]` markers the composer inserts for an attached picture. The bytes travel separately.
fn strip_image_tokens(text: &str, images: Option<&Value>) -> String {
    let Some(rows) = images.and_then(|item| item.as_array()) else {
        return text.to_string();
    };
    if rows.is_empty() || !text.contains('[') {
        return text.to_string();
    }
    let mut labels = Vec::new();
    for row in rows {
        let name = row
            .get("name")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .trim();
        let label = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(name)
            .trim()
            .replace(['[', ']', '\r', '\n'], "");
        let label = label.trim();
        if !label.is_empty() {
            labels.push(label.to_string());
        }
    }
    if labels.is_empty() {
        return text.to_string();
    }
    let mut out = text.to_string();
    for label in labels {
        let token = format!("[{label}]");
        if out.contains(&token) {
            out = out.replace(&token, " ");
        }
    }
    let mut collapsed = String::new();
    let mut spaced = false;
    let mut line_start = true;
    for ch in out.chars() {
        if ch == '\n' {
            while collapsed.ends_with(' ') {
                collapsed.pop();
            }
            collapsed.push('\n');
            spaced = false;
            line_start = true;
            continue;
        }
        if ch.is_whitespace() {
            if !line_start {
                spaced = true;
            }
            continue;
        }
        if spaced {
            collapsed.push(' ');
        }
        collapsed.push(ch);
        spaced = false;
        line_start = false;
    }
    while collapsed.ends_with(' ') || collapsed.ends_with('\n') {
        collapsed.pop();
    }
    collapsed
}

fn image_field_blocks(images: Option<&Value>, already: &[Value]) -> Vec<Value> {
    let Some(rows) = images.and_then(|item| item.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for row in rows {
        let url = row
            .get("dataUrl")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        let title = row.get("name").and_then(|item| item.as_str());
        let Some(image) = media_block(url, title) else {
            continue;
        };
        let data = image
            .pointer("/source/data")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        let seen = already.iter().chain(out.iter()).any(|block| {
            block.pointer("/source/data").and_then(|item| item.as_str()) == Some(data)
        });
        if !seen {
            out.push(image);
        }
    }
    out
}

fn media_block(url: &str, title: Option<&str>) -> Option<Value> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    if !meta.contains(";base64") || data.is_empty() {
        return None;
    }
    let media_type = meta.split(';').next().unwrap_or("").trim();
    if media_type == "application/pdf" {
        let mut block = serde_json::json!({
            "type": "document",
            "source": { "type": "base64", "media_type": "application/pdf", "data": data }
        });
        if let Some(title) = title.map(str::trim).filter(|value| !value.is_empty()) {
            block["title"] = Value::String(title.to_string());
        }
        return Some(block);
    }
    if media_type.is_empty() || !media_type.starts_with("image/") || media_type.contains("svg") {
        return None;
    }
    Some(serde_json::json!({
        "type": "image",
        "source": { "type": "base64", "media_type": media_type, "data": data }
    }))
}

fn tool_input(arguments: &str) -> Value {
    let trimmed = arguments.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(value) if value.is_object() => value,
        _ => serde_json::json!({ "raw": arguments }),
    }
}

/// One Anthropic SSE event, after the `data:` prefix. Event names are ignored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEvent {
    /// A text block opened. Its deltas follow as `Delta`.
    TextStart {
        index: u32,
    },
    Delta(String),
    Reasoning(String),
    Usage {
        prompt_tokens: u64,
        completion_tokens: u64,
        cache_read_tokens: u64,
        cache_creation_tokens: u64,
    },
    ToolStart {
        index: u32,
        id: String,
        name: String,
    },
    ToolDelta {
        index: u32,
        partial: String,
    },
    ThinkingStart {
        index: u32,
    },
    RedactedThinking {
        index: u32,
        data: String,
    },
    ThinkingSignature {
        index: u32,
        signature: String,
    },
    /// The provider rejected the request. The message is what compaction matches on.
    Failed(String),
    Stop,
}

/// Merge one SSE usage event into the running total.
///
/// `u64::MAX` means that side was not in the event. Claude and MiniMax leave cache
/// out of `input_tokens`. A later event that only reports output must not wipe the
/// prompt, and one that reports input without cache must keep the cache already counted.
/// A reported zero does not erase a prompt that was already measured.
pub fn fold_usage(
    prev_prompt: u64,
    prev_completion: u64,
    prev_cache_read: u64,
    prev_cache_creation: u64,
    prompt: u64,
    completion: u64,
    cache_read: u64,
    cache_creation: u64,
) -> (u64, u64, u64, u64) {
    let cache_read_known = cache_read != u64::MAX;
    let cache_creation_known = cache_creation != u64::MAX;
    let cache_read = if cache_read_known {
        cache_read
    } else {
        prev_cache_read
    };
    let cache_creation = if cache_creation_known {
        cache_creation
    } else {
        prev_cache_creation
    };
    let completion = if completion != u64::MAX {
        completion
    } else {
        prev_completion
    };
    // `prompt` already includes the cache fields this event reported. A missing field
    // is not zero: the last count still occupies the window. No input, or a reported
    // zero, keeps the prompt that was already measured.
    let prompt = if prompt == u64::MAX || prompt == 0 {
        prev_prompt
    } else {
        let mut total = prompt;
        if !cache_read_known {
            total = total.saturating_add(prev_cache_read);
        }
        if !cache_creation_known {
            total = total.saturating_add(prev_cache_creation);
        }
        if total == 0 {
            prev_prompt
        } else {
            total
        }
    };
    (prompt, completion, cache_read, cache_creation)
}

/// One Anthropic SSE `data:` payload. `None` when the line carries nothing to apply.
pub fn parse_sse_data(data: &str) -> Option<SseEvent> {
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    let json: Value = serde_json::from_str(data).ok()?;
    match json.get("type").and_then(|item| item.as_str())? {
        "content_block_start" => {
            let index = json
                .get("index")
                .and_then(|item| item.as_u64())
                .unwrap_or(0) as u32;
            let block = json.get("content_block")?;
            match block.get("type").and_then(|item| item.as_str())? {
                "tool_use" => Some(SseEvent::ToolStart {
                    index,
                    id: block
                        .get("id")
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_string(),
                    name: block
                        .get("name")
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_string(),
                }),
                "thinking" => Some(SseEvent::ThinkingStart { index }),
                "text" => Some(SseEvent::TextStart { index }),
                "redacted_thinking" => Some(SseEvent::RedactedThinking {
                    index,
                    data: block
                        .get("data")
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_string(),
                }),
                _ => None,
            }
        }
        "content_block_delta" => {
            let index = json
                .get("index")
                .and_then(|item| item.as_u64())
                .unwrap_or(0) as u32;
            let delta = json.get("delta")?;
            match delta.get("type").and_then(|item| item.as_str())? {
                "text_delta" => {
                    let text = delta
                        .get("text")
                        .and_then(|item| item.as_str())
                        .unwrap_or("");
                    if text.is_empty() {
                        None
                    } else {
                        Some(SseEvent::Delta(text.to_string()))
                    }
                }
                "thinking_delta" => {
                    let text = delta
                        .get("thinking")
                        .and_then(|item| item.as_str())
                        .unwrap_or("");
                    if text.is_empty() {
                        None
                    } else {
                        Some(SseEvent::Reasoning(text.to_string()))
                    }
                }
                "signature_delta" => {
                    let signature = delta
                        .get("signature")
                        .and_then(|item| item.as_str())
                        .unwrap_or("");
                    if signature.is_empty() {
                        None
                    } else {
                        Some(SseEvent::ThinkingSignature {
                            index,
                            signature: signature.to_string(),
                        })
                    }
                }
                "input_json_delta" => Some(SseEvent::ToolDelta {
                    index,
                    partial: delta
                        .get("partial_json")
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_string(),
                }),
                _ => None,
            }
        }
        "message_start" => {
            usage_event(json.get("message").and_then(|message| message.get("usage")))
        }
        "message_delta" => {
            if let Some(reason) = json
                .pointer("/delta/stop_reason")
                .and_then(|item| item.as_str())
                .filter(|reason| is_context_stop(reason))
            {
                return Some(SseEvent::Failed(reason.to_string()));
            }
            usage_event(json.get("usage"))
        }
        "error" => Some(SseEvent::Failed(sse_error_message(&json))),
        "message_stop" => Some(SseEvent::Stop),
        _ => None,
    }
}

fn is_context_stop(reason: &str) -> bool {
    reason
        .trim()
        .eq_ignore_ascii_case("model_context_window_exceeded")
}

fn sse_error_message(json: &Value) -> String {
    json.pointer("/error/message")
        .and_then(|item| item.as_str())
        .or_else(|| json.get("message").and_then(|item| item.as_str()))
        .unwrap_or("request failed")
        .chars()
        .take(400)
        .collect()
}

fn usage_count(usage: &Value, key: &str) -> Option<u64> {
    usage.get(key).and_then(|item| item.as_u64())
}

fn usage_event(usage: Option<&Value>) -> Option<SseEvent> {
    let usage = usage?;
    let fresh = usage_count(usage, "input_tokens");
    let completion = usage_count(usage, "output_tokens");
    let cache_read = usage_count(usage, "cache_read_input_tokens");
    let cache_creation = usage_count(usage, "cache_creation_input_tokens");
    if fresh.is_none() && completion.is_none() && cache_read.is_none() && cache_creation.is_none() {
        return None;
    }
    // Cached reads and writes still occupy the window. Anthropic leaves them out of
    // input_tokens, so a field this event actually sent is added here. A field it
    // left out stays `u64::MAX` and the fold keeps the last count instead of writing 0.
    let prompt_tokens = match fresh {
        Some(fresh) => fresh
            .saturating_add(cache_read.unwrap_or(0))
            .saturating_add(cache_creation.unwrap_or(0)),
        None => u64::MAX,
    };
    Some(SseEvent::Usage {
        prompt_tokens,
        completion_tokens: completion.unwrap_or(u64::MAX),
        cache_read_tokens: cache_read.unwrap_or(u64::MAX),
        cache_creation_tokens: cache_creation.unwrap_or(u64::MAX),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_accepts_dated_snapshots_and_rejects_tutor_ids() {
        assert!(is_claude_model("claude-sonnet-4-6"));
        assert!(is_claude_model(" claude-opus-4-8 "));
        assert!(is_claude_model("claude-sonnet-4-5-20250929"));
        assert!(!is_claude_model("grok-4.6"));
        assert!(!is_claude_model(""));
        assert!(!is_claude_model("claude-"));
    }

    #[test]
    fn only_older_lines_use_a_fixed_budget() {
        assert!(supports_adaptive_thinking("claude-opus-4-8"));
        assert!(supports_adaptive_thinking("claude-haiku-5-5"));
        assert!(supports_adaptive_thinking("claude-sonnet-4-6"));
        assert!(supports_adaptive_thinking("claude-opus-5-5"));
        assert!(!supports_adaptive_thinking("claude-sonnet-4-5-20250929"));
        assert!(!supports_adaptive_thinking("claude-opus-4-5"));
        assert!(!supports_adaptive_thinking("claude-3-haiku-20240307"));
        assert_eq!(
            manual_thinking_budget("claude-haiku-5-5", Some("high")),
            None
        );
        let haiku = to_messages_body(
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            "claude-haiku-5-5",
            Some("low"),
            &serde_json::json!([]),
        );
        assert_eq!(haiku["thinking"]["type"], "adaptive");
        assert_eq!(haiku["output_config"]["effort"], "low");
        assert_eq!(haiku["cache_control"]["type"], "ephemeral");
        let opus = to_messages_body(
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            "claude-opus-4-6",
            Some("xhigh"),
            &serde_json::json!([]),
        );
        assert_eq!(opus["output_config"]["effort"], "max");
        let sonnet = to_messages_body(
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            "claude-sonnet-4-5",
            Some("high"),
            &serde_json::json!([]),
        );
        assert_eq!(sonnet["thinking"]["type"], "enabled");
        assert!(sonnet.get("output_config").is_none());
        assert!(!supports_adaptive_thinking("claude-haiku-4-5"));
        assert_eq!(
            manual_thinking_budget("claude-haiku-4-5", Some("high")),
            Some(8_192)
        );
        assert_eq!(
            manual_thinking_budget("claude-opus-4-8", Some("high")),
            None
        );
        assert_eq!(max_tokens_for("claude-sonnet-4-6"), 64_000);
        assert_eq!(max_tokens_for("claude-3-haiku-20240307"), 64_000);
    }

    #[test]
    fn flat_and_nested_tool_calls_both_become_tool_use() {
        let body = to_messages_body(
            &serde_json::json!([
                { "role": "system", "content": "You are Claude." },
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{ "id": "call-1", "name": "read_file", "arguments": "{\"path\":\"a.rs\"}" }]
                },
                { "role": "tool", "tool_call_id": "call-1", "content": "fn main() {}" }
            ]),
            "claude-sonnet-4-6",
            Some("high"),
            &serde_json::json!([{
                "type": "function",
                "function": { "name": "read_file", "description": "Read.", "parameters": { "type": "object" } }
            }]),
        );
        assert_eq!(body["system"], "You are Claude.");
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["thinking"]["type"], "adaptive");
        assert_eq!(body["messages"][0]["content"][0]["name"], "read_file");
        assert_eq!(body["messages"][0]["content"][0]["input"]["path"], "a.rs");
        assert_eq!(body["messages"][1]["content"][0]["type"], "tool_result");
        assert_eq!(body["messages"][1]["content"][0]["content"], "fn main() {}");
        assert_eq!(body["tools"][0]["name"], "read_file");
        assert!(body["tools"][0].get("function").is_none());
    }

    #[test]
    fn a_tool_screenshot_is_an_image_block_on_the_tool_result() {
        let url = "data:image/png;base64,iVBORw0KGgo";
        let body = to_messages_body(
            &serde_json::json!([
                { "role": "user", "content": "look" },
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{ "id": "call-1", "name": "browser_screenshot", "arguments": "{}" }]
                },
                {
                    "role": "tool",
                    "tool_call_id": "call-1",
                    "content": "Captured https://example.com (1280×800).",
                    "images": [{ "name": "example.com.png", "dataUrl": url }]
                }
            ]),
            "claude-sonnet-4-6",
            None,
            &serde_json::json!([]),
        );
        let result = &body["messages"][2]["content"][0];
        assert_eq!(result["type"], "tool_result");
        assert_eq!(result["content"][0]["type"], "text");
        assert_eq!(result["content"][1]["type"], "image");
        assert_eq!(result["content"][1]["source"]["media_type"], "image/png");
        assert_eq!(result["content"][1]["source"]["data"], "iVBORw0KGgo");
    }

    #[test]
    fn a_status_note_after_the_user_or_a_tool_stays_one_user_turn() {
        let after_user = to_messages_body(
            &serde_json::json!([
                { "role": "user", "content": "fix the parser" },
                { "role": "user", "content": "Server status, not a new request." }
            ]),
            "claude-sonnet-4-6",
            None,
            &serde_json::json!([]),
        );
        assert_eq!(
            after_user["messages"].as_array().map(|rows| rows.len()),
            Some(1)
        );
        assert_eq!(after_user["messages"][0]["role"], "user");
        assert_eq!(
            after_user["messages"][0]["content"][0]["text"],
            "fix the parser"
        );
        assert_eq!(
            after_user["messages"][0]["content"][1]["text"],
            "Server status, not a new request."
        );

        let after_tool = to_messages_body(
            &serde_json::json!([
                { "role": "user", "content": "fix the parser" },
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{ "id": "call-1", "name": "read_file", "arguments": "{\"path\":\"a.rs\"}" }]
                },
                { "role": "tool", "tool_call_id": "call-1", "content": "fn main() {}" },
                { "role": "user", "content": "Server status, not a new request." }
            ]),
            "claude-sonnet-4-6",
            None,
            &serde_json::json!([]),
        );
        let messages = after_tool["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[2]["role"], "user");
        assert_eq!(messages[2]["content"][0]["type"], "tool_result");
        assert_eq!(
            messages[2]["content"][1]["text"],
            "Server status, not a new request."
        );
    }

    #[test]
    fn sidecar_images_become_base64_blocks_for_claude_and_minimax() {
        let messages = serde_json::json!([{
            "role": "user",
            "content": "[shot.png] what is this",
            "images": [{
                "name": "shot.png",
                "dataUrl": "data:image/png;base64,iVBORw0KGgo"
            }]
        }]);
        let claude = to_messages_body(&messages, "claude-sonnet-4-6", None, &serde_json::json!([]));
        let content = &claude["messages"][0]["content"];
        assert_eq!(content[0]["text"], "what is this");
        assert_eq!(content[1]["type"], "image");
        assert_eq!(content[1]["source"]["type"], "base64");
        assert_eq!(content[1]["source"]["media_type"], "image/png");
        assert_eq!(content[1]["source"]["data"], "iVBORw0KGgo");
        let minimax = super::super::minimax::to_minimax_body(
            &messages,
            "MiniMax-M3",
            &serde_json::json!([]),
            128_000,
        );
        assert_eq!(
            minimax["messages"][0]["content"][1]["source"]["media_type"],
            "image/png"
        );
        assert_eq!(
            minimax["messages"][0]["content"][1]["source"]["data"],
            "iVBORw0KGgo"
        );
    }

    #[test]
    fn a_pdf_sidecar_becomes_a_document_block() {
        let body = to_messages_body(
            &serde_json::json!([{
                "role": "user",
                "content": "summarize [doc.pdf]",
                "images": [{
                    "name": "doc.pdf",
                    "dataUrl": "data:application/pdf;base64,JVBERg"
                }]
            }]),
            "claude-sonnet-4-6",
            None,
            &serde_json::json!([]),
        );
        let content = &body["messages"][0]["content"];
        assert_eq!(content[0]["text"], "summarize");
        assert_eq!(content[1]["type"], "document");
        assert_eq!(content[1]["title"], "doc.pdf");
        assert_eq!(content[1]["source"]["media_type"], "application/pdf");
        assert_eq!(content[1]["source"]["data"], "JVBERg");
    }

    #[test]
    fn an_image_url_part_is_not_attached_twice() {
        let body = to_messages_body(
            &serde_json::json!([{
                "role": "user",
                "content": [
                    { "type": "text", "text": "look" },
                    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,abc" } }
                ],
                "images": [{ "name": "a.jpg", "dataUrl": "data:image/jpeg;base64,abc" }]
            }]),
            "claude-opus-4-8",
            None,
            &serde_json::json!([]),
        );
        assert_eq!(
            body["messages"][0]["content"]
                .as_array()
                .map(|rows| rows.len()),
            Some(2)
        );
    }

    #[test]
    fn sse_reads_text_and_a_tool() {
        let text = parse_sse_data(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}"#,
        );
        assert_eq!(text, Some(SseEvent::Delta("Hi".into())));
        let tool = parse_sse_data(
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_9","name":"read_file"}}"#,
        );
        assert!(matches!(tool, Some(SseEvent::ToolStart { name, .. }) if name == "read_file"));
        assert!(parse_sse_data("[DONE]").is_none());
        assert_eq!(
            parse_sse_data(r#"{"type":"message_stop"}"#),
            Some(SseEvent::Stop)
        );
    }

    #[test]
    fn cache_stays_in_the_prompt_when_a_later_event_omits_it() {
        let start = parse_sse_data(
            r#"{"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50,"cache_creation_input_tokens":10,"output_tokens":1}}}"#,
        );
        let Some(SseEvent::Usage {
            prompt_tokens,
            cache_read_tokens,
            cache_creation_tokens,
            completion_tokens,
        }) = start
        else {
            panic!("message_start usage");
        };
        assert_eq!(prompt_tokens, 160);
        assert_eq!(cache_read_tokens, 50);
        assert_eq!(cache_creation_tokens, 10);
        let later = parse_sse_data(
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}"#,
        );
        let Some(SseEvent::Usage {
            prompt_tokens: next_prompt,
            completion_tokens: next_completion,
            cache_read_tokens: next_read,
            cache_creation_tokens: next_write,
        }) = later
        else {
            panic!("message_delta usage");
        };
        assert_eq!(next_prompt, u64::MAX);
        assert_eq!(next_read, u64::MAX);
        assert_eq!(next_write, u64::MAX);
        assert_eq!(
            fold_usage(
                prompt_tokens,
                completion_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                next_prompt,
                next_completion,
                next_read,
                next_write,
            ),
            (160, 20, 50, 10)
        );
        assert_eq!(
            fold_usage(160, 20, 50, 10, 120, u64::MAX, u64::MAX, u64::MAX),
            (180, 20, 50, 10)
        );
        assert_eq!(fold_usage(160, 20, 50, 10, 0, 8, u64::MAX, u64::MAX).0, 160);
    }

    #[test]
    fn a_context_overflow_fails_the_stream() {
        let err = parse_sse_data(
            r#"{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 10 tokens > 8 maximum"}}"#,
        );
        assert!(
            matches!(err, Some(SseEvent::Failed(message)) if message.contains("prompt is too long"))
        );
        let stop = parse_sse_data(
            r#"{"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"},"usage":{"output_tokens":1}}"#,
        );
        assert!(matches!(stop, Some(SseEvent::Failed(_))));
    }
}
