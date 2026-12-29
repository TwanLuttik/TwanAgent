//! DeepSeek round for a hosted turn. The body comes from `crate::providers::deepseek`.
//! Stream deltas are OpenAI chat-completions chunks.

use serde_json::Value;

use std::sync::atomic::AtomicBool;

use super::{complete_sse, OpenRound, Posted, Round};
use crate::error::Result;
use crate::providers::deepseek::{self};
use crate::providers::xai::{self, ToolFragment};

pub(super) fn round(
    token: &str,
    model: &str,
    effort: &str,
    messages: &Value,
    tools: &Value,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    let effort = effort.trim();
    let effort = if effort.is_empty() { None } else { Some(effort) };
    let body = deepseek::chat_body(model, effort, messages, tools);
    complete_sse(
        Posted {
            name: "DeepSeek",
            url: deepseek::CHAT_URL.to_string(),
            bearer: Some(token.to_string()),
            api_key: None,
            version: None,
            accept: Some("text/event-stream"),
            body,
        },
        cancel,
        on_delta,
        apply_line,
    )
}

fn apply_line(data: &str, open: &mut OpenRound) {
    let Ok(json) = serde_json::from_str::<Value>(data) else {
        return;
    };
    if let Some(message) = deepseek::stream_error_message(&json) {
        open.note_failure(message);
        return;
    }
    if let Some(usage) = xai::parse_usage(&json) {
        open.note_usage(
            Some(usage.prompt_tokens),
            Some(usage.completion_tokens),
            Some(usage.cache_read_tokens),
        );
    }
    let Some(choice) = json.get("choices").and_then(|rows| rows.get(0)) else {
        return;
    };
    let delta = choice.get("delta").cloned().unwrap_or(Value::Null);
    open.push_reasoning(&xai::reasoning_from_delta(&delta));
    open.push_text(&xai::text_from_content(
        delta.get("content").unwrap_or(&Value::Null),
    ));
    for fragment in xai::tool_fragments(&delta) {
        apply_fragment(open, fragment);
    }
    let finished = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .is_some_and(|reason| !reason.is_empty());
    if finished {
        if let Some(tail) = xai::unseen_reply_tail(&open.text, &xai::fallback_choice_text(choice)) {
            open.push_text(&tail);
        }
        if open.reasoning.trim().is_empty() {
            open.push_reasoning(&xai::message_reasoning(choice));
        }
        if open.calls.iter().all(|call| call.name.is_empty()) {
            for fragment in xai::message_tool_calls(choice) {
                apply_fragment(open, fragment);
            }
        }
    }
    if let Some(message) = deepseek::choice_stop_error(choice) {
        open.note_failure(message.to_string());
    }
}

fn apply_fragment(open: &mut OpenRound, fragment: ToolFragment) {
    let row = open.ensure_call(fragment.index as usize);
    if !fragment.id.is_empty() {
        row.id = fragment.id;
    }
    if !fragment.name.is_empty() {
        row.name = fragment.name;
    }
    row.arguments.push_str(&fragment.arguments);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deltas_reasoning_and_tool_calls_accumulate() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"choices":[{"delta":{"reasoning_content":"look"}}]}"#,
            &mut open,
        );
        apply_line(r#"{"choices":[{"delta":{"content":"Hi"}}]}"#, &mut open);
        apply_line(
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"read_file","arguments":"{\"path\":"}}]}}]}"#,
            &mut open,
        );
        apply_line(
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a.rs\"}"}}]}}]}"#,
            &mut open,
        );
        assert_eq!(open.take_delta().as_deref(), Some("Hi"));
        let done = open.finish();
        assert_eq!(done.text, "Hi");
        assert_eq!(done.reasoning, "look");
        assert_eq!(done.tool_calls[0].name, "read_file");
        assert_eq!(done.tool_calls[0].arguments, r#"{"path":"a.rs"}"#);
    }

    #[test]
    fn a_stream_error_fails_an_empty_round() {
        let mut open = OpenRound::default();
        apply_line(r#"{"error":{"message":"overloaded"}}"#, &mut open);
        let done = open.finish();
        assert_eq!(
            done.error.as_deref(),
            Some("DeepSeek request failed: overloaded")
        );
        assert!(done.text.is_empty());
    }
}
