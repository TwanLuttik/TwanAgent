//! xAI round for a hosted turn. The body and the delta shape come from `crate::providers::xai`.

use serde_json::Value;

use std::sync::atomic::AtomicBool;

use super::{complete_sse, OpenRound, Posted, Round};
use crate::error::Result;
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
    let mut body = xai::chat_body(model, Some(effort), messages, tools);
    super::drop_empty_tools(&mut body);
    let done = send(token, body.clone(), cancel, on_delta)?;
    if let Some(error) = done.error.as_deref() {
        let status = [400u16, 422]
            .into_iter()
            .find(|status| error.starts_with(&format!("xAI error {status}:")))
            .unwrap_or(0);
        if xai::drop_refused_cap(&mut body, status, error) {
            return send(token, body, cancel, on_delta);
        }
    }
    Ok(done)
}

fn send(
    token: &str,
    body: Value,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    complete_sse(
        Posted {
            name: "xAI",
            url: xai::endpoint(false).to_string(),
            bearer: Some(token.to_string()),
            api_key: None,
            version: None,
            accept: None,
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
    if let Some(message) = xai::stream_error_message(&json) {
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
    // The last chunk sometimes carries the reply on `message` and leaves `delta` empty.
    let finished = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .is_some_and(|reason| !reason.is_empty());
    if finished {
        // Deltas can stop short of the ending. The final message still has it.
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
    if let Some(message) = xai::choice_stop_error(choice) {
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
    fn deltas_and_tool_calls_accumulate() {
        let mut open = OpenRound::default();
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
        assert_eq!(done.tool_calls[0].name, "read_file");
        assert_eq!(done.tool_calls[0].arguments, r#"{"path":"a.rs"}"#);
    }

    #[test]
    fn a_final_message_tool_call_is_not_dropped() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"choices":[{"delta":{},"finish_reason":"tool_calls","message":{"content":null,"tool_calls":[{"id":"call-1","function":{"name":"read_file","arguments":"{\"path\":\"a.ts\"}"}}]}}]}"#,
            &mut open,
        );
        let done = open.finish();
        assert!(done.error.is_none());
        assert_eq!(done.tool_calls.len(), 1);
        assert_eq!(done.tool_calls[0].name, "read_file");
        assert_eq!(done.tool_calls[0].arguments, r#"{"path":"a.ts"}"#);
    }

    #[test]
    fn a_final_message_keeps_the_ending_after_a_partial_delta() {
        let mut open = OpenRound::default();
        apply_line(r#"{"choices":[{"delta":{"content":"Hello"}}]}"#, &mut open);
        assert_eq!(open.take_delta().as_deref(), Some("Hello"));
        apply_line(
            r#"{"choices":[{"delta":{},"finish_reason":"stop","message":{"role":"assistant","content":"Hello world."}}]}"#,
            &mut open,
        );
        assert_eq!(open.take_delta().as_deref(), Some(" world."));
        assert_eq!(open.finish().text, "Hello world.");
    }

    #[test]
    fn a_final_message_does_not_repeat_text_the_deltas_already_sent() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"choices":[{"delta":{"content":"Hello world."}}]}"#,
            &mut open,
        );
        apply_line(
            r#"{"choices":[{"delta":{},"finish_reason":"stop","message":{"content":"Hello world."}}]}"#,
            &mut open,
        );
        assert_eq!(open.take_delta().as_deref(), Some("Hello world."));
        assert_eq!(open.finish().text, "Hello world.");
    }

    #[test]
    fn a_stream_error_fails_an_empty_round() {
        let mut open = OpenRound::default();
        apply_line(r#"{"error":{"message":"overloaded"}}"#, &mut open);
        let done = open.finish();
        assert_eq!(
            done.error.as_deref(),
            Some("xAI request failed: overloaded")
        );
        assert!(done.text.is_empty());
    }
}
