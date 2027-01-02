//! xAI chat completions. The desktop also sends CLI proxy headers. This module owns the URL,
//! the request body, and the SSE deltas both callers parse.

use serde_json::Value;

pub const API_URL: &str = "https://api.x.ai/v1/chat/completions";
pub const CLI_URL: &str = "https://cli-chat-proxy.grok.com/v1/chat/completions";
pub const KEY_REJECTED: &str = "xAI rejected the API key.";
/// Model used when a turn, search, or catalog has no id of its own.
pub const DEFAULT_MODEL: &str = "grok-4.7";
/// Output cap for one Grok 4 round. Unset, xAI allows 128,000 tokens, and a runaway
/// round then took 7 to 10 minutes before ending empty. Tens of thousands of normal
/// coding rounds stayed under about 25,000, reasoning and tool calls included.
pub const MAX_OUTPUT_TOKENS: u64 = 40_000;
const OUTPUT_CAP_FIELD: &str = "max_completion_tokens";

/// Grok 5 Beta. Access is limited to selected teams, so it is not in the bundled list.
/// https://docs.grok.com/developers/models/grok-5-beta
const GROK_5_BETA: &str = "grok-5-beta";
/// Levels Grok 5 Beta accepts, lowest first. Its top level is `max`, not `xhigh`.
pub const GROK_5_BETA_EFFORTS: &[&str] = &["low", "medium", "high", "max"];
pub const GROK_5_BETA_DEFAULT_EFFORT: &str = "medium";
pub const GROK_5_BETA_WINDOW: u64 = 576_000;
/// Prompt size where Grok 5 Beta bills the long-context rate.
pub const GROK_5_BETA_LONG_CONTEXT: u64 = 256_000;

/// `grok-5-beta`, or a suffixed id of it. A later `grok-5` may differ, so it is left out.
pub fn is_grok_5_beta(model: &str) -> bool {
    model
        .trim()
        .to_ascii_lowercase()
        .strip_prefix(GROK_5_BETA)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
}

/// Effort to send. A level inherited from another model moves to the nearest one
/// this model accepts. `None` leaves the model's own default.
fn wire_effort<'a>(model: &str, effort: Option<&'a str>) -> Option<&'a str> {
    let effort = effort.map(str::trim).filter(|value| !value.is_empty())?;
    if is_grok_5_beta(model) {
        return match effort {
            "xhigh" => Some("max"),
            "none" | "minimal" => Some("low"),
            known => GROK_5_BETA_EFFORTS.contains(&known).then_some(known),
        };
    }
    if effort == "max" {
        let id = model.trim().to_ascii_lowercase();
        if id.starts_with("grok-4.6") || id.starts_with("grok-4.7") {
            return Some("xhigh");
        }
        if id.starts_with("grok-4.5") {
            return Some("high");
        }
    }
    Some(effort)
}

/// True when a round with no reply and no tool call spent its output budget.
pub fn hit_output_cap(completion_tokens: u64) -> bool {
    // The provider stops a few tokens short of the cap.
    completion_tokens >= MAX_OUTPUT_TOKENS - 100
}

/// Remove the output cap when the endpoint refused that field, so the same request
/// can go out again without it. Any other refusal leaves the body alone.
pub fn drop_refused_cap(body: &mut Value, status: u16, error: &str) -> bool {
    if !matches!(status, 400 | 422) || !error.to_ascii_lowercase().contains(OUTPUT_CAP_FIELD) {
        return false;
    }
    body.as_object_mut()
        .and_then(|fields| fields.remove(OUTPUT_CAP_FIELD))
        .is_some()
}

pub fn endpoint(via_cli: bool) -> &'static str {
    if via_cli {
        CLI_URL
    } else {
        API_URL
    }
}

pub fn http_error_message(status: u16, body: &str) -> String {
    if status == 401 {
        return KEY_REJECTED.into();
    }
    format!(
        "xAI error {status}: {}",
        body.chars().take(400).collect::<String>()
    )
}

/// OpenAI-shaped messages stay OpenAI-shaped. Effort is omitted when empty.
///
/// Stored transcripts keep tool calls flat (`id`, `name`, `arguments`). xAI
/// rejects that on the next round with `messages[n]: missing field function`.
/// Nest each call under `function` here, including calls that are already nested.
///
/// Attached pictures sit on an `images` sidecar the chat store keeps beside the
/// text. xAI only reads `content`, so each data URL becomes an `image_url` part
/// and the `[filename]` marker the composer inserted is dropped. The sidecar
/// itself is not sent.
pub fn chat_body(model: &str, effort: Option<&str>, messages: &Value, tools: &Value) -> Value {
    let mut body = serde_json::json!({
        "model": model,
        "stream": true,
        "stream_options": { "include_usage": true },
        "messages": api_messages(messages),
        "tools": tools,
        "tool_choice": "auto",
    });
    if model.trim().to_ascii_lowercase().starts_with("grok-4") {
        body[OUTPUT_CAP_FIELD] = Value::from(MAX_OUTPUT_TOKENS);
    }
    if let Some(effort) = wire_effort(model, effort) {
        body["reasoning_effort"] = Value::String(effort.to_string());
    }
    body
}

/// One streamed token count. `None` on a side means the payload did not say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Usage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cache_read_tokens: u64,
}

/// Cached prompt tokens of one usage payload. None when the provider did not say.
pub fn reported_cache(json: &Value) -> Option<u64> {
    let usage = json.get("usage")?;
    usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("prompt_cache_hit_tokens").and_then(|v| v.as_u64()))
}

pub fn parse_usage(json: &Value) -> Option<Usage> {
    let usage = json.get("usage")?;
    let reported_prompt = usage
        .get("prompt_tokens")
        .or_else(|| usage.get("input_tokens"))
        .and_then(|v| v.as_u64())?;
    let cached = reported_cache(json).unwrap_or(0);
    let mut completion_tokens = usage
        .get("completion_tokens")
        .or_else(|| usage.get("output_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let reasoning = usage
        .get("completion_tokens_details")
        .and_then(|d| d.get("reasoning_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if reasoning > 0 && completion_tokens < reasoning {
        completion_tokens = completion_tokens.saturating_add(reasoning);
    }
    let mut total_tokens = usage
        .get("total_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(reported_prompt.saturating_add(completion_tokens));
    let sum = reported_prompt.saturating_add(completion_tokens);
    if total_tokens < sum {
        total_tokens = sum;
    }
    if total_tokens > reported_prompt.saturating_add(completion_tokens) {
        completion_tokens = total_tokens.saturating_sub(reported_prompt);
    }
    Some(Usage {
        prompt_tokens: reported_prompt,
        completion_tokens,
        total_tokens,
        cache_read_tokens: cached,
    })
}

pub fn text_from_content(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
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
        let kind = part
            .get("type")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        if is_reasoning_part(kind) {
            continue;
        }
        if let Some(text) = part.get("text").and_then(|item| item.as_str()) {
            out.push_str(text);
        }
    }
    out
}

pub fn reasoning_from_delta(delta: &Value) -> String {
    let mut out = String::new();
    if let Some(value) = delta
        .get("reasoning_content")
        .filter(|item| !item.is_null())
    {
        out.push_str(&reasoning_text(value));
    } else if let Some(value) = delta.get("reasoning").filter(|item| !item.is_null()) {
        out.push_str(&reasoning_text(value));
    }
    if let Some(content) = delta.get("content").filter(|item| item.is_array()) {
        out.push_str(&reasoning_text(content));
    }
    out
}

pub fn message_reasoning(choice: &Value) -> String {
    let Some(message) = choice.get("message") else {
        return String::new();
    };
    if let Some(value) = message
        .get("reasoning_content")
        .filter(|item| !item.is_null())
    {
        let text = reasoning_text(value);
        if !text.is_empty() {
            return text;
        }
    }
    if let Some(value) = message.get("reasoning").filter(|item| !item.is_null()) {
        let text = reasoning_text(value);
        if !text.is_empty() {
            return text;
        }
    }
    message
        .get("content")
        .map(reasoning_text)
        .unwrap_or_default()
}

pub fn fallback_choice_text(choice: &Value) -> String {
    choice
        .get("message")
        .and_then(|message| message.get("content"))
        .map(text_from_content)
        .unwrap_or_default()
}

/// Text from the final `message` that the deltas never carried.
///
/// xAI sometimes ends the stream with the whole reply on `message` and an empty
/// `delta`. When earlier deltas already hold a prefix of that reply, the ending
/// is the part they left out. A different reply is left alone so it is not pasted
/// on a second time.
pub fn unseen_reply_tail(streamed: &str, fallback: &str) -> Option<String> {
    if fallback.is_empty() {
        return None;
    }
    if streamed.is_empty() {
        return Some(fallback.to_string());
    }
    // The deltas already include this reply, or a longer one.
    if streamed.starts_with(fallback) {
        return None;
    }
    // The final message is the same reply with the ending the deltas never sent.
    fallback
        .strip_prefix(streamed)
        .filter(|tail| !tail.is_empty())
        .map(str::to_string)
}

/// One OpenAI tool-call fragment inside a `delta.tool_calls` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolFragment {
    pub index: u32,
    pub id: String,
    pub name: String,
    pub arguments: String,
}

pub fn tool_fragments(delta: &Value) -> Vec<ToolFragment> {
    let Some(calls) = delta.get("tool_calls").and_then(|item| item.as_array()) else {
        return Vec::new();
    };
    // A streamed fragment with no index belongs to call 0. Later chunks repeat that index.
    calls.iter().map(|call| call_fragment(call, 0)).collect()
}

/// Tool calls that arrived on the final `message` instead of `delta.tool_calls`.
/// A missing index uses the array position so two calls in one chunk do not collapse.
pub fn message_tool_calls(choice: &Value) -> Vec<ToolFragment> {
    let Some(calls) = choice
        .get("message")
        .and_then(|message| message.get("tool_calls"))
        .and_then(|item| item.as_array())
    else {
        return Vec::new();
    };
    calls
        .iter()
        .enumerate()
        .map(|(position, call)| call_fragment(call, position as u32))
        .filter(|call| !call.name.is_empty())
        .collect()
}

/// An error object in the SSE body. Ignoring it looks like a successful empty reply.
pub fn stream_error_message(json: &Value) -> Option<String> {
    let err = json.get("error").filter(|value| !value.is_null())?;
    let message = err
        .as_str()
        .map(str::to_string)
        .or_else(|| {
            err.get("message")
                .and_then(|item| item.as_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let message = message.trim();
    if message.is_empty() {
        return Some("xAI request failed.".into());
    }
    if message.to_lowercase().starts_with("xai ") {
        return Some(message.to_string());
    }
    Some(format!("xAI request failed: {message}"))
}

pub fn choice_stop_error(choice: &Value) -> Option<&'static str> {
    match choice
        .get("finish_reason")
        .and_then(|item| item.as_str())
        .unwrap_or("")
    {
        "content_filter" => Some("xAI refused this reply."),
        "error" => Some("xAI request failed."),
        _ => None,
    }
}

fn call_fragment(call: &Value, index_if_missing: u32) -> ToolFragment {
    let index = call
        .get("index")
        .and_then(|item| item.as_u64())
        .map(|value| value as u32)
        .unwrap_or(index_if_missing);
    let function = call.get("function");
    let name = function
        .and_then(|item| item.get("name"))
        .and_then(|item| item.as_str())
        .filter(|name| !name.is_empty())
        .or_else(|| call.get("name").and_then(|item| item.as_str()))
        .unwrap_or("")
        .to_string();
    let arguments = match function
        .and_then(|item| item.get("arguments"))
        .or_else(|| call.get("arguments"))
    {
        Some(Value::String(text)) => text.clone(),
        Some(other) if !other.is_null() => other.to_string(),
        _ => String::new(),
    };
    ToolFragment {
        index,
        id: call
            .get("id")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        name,
        arguments,
    }
}

fn api_messages(messages: &Value) -> Value {
    let Some(rows) = messages.as_array() else {
        return messages.clone();
    };
    let mut out = Vec::new();
    let mut shots = Vec::new();
    for row in rows {
        let role = row.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "tool" {
            flush_tool_images(&mut out, &mut shots);
        }
        if role == "tool" {
            if let Some(images) = row.get("images").and_then(Value::as_array) {
                shots.extend(images.iter().cloned());
            }
        }
        out.push(api_message(row));
    }
    flush_tool_images(&mut out, &mut shots);
    Value::Array(out)
}

/// xAI only shows `image_url` parts on a user message. A tool row stays text.
/// The picture follows the tool results, after every call in that batch.
fn flush_tool_images(out: &mut Vec<Value>, images: &mut Vec<Value>) {
    if images.is_empty() {
        return;
    }
    let pending = std::mem::take(images);
    let mut message = serde_json::json!({
        "role": "user",
        "content": "Screenshot from the browser tool.",
        "images": pending,
    });
    attach_images(&mut message);
    if message.get("content").and_then(Value::as_array).is_some() {
        out.push(message);
    }
}

fn api_message(message: &Value) -> Value {
    let mut message = message.clone();
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array).cloned() {
        message["tool_calls"] = Value::Array(calls.iter().map(api_tool_call).collect());
    }
    attach_images(&mut message);
    message
}

/// Move a stored `images` sidecar into OpenAI content parts. A picture already
/// present as `image_url` is not attached again. Messages with no picture stay
/// a plain string, which is what xAI accepted before.
fn attach_images(message: &mut Value) {
    let images = message.get("images").and_then(Value::as_array).cloned();
    message
        .as_object_mut()
        .map(|fields| fields.remove("images"));
    let Some(images) = images.filter(|rows| !rows.is_empty()) else {
        return;
    };
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    if role != "user" {
        return;
    }
    let mut parts: Vec<Value> = Vec::new();
    let urls: Vec<&str> = images
        .iter()
        .filter_map(|image| image.get("dataUrl").and_then(Value::as_str))
        .filter(|url| is_image_data_url(url))
        .collect();
    // No bytes means there is nothing to show. Keep the stored text, token and all.
    if urls.is_empty() {
        return;
    }
    match message.get("content") {
        Some(Value::String(text)) => {
            let text = strip_image_tokens(text, &images);
            if !text.is_empty() {
                parts.push(serde_json::json!({ "type": "text", "text": text }));
            }
        }
        Some(Value::Array(existing)) => {
            for part in existing {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    let text = strip_image_tokens(
                        part.get("text").and_then(Value::as_str).unwrap_or(""),
                        &images,
                    );
                    if text.is_empty() {
                        continue;
                    }
                    parts.push(serde_json::json!({ "type": "text", "text": text }));
                    continue;
                }
                parts.push(part.clone());
            }
        }
        _ => {}
    }
    for url in urls {
        let seen = parts.iter().any(|part| {
            part.get("type").and_then(Value::as_str) == Some("image_url")
                && part.pointer("/image_url/url").and_then(Value::as_str) == Some(url)
        });
        if seen {
            continue;
        }
        parts.push(serde_json::json!({ "type": "image_url", "image_url": { "url": url } }));
    }
    if parts.is_empty() {
        return;
    }
    message["content"] = Value::Array(parts);
}

/// Chat completions can show `image/*` bytes. A PDF or other file is not an image.
fn is_image_data_url(url: &str) -> bool {
    let mime = url
        .strip_prefix("data:")
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    mime.starts_with("image/") && !mime.contains("svg") && url.contains(";base64,")
}

/// `[filename]` is where the composer drew the chip. The bytes travel as a part.
fn strip_image_tokens(text: &str, images: &[Value]) -> String {
    if !text.contains('[') {
        return text.trim().to_string();
    }
    let mut out = text.to_string();
    for image in images {
        let name = image
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let label = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(name)
            .trim()
            .replace(['[', ']', '\r', '\n'], "");
        let label = label.trim();
        if label.is_empty() {
            continue;
        }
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

fn api_tool_call(call: &Value) -> Value {
    let id = call.get("id").and_then(Value::as_str).unwrap_or("");
    let name = call
        .get("function")
        .and_then(|function| function.get("name"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .or_else(|| call.get("name").and_then(Value::as_str))
        .unwrap_or("");
    let arguments = argument_text(
        call.get("function")
            .and_then(|function| function.get("arguments"))
            .or_else(|| call.get("arguments")),
    );
    serde_json::json!({
        "id": id,
        "type": "function",
        "function": {
            "name": name,
            "arguments": arguments,
        }
    })
}

fn argument_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        Some(other) if !other.is_null() && other.as_str().is_none() => other.to_string(),
        _ => "{}".to_string(),
    }
}

fn is_reasoning_part(kind: &str) -> bool {
    matches!(
        kind,
        "reasoning" | "thinking" | "reasoning_text" | "reasoning_summary"
    )
}

fn reasoning_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(parts) = value.as_array() {
        let mut out = String::new();
        for part in parts {
            let kind = part
                .get("type")
                .and_then(|item| item.as_str())
                .unwrap_or("");
            if is_reasoning_part(kind) {
                out.push_str(&part_text(part));
            }
        }
        return out;
    }
    let kind = value
        .get("type")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    if kind.is_empty() || is_reasoning_part(kind) {
        return part_text(value);
    }
    String::new()
}

fn part_text(part: &Value) -> String {
    part.get("text")
        .or_else(|| part.get("content"))
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grok_4_rounds_carry_an_output_cap_that_a_refusal_can_drop() {
        let messages = serde_json::json!([{ "role": "user", "content": "hi" }]);
        let tools = serde_json::json!([]);
        let mut body = chat_body("grok-4.7", None, &messages, &tools);
        assert_eq!(body["max_completion_tokens"], MAX_OUTPUT_TOKENS);
        assert!(chat_body("grok-3", None, &messages, &tools)
            .get("max_completion_tokens")
            .is_none());
        assert!(!drop_refused_cap(&mut body, 400, "bad messages"));
        assert!(!drop_refused_cap(&mut body, 500, "max_completion_tokens"));
        assert!(drop_refused_cap(&mut body, 400, "Argument not supported: max_completion_tokens"));
        assert!(body.get("max_completion_tokens").is_none());
        assert!(!drop_refused_cap(&mut body, 400, "max_completion_tokens"));
        assert!(hit_output_cap(127_997));
        assert!(hit_output_cap(MAX_OUTPUT_TOKENS - 3));
        assert!(!hit_output_cap(25_000));
    }

    #[test]
    fn endpoint_follows_the_login() {
        assert_eq!(endpoint(false), API_URL);
        assert_eq!(endpoint(true), CLI_URL);
        assert_ne!(endpoint(false), endpoint(true));
    }

    #[test]
    fn flat_tool_calls_gain_a_function_before_they_are_sent() {
        let messages = serde_json::json!([
            { "role": "system", "content": "Be concise." },
            { "role": "user", "content": "search" },
            {
                "role": "assistant",
                "content": "I'll search.",
                "tool_calls": [
                    { "id": "call-1", "name": "web_search", "arguments": "{\"query\":\"x\"}" },
                    { "id": "call-2", "name": "read_file", "arguments": "" }
                ]
            },
            { "role": "tool", "tool_call_id": "call-1", "content": "found" }
        ]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        let calls = body["messages"][2]["tool_calls"].as_array().unwrap();
        assert_eq!(calls[0]["id"], "call-1");
        assert_eq!(calls[0]["type"], "function");
        assert_eq!(calls[0]["function"]["name"], "web_search");
        assert_eq!(calls[0]["function"]["arguments"], "{\"query\":\"x\"}");
        assert!(calls[0].get("name").is_none());
        assert_eq!(calls[1]["function"]["name"], "read_file");
        assert_eq!(calls[1]["function"]["arguments"], "{}");
        assert_eq!(body["messages"][3]["tool_call_id"], "call-1");
        assert_eq!(body["messages"][1]["content"], "search");
    }

    #[test]
    fn attached_images_become_content_parts_and_the_filename_token_is_dropped() {
        let messages = serde_json::json!([{
            "role": "user",
            "content": "what is wrong in [shot.png] here",
            "images": [{
                "name": "shot.png",
                "path": "/tmp/shot.png",
                "dataUrl": "data:image/png;base64,iVBORw0KGgo"
            }]
        }]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        let content = &body["messages"][0]["content"];
        assert_eq!(content[0]["type"], "text");
        assert_eq!(content[0]["text"], "what is wrong in here");
        assert_eq!(content[1]["type"], "image_url");
        assert_eq!(
            content[1]["image_url"]["url"],
            "data:image/png;base64,iVBORw0KGgo"
        );
        assert!(body["messages"][0].get("images").is_none());
    }

    #[test]
    fn a_tool_screenshot_follows_the_tool_row_as_a_user_image() {
        let url = "data:image/png;base64,iVBORw0KGgo";
        let messages = serde_json::json!([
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
        ]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        let rows = body["messages"].as_array().unwrap();
        assert_eq!(rows[2]["role"], "tool");
        assert_eq!(
            rows[2]["content"],
            "Captured https://example.com (1280×800)."
        );
        assert!(rows[2].get("images").is_none());
        assert_eq!(rows[3]["role"], "user");
        assert_eq!(rows[3]["content"][1]["type"], "image_url");
        assert_eq!(rows[3]["content"][1]["image_url"]["url"], url);
    }

    #[test]
    fn an_image_url_part_is_not_attached_twice() {
        let url = "data:image/jpeg;base64,abc";
        let messages = serde_json::json!([{
            "role": "user",
            "content": [
                { "type": "text", "text": "look" },
                { "type": "image_url", "image_url": { "url": url } }
            ],
            "images": [{ "name": "a.jpg", "dataUrl": url }]
        }]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        assert_eq!(
            body["messages"][0]["content"]
                .as_array()
                .map(|rows| rows.len()),
            Some(2)
        );
        assert!(body["messages"][0].get("images").is_none());
    }

    #[test]
    fn a_pdf_data_url_is_not_sent_as_an_image() {
        let messages = serde_json::json!([{
            "role": "user",
            "content": "see [doc.pdf]",
            "images": [{
                "name": "doc.pdf",
                "dataUrl": "data:application/pdf;base64,JVBERg=="
            }]
        }]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        assert_eq!(body["messages"][0]["content"], "see [doc.pdf]");
        assert!(body["messages"][0].get("images").is_none());
    }

    #[test]
    fn a_picture_without_bytes_stays_text() {
        let messages = serde_json::json!([{
            "role": "user",
            "content": "see [shot.png]",
            "images": [{ "name": "shot.png", "path": "/tmp/shot.png" }]
        }]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        assert_eq!(body["messages"][0]["content"], "see [shot.png]");
        assert!(body["messages"][0].get("images").is_none());
    }

    #[test]
    fn nested_tool_calls_stay_nested() {
        let messages = serde_json::json!([{
            "role": "assistant",
            "content": null,
            "tool_calls": [{
                "id": "call-1",
                "type": "function",
                "function": { "name": "read_file", "arguments": "{}" }
            }]
        }]);
        let body = chat_body("grok-4.6", None, &messages, &serde_json::json!([]));
        assert_eq!(
            body["messages"][0]["tool_calls"][0]["function"]["name"],
            "read_file"
        );
        assert_eq!(body["messages"][0]["tool_calls"][0]["type"], "function");
    }

    #[test]
    fn body_keeps_messages_and_adds_effort_only_when_set() {
        let body = chat_body(
            "grok-4.6",
            Some("high"),
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            &serde_json::json!([]),
        );
        assert_eq!(body["model"], "grok-4.6");
        assert_eq!(body["reasoning_effort"], "high");
        assert_eq!(body["stream"], true);
        let bare = chat_body(
            "grok-4.6",
            Some("  "),
            &serde_json::json!([]),
            &serde_json::json!([]),
        );
        assert!(bare.get("reasoning_effort").is_none());
    }

    #[test]
    fn grok_5_beta_only_gets_efforts_it_accepts() {
        let empty = serde_json::json!([]);
        let sent = |model: &str, effort: &str| {
            chat_body(model, Some(effort), &empty, &empty)
                .get("reasoning_effort")
                .and_then(Value::as_str)
                .map(String::from)
        };
        for effort in ["low", "medium", "high", "max"] {
            assert_eq!(sent("grok-5-beta", effort).as_deref(), Some(effort));
        }
        assert_eq!(sent("grok-5-beta", "xhigh").as_deref(), Some("max"));
        assert_eq!(sent("grok-5-beta", "none").as_deref(), Some("low"));
        assert_eq!(sent("grok-5-beta", "unknown"), None);
        assert_eq!(sent("grok-5-beta", ""), None);
        assert_eq!(sent("grok-4.7", "max").as_deref(), Some("xhigh"));
        assert_eq!(sent("grok-4.5", "max").as_deref(), Some("high"));
        assert_eq!(sent("grok-4.7", "xhigh").as_deref(), Some("xhigh"));
        assert_eq!(sent("grok-5", "xhigh").as_deref(), Some("xhigh"));
        assert!(is_grok_5_beta(" Grok-5-Beta "));
        assert!(!is_grok_5_beta("grok-5-betamax"));
    }

    #[test]
    fn usage_folds_reasoning_tokens_into_completion() {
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
            Some(Usage {
                prompt_tokens: 136,
                completion_tokens: 600,
                total_tokens: 736,
                cache_read_tokens: 0,
            })
        );
        assert_eq!(parse_usage(&serde_json::json!({})), None);
        assert_eq!(reported_cache(&json), None);
        let hit = serde_json::json!({ "usage": { "prompt_tokens": 10, "prompt_cache_hit_tokens": 0 } });
        assert_eq!(reported_cache(&hit), Some(0));
    }

    #[test]
    fn text_and_reasoning_stay_split() {
        let delta = serde_json::json!({
            "content": [
                { "type": "reasoning", "text": "secret" },
                { "type": "text", "text": "Hi" }
            ]
        });
        assert_eq!(text_from_content(delta.get("content").unwrap()), "Hi");
        assert_eq!(reasoning_from_delta(&delta), "secret");
        let choice = serde_json::json!({
            "message": { "reasoning_content": "Thought.", "content": "Answer" }
        });
        assert_eq!(message_reasoning(&choice), "Thought.");
        assert_eq!(fallback_choice_text(&choice), "Answer");
    }

    #[test]
    fn a_final_message_keeps_the_ending_the_deltas_never_sent() {
        assert_eq!(unseen_reply_tail("", "Saved."), Some("Saved.".into()));
        assert_eq!(unseen_reply_tail("Saved.", "Saved."), None);
        assert_eq!(
            unseen_reply_tail("Hello", "Hello world."),
            Some(" world.".into())
        );
        assert_eq!(unseen_reply_tail("Hello world.", "Hello"), None);
        assert_eq!(unseen_reply_tail("Hello", ""), None);
        assert_eq!(unseen_reply_tail("Hello", "A different reply."), None);
    }

    #[test]
    fn tool_fragments_keep_the_index() {
        let delta = serde_json::json!({
            "tool_calls": [{ "index": 0, "id": "call-1", "function": { "name": "read_file", "arguments": "{\"path\":" } }]
        });
        let rows = tool_fragments(&delta);
        assert_eq!(rows[0].name, "read_file");
        assert_eq!(rows[0].arguments, "{\"path\":");
    }

    #[test]
    fn tool_fragments_read_a_top_level_name_and_object_arguments() {
        let delta = serde_json::json!({
            "tool_calls": [{ "id": "call-9", "name": "read_file", "arguments": { "path": "src/lib/tool-reveal.ts" } }]
        });
        let rows = tool_fragments(&delta);
        assert_eq!(rows[0].index, 0);
        assert_eq!(rows[0].name, "read_file");
        assert_eq!(rows[0].arguments, "{\"path\":\"src/lib/tool-reveal.ts\"}");
    }

    #[test]
    fn message_tool_calls_keep_a_final_call_the_delta_never_streamed() {
        let choice = serde_json::json!({
            "delta": {},
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "content": null,
                "tool_calls": [
                    { "id": "call-1", "function": { "name": "read_file", "arguments": "{\"path\":\"a.ts\"}" } },
                    { "id": "call-2", "name": "grep", "arguments": { "pattern": "empty reply" } }
                ]
            }
        });
        let rows = message_tool_calls(&choice);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "read_file");
        assert_eq!(rows[0].arguments, "{\"path\":\"a.ts\"}");
        assert_eq!(rows[1].index, 1);
        assert_eq!(rows[1].name, "grep");
        assert!(rows[1].arguments.contains("empty reply"));
        assert!(message_tool_calls(&serde_json::json!({ "delta": {} })).is_empty());
    }

    #[test]
    fn stream_errors_are_not_an_empty_success() {
        assert_eq!(
            stream_error_message(
                &serde_json::json!({ "error": { "message": "overloaded", "type": "server_error" } })
            ),
            Some("xAI request failed: overloaded".into())
        );
        assert_eq!(
            stream_error_message(&serde_json::json!({ "error": "rate limited" })),
            Some("xAI request failed: rate limited".into())
        );
        assert_eq!(
            stream_error_message(&serde_json::json!({ "error": null })),
            None
        );
        assert_eq!(stream_error_message(&serde_json::json!({})), None);
        assert_eq!(
            choice_stop_error(&serde_json::json!({ "finish_reason": "stop" })),
            None
        );
        assert_eq!(
            choice_stop_error(&serde_json::json!({ "finish_reason": "content_filter" })),
            Some("xAI refused this reply.")
        );
    }
}
