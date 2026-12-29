//! DeepSeek chat completions. The request is OpenAI-shaped, with DeepSeek's thinking
//! switch and a required `reasoning_content` replay when the request carries tools.
//! Login stays with the desktop. The server only needs the URL and the body.

use serde_json::Value;

pub const CHAT_URL: &str = "https://api.deepseek.com/chat/completions";
pub const KEY_REJECTED: &str = "DeepSeek rejected the API key.";
/// Input plus output. The picker uses the same number as the window.
pub const CONTEXT_WINDOW: u64 = 1_048_576;
/// Sent as `max_tokens`. The API allows 384k. 128k matches the thinking cap at max effort
/// and is what a coding turn reserves against the window.
pub const MAX_OUTPUT_TOKENS: u32 = 131_072;

/// One picker row: id, display name, effort ids.
const DEEPSEEK_MODELS: &[(&str, &str, &[&str])] = &[
    (
        "deepseek-flash",
        "DeepSeek Flash",
        &["none", "low", "high", "max"],
    ),
    (
        "deepseek-v4-pro",
        "DeepSeek V4 Pro",
        &["none", "low", "high", "max"],
    ),
];

pub fn catalog() -> &'static [(&'static str, &'static str, &'static [&'static str])] {
    DEEPSEEK_MODELS
}

/// A DeepSeek chat id. `deepseek-` alone stays on xAI. The prefix is lowercase, matching the API.
pub fn is_deepseek_model(id: &str) -> bool {
    has_prefix(id) || super::custom::claimed_by(id, super::ProviderId::DeepSeek)
}

pub(super) fn has_prefix(id: &str) -> bool {
    let Some(rest) = id.trim().strip_prefix("deepseek-") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-')
}

/// Flash serves images. V4 Pro does not, and neither does an unknown id.
pub fn accepts_images(id: &str) -> bool {
    is_deepseek_model(id) && id.trim().contains("flash")
}

pub fn context_window_for(id: &str) -> Option<u64> {
    if is_deepseek_model(id) {
        Some(CONTEXT_WINDOW)
    } else {
        None
    }
}

pub fn http_error_message(status: u16, body: &str) -> String {
    if status == 401 || status == 403 {
        return KEY_REJECTED.into();
    }
    format!(
        "DeepSeek error {status}: {}",
        body.chars().take(400).collect::<String>()
    )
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
        return Some("DeepSeek request failed.".into());
    }
    if message.to_lowercase().starts_with("deepseek ") {
        return Some(message.to_string());
    }
    Some(format!("DeepSeek request failed: {message}"))
}

pub fn choice_stop_error(choice: &Value) -> Option<&'static str> {
    match choice
        .get("finish_reason")
        .and_then(|item| item.as_str())
        .unwrap_or("")
    {
        "content_filter" => Some("DeepSeek refused this reply."),
        "error" => Some("DeepSeek request failed."),
        _ => None,
    }
}

/// Thinking is on unless effort is `none`. Empty effort leaves the API's default (high).
/// `medium` and `xhigh` are not DeepSeek levels. They fold to `high`.
fn thinking_request(effort: Option<&str>) -> (bool, Option<&'static str>) {
    match effort.map(str::trim).filter(|value| !value.is_empty()) {
        None => (true, None),
        Some("none") => (false, Some("none")),
        Some("low" | "minimal") => (true, Some("low")),
        Some("max" | "ultra") => (true, Some("max")),
        Some(_) => (true, Some("high")),
    }
}

/// OpenAI-shaped messages become the chat body DeepSeek accepts.
///
/// Stored transcripts keep tool calls flat (`id`, `name`, `arguments`) and the
/// visible thought on `reasoning`. DeepSeek wants the call nested under
/// `function`, and it rejects the next tool round unless that thought comes
/// back as `reasoning_content`.
pub fn chat_body(model: &str, effort: Option<&str>, messages: &Value, tools: &Value) -> Value {
    let (thinking, effort) = thinking_request(effort);
    let mut body = serde_json::json!({
        "model": model.trim(),
        "stream": true,
        "stream_options": { "include_usage": true },
        "messages": api_messages(messages, accepts_images(model)),
        "max_tokens": super::custom::output_cap(model, MAX_OUTPUT_TOKENS),
        "thinking": { "type": if thinking { "enabled" } else { "disabled" } },
    });
    if let Some(effort) = effort {
        body["reasoning_effort"] = Value::String(effort.to_string());
    }
    if tools.as_array().is_some_and(|rows| !rows.is_empty()) {
        body["tools"] = tools.clone();
        body["tool_choice"] = Value::String("auto".into());
    }
    body
}

fn api_messages(messages: &Value, vision: bool) -> Value {
    let Some(rows) = messages.as_array() else {
        return Value::Array(Vec::new());
    };
    let mut out = Vec::new();
    let mut shots = Vec::new();
    for row in rows {
        let role = row.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "tool" {
            flush_tool_images(&mut out, &mut shots, vision);
        }
        if role == "tool" {
            if vision {
                if let Some(images) = row.get("images").and_then(Value::as_array) {
                    shots.extend(images.iter().cloned());
                }
            }
            out.push(tool_message(row));
            continue;
        }
        if let Some(message) = api_message(row, vision) {
            out.push(message);
        }
    }
    flush_tool_images(&mut out, &mut shots, vision);
    Value::Array(out)
}

fn flush_tool_images(out: &mut Vec<Value>, images: &mut Vec<Value>, vision: bool) {
    if !vision || images.is_empty() {
        images.clear();
        return;
    }
    let pending = std::mem::take(images);
    let message = serde_json::json!({
        "role": "user",
        "content": "Screenshot from the browser tool.",
        "images": pending,
    });
    if let Some(message) = api_message(&message, true) {
        let has_image = message
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts
                    .iter()
                    .any(|part| part.get("type").and_then(Value::as_str) == Some("image_url"))
            });
        if has_image {
            out.push(message);
        }
    }
}

fn tool_message(row: &Value) -> Value {
    let mut message = serde_json::json!({
        "role": "tool",
        "content": content_text(row.get("content")),
    });
    if let Some(id) = row.get("tool_call_id").and_then(Value::as_str) {
        message["tool_call_id"] = Value::String(id.to_string());
    }
    message
}

fn api_message(row: &Value, vision: bool) -> Option<Value> {
    let role = row.get("role").and_then(Value::as_str).unwrap_or("");
    if role != "system" && role != "user" && role != "assistant" {
        return None;
    }
    let images = if vision && role == "user" {
        row.get("images").and_then(Value::as_array).cloned()
    } else {
        None
    };
    let text = message_text(row.get("content"), images.as_deref());
    let calls = row.get("tool_calls").and_then(Value::as_array);
    let reasoning = row
        .get("reasoning")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let calls = calls
        .map(|rows| {
            rows.iter()
                .filter(|call| !call_name(call).is_empty())
                .cloned()
                .collect::<Vec<_>>()
        })
        .filter(|rows| !rows.is_empty());
    if role == "assistant" && text.trim().is_empty() && calls.is_none() && reasoning.is_none() {
        return None;
    }
    let mut message = serde_json::json!({ "role": role });
    if let Some(images) = images.as_deref().filter(|rows| !rows.is_empty()) {
        message["content"] = image_content(&text, images);
    } else if vision && content_has_image(row) {
        message["content"] = row.get("content").cloned().unwrap_or(Value::String(text));
    } else if role == "assistant" && text.trim().is_empty() {
        message["content"] = Value::Null;
    } else {
        message["content"] = Value::String(text);
    }
    if let Some(calls) = calls {
        message["tool_calls"] = Value::Array(calls.iter().map(api_tool_call).collect());
    }
    if let Some(reasoning) = reasoning {
        message["reasoning_content"] = Value::String(reasoning);
    }
    Some(message)
}

fn image_content(text: &str, images: &[Value]) -> Value {
    let mut parts = Vec::new();
    let text = text.trim();
    if !text.is_empty() {
        parts.push(serde_json::json!({ "type": "text", "text": text }));
    }
    for url in image_urls(images) {
        parts.push(serde_json::json!({
            "type": "image_url",
            "image_url": { "url": url },
        }));
    }
    if parts.is_empty() {
        return Value::String(String::new());
    }
    Value::Array(parts)
}

fn message_text(content: Option<&Value>, images: Option<&[Value]>) -> String {
    let text = content_text(content);
    let Some(images) = images else {
        return text;
    };
    strip_image_tokens(&text, images)
}

fn content_text(content: Option<&Value>) -> String {
    let Some(content) = content else {
        return String::new();
    };
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(parts) = content.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for part in parts {
        if let Some(text) = part.as_str() {
            out.push_str(text);
            continue;
        }
        if part.get("type").and_then(Value::as_str) == Some("text") {
            out.push_str(part.get("text").and_then(Value::as_str).unwrap_or(""));
        }
    }
    out
}

fn content_has_image(row: &Value) -> bool {
    row.get("content")
        .and_then(Value::as_array)
        .is_some_and(|parts| {
            parts
                .iter()
                .any(|part| part.get("type").and_then(Value::as_str) == Some("image_url"))
        })
}

fn image_urls(images: &[Value]) -> Vec<&str> {
    images
        .iter()
        .filter_map(|image| image.get("dataUrl").and_then(Value::as_str))
        .filter(|url| is_image_data_url(url))
        .collect()
}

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
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn call_name(call: &Value) -> String {
    call.get("function")
        .and_then(|function| function.get("name"))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .or_else(|| call.get("name").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

fn api_tool_call(call: &Value) -> Value {
    let id = call.get("id").and_then(Value::as_str).unwrap_or("");
    let arguments = argument_text(
        call.get("function")
            .and_then(|function| function.get("arguments"))
            .or_else(|| call.get("arguments")),
    );
    serde_json::json!({
        "id": id,
        "type": "function",
        "function": {
            "name": call_name(call),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_claims_deepseek_ids_only() {
        assert!(is_deepseek_model("deepseek-flash"));
        assert!(is_deepseek_model(" deepseek-v4-pro "));
        assert!(is_deepseek_model("deepseek-future-1"));
        assert!(!is_deepseek_model("deepseek-"));
        assert!(!is_deepseek_model("DeepSeek-V4"));
        assert!(!is_deepseek_model("grok-4.6"));
        assert!(!is_deepseek_model(""));
    }

    #[test]
    fn flash_sees_images_and_pro_does_not() {
        assert!(accepts_images("deepseek-flash"));
        assert!(accepts_images("deepseek-v4-flash"));
        assert!(!accepts_images("deepseek-v4-pro"));
        assert!(!accepts_images("grok-4.6"));
        assert_eq!(context_window_for("deepseek-flash"), Some(CONTEXT_WINDOW));
        assert_eq!(context_window_for("grok-4.6"), None);
    }

    #[test]
    fn body_enables_thinking_and_replays_reasoning_with_tools() {
        let body = chat_body(
            "deepseek-flash",
            Some("high"),
            &serde_json::json!([
                { "role": "system", "content": "You are DeepSeek." },
                { "role": "user", "content": "hi" },
                {
                    "role": "assistant",
                    "content": null,
                    "reasoning": "look first",
                    "tool_calls": [{ "id": "c1", "name": "read_file", "arguments": "{\"path\":\"a.rs\"}" }]
                },
                { "role": "tool", "tool_call_id": "c1", "content": "ok" }
            ]),
            &serde_json::json!([{ "type": "function", "function": { "name": "read_file" } }]),
        );
        assert_eq!(body["model"], "deepseek-flash");
        assert_eq!(body["max_tokens"], MAX_OUTPUT_TOKENS);
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["reasoning_effort"], "high");
        assert_eq!(body["stream"], true);
        assert_eq!(body["messages"][0]["content"], "You are DeepSeek.");
        assert_eq!(body["messages"][2]["reasoning_content"], "look first");
        assert!(body["messages"][2].get("reasoning").is_none());
        assert_eq!(body["messages"][2]["content"], Value::Null);
        assert_eq!(body["messages"][2]["tool_calls"][0]["function"]["name"], "read_file");
        assert_eq!(
            body["messages"][2]["tool_calls"][0]["function"]["arguments"],
            "{\"path\":\"a.rs\"}"
        );
        assert_eq!(body["messages"][3]["tool_call_id"], "c1");
        assert_eq!(body["tool_choice"], "auto");
    }

    #[test]
    fn none_turns_thinking_off_and_aliases_fold() {
        let off = chat_body(
            "deepseek-v4-pro",
            Some("none"),
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            &serde_json::json!([]),
        );
        assert_eq!(off["thinking"]["type"], "disabled");
        assert_eq!(off["reasoning_effort"], "none");
        assert!(off.get("tools").is_none());
        let folded = chat_body(
            "deepseek-flash",
            Some("xhigh"),
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            &serde_json::json!([]),
        );
        assert_eq!(folded["reasoning_effort"], "high");
        let max = chat_body(
            "deepseek-flash",
            Some("ultra"),
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            &serde_json::json!([]),
        );
        assert_eq!(max["reasoning_effort"], "max");
        let plain = chat_body(
            "deepseek-flash",
            None,
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            &serde_json::json!([]),
        );
        assert_eq!(plain["thinking"]["type"], "enabled");
        assert!(plain.get("reasoning_effort").is_none());
    }

    #[test]
    fn pro_drops_images_and_flash_sends_them() {
        let messages = serde_json::json!([{
            "role": "user",
            "content": "see [board.png]",
            "images": [{ "name": "board.png", "dataUrl": "data:image/png;base64,aaaa" }]
        }]);
        let flash = chat_body("deepseek-flash", None, &messages, &serde_json::json!([]));
        assert_eq!(flash["messages"][0]["content"][0]["text"], "see");
        assert_eq!(flash["messages"][0]["content"][1]["type"], "image_url");
        assert_eq!(
            flash["messages"][0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,aaaa"
        );
        let pro = chat_body("deepseek-v4-pro", None, &messages, &serde_json::json!([]));
        assert_eq!(pro["messages"][0]["content"], "see [board.png]");
    }

    #[test]
    fn rejected_key_uses_the_deepseek_sentence() {
        assert_eq!(http_error_message(401, "nope"), KEY_REJECTED);
        assert_eq!(http_error_message(403, "nope"), KEY_REJECTED);
        assert!(http_error_message(400, "bad").starts_with("DeepSeek error 400:"));
        assert_eq!(
            stream_error_message(&serde_json::json!({"error":{"message":"overloaded"}})).as_deref(),
            Some("DeepSeek request failed: overloaded")
        );
    }
}
