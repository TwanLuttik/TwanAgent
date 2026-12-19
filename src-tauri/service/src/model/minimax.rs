//! MiniMax round for a hosted turn. Same SSE events as Claude, with MiniMax's URL and output cap.

use std::sync::atomic::AtomicBool;

use super::{complete_sse, Posted, Round};
use crate::error::Result;
use crate::providers::minimax;

pub(super) fn round(
    token: &str,
    model: &str,
    messages: &serde_json::Value,
    tools: &serde_json::Value,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    let body = minimax::to_minimax_body(messages, model, tools, minimax::max_output_tokens(model));
    complete_sse(
        Posted {
            name: "MiniMax",
            url: minimax::messages_url(""),
            bearer: None,
            api_key: Some(token.to_string()),
            version: Some(crate::providers::anthropic::ANTHROPIC_VERSION),
            accept: None,
            body,
        },
        cancel,
        on_delta,
        super::anthropic::apply_line,
    )
}

#[cfg(test)]
mod tests {
    use super::super::anthropic::apply_line;
    use super::super::OpenRound;

    #[test]
    fn claude_events_fill_the_same_round() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.rs\"}"}}"#,
            &mut open,
        );
        let done = open.finish();
        assert_eq!(done.text, "Hi");
        assert_eq!(done.tool_calls[0].id, "toolu_1");
        assert_eq!(done.tool_calls[0].arguments, r#"{"path":"a.rs"}"#);
    }

    #[test]
    fn a_later_usage_event_keeps_cache_in_the_prompt() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":40,"cache_creation_input_tokens":10,"output_tokens":1}}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":100,"output_tokens":12}}"#,
            &mut open,
        );
        let done = open.finish();
        assert!(done.reasoning.is_empty());
        let usage = done.usage.expect("usage");
        assert_eq!(usage.prompt_tokens, 150);
        assert_eq!(usage.completion_tokens, 12);
        assert_eq!(usage.cache_read_tokens, 40);
    }

    #[test]
    fn thinking_is_not_reply_text() {
        let mut open = OpenRound::default();
        let mut seen = Vec::new();
        let mut buf = String::new();
        super::super::push_sse(
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"checking the map\"}}\n",
            &mut buf,
            &mut open,
            &mut |text| seen.push(text.to_string()),
            apply_line,
        );
        assert_eq!(seen, vec![super::super::THINKING_PING.to_string()]);
        assert!(open.finish().text.is_empty());
    }

    #[test]
    fn a_tool_argument_tail_on_the_next_thinking_block_stays_with_the_tool() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"edit_file"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"events.rs\",\"old_string\":\""}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"thinking","thinking":""}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"thinking_delta","thinking":"checking the seed"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"fn main() {\",\"new_string\":\"fn main() {}\"}"}}"#,
            &mut open,
        );
        let done = open.finish();
        assert_eq!(done.tool_calls.len(), 1, "{:?}", done.tool_calls);
        assert_eq!(done.tool_calls[0].name, "edit_file");
        assert_eq!(
            done.tool_calls[0].arguments,
            r#"{"path":"events.rs","old_string":"fn main() {","new_string":"fn main() {}"}"#
        );
    }

    #[test]
    fn an_overflow_error_fails_the_round() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"type":"error","error":{"message":"invalid params, context window exceeds limit (2013)"}}"#,
            &mut open,
        );
        let done = open.finish();
        let message = done.error.expect("error");
        assert!(message.contains("context window exceeds limit"));
    }
}
