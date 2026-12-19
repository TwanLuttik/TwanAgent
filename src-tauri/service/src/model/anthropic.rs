//! Claude round for a hosted turn. The body and the SSE events come from `crate::providers::anthropic`.

use std::sync::atomic::AtomicBool;

use super::{complete_sse, OpenRound, Posted, Round};
use crate::error::Result;
use crate::providers::anthropic::{self, SseEvent};

pub(super) fn round(
    token: &str,
    model: &str,
    effort: &str,
    messages: &serde_json::Value,
    tools: &serde_json::Value,
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<Round> {
    let effort = effort.trim();
    let effort = if effort.is_empty() {
        None
    } else {
        Some(effort)
    };
    let body = anthropic::to_messages_body(messages, model, effort, tools);
    complete_sse(
        Posted {
            name: "Anthropic",
            url: anthropic::MESSAGES_URL.to_string(),
            bearer: None,
            api_key: Some(token.to_string()),
            version: Some(anthropic::ANTHROPIC_VERSION),
            accept: None,
            body,
        },
        cancel,
        on_delta,
        apply_line,
    )
}

pub(super) fn apply_line(data: &str, open: &mut OpenRound) {
    let Some(event) = anthropic::parse_sse_data(data) else {
        return;
    };
    match event {
        SseEvent::Delta(text) => open.push_text(&text),
        SseEvent::ToolStart { index, id, name } => {
            let row = open.tool_block(index as usize);
            if !id.is_empty() {
                row.id = id;
            }
            if !name.is_empty() {
                row.name = name;
            }
        }
        SseEvent::ToolDelta { index, partial } => {
            if !open.absorb_late_tool_delta(index, &partial) {
                open.tool_block(index as usize).arguments.push_str(&partial);
            }
        }
        SseEvent::Stop => open.stop = true,
        SseEvent::Failed(message) => open.note_failure(message),
        SseEvent::Usage {
            prompt_tokens,
            completion_tokens,
            cache_read_tokens,
            cache_creation_tokens,
        } => {
            let prev = open.usage.unwrap_or_default();
            let (prompt_tokens, completion_tokens, cache_read_tokens, cache_creation_tokens) =
                anthropic::fold_usage(
                    prev.prompt_tokens,
                    prev.completion_tokens,
                    prev.cache_read_tokens,
                    open.cache_creation_tokens,
                    prompt_tokens,
                    completion_tokens,
                    cache_read_tokens,
                    cache_creation_tokens,
                );
            open.cache_creation_tokens = cache_creation_tokens;
            open.note_usage(
                Some(prompt_tokens),
                Some(completion_tokens),
                Some(cache_read_tokens),
            );
        }
        SseEvent::Reasoning(text) => open.push_reasoning(&text),
        SseEvent::ThinkingStart { index } => open.begin_thinking(index),
        SseEvent::RedactedThinking { index, data } => open.note_redacted_thinking(index, &data),
        SseEvent::ThinkingSignature { index, signature } => {
            open.note_thinking_signature(index, &signature);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::OpenRound;
    use super::apply_line;
    use crate::providers::anthropic::to_messages_body;

    #[test]
    fn signed_thinking_is_kept_on_the_round_and_replayed() {
        let mut open = OpenRound::default();
        apply_line(
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan the edit"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"thinking"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"drop me"}}"#,
            &mut open,
        );
        apply_line(
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"redacted_thinking","data":"opaque"}}"#,
            &mut open,
        );
        let round = open.finish();
        assert!(round.reasoning.contains("plan the edit"));
        assert!(round.reasoning.contains("drop me"));
        assert_eq!(round.thinking.len(), 2, "{:?}", round.thinking);
        assert_eq!(round.thinking[0]["type"], "thinking");
        assert_eq!(round.thinking[0]["thinking"], "plan the edit");
        assert_eq!(round.thinking[0]["signature"], "sig-1");
        assert_eq!(round.thinking[1]["type"], "redacted_thinking");
        assert_eq!(round.thinking[1]["data"], "opaque");
        assert!(!round
            .thinking
            .iter()
            .any(|block| block["thinking"] == "drop me"));

        let body = to_messages_body(
            &serde_json::json!([{
                "role": "assistant",
                "content": "done",
                "thinking": round.thinking,
                "tool_calls": [{ "id": "toolu_1", "name": "read_file", "arguments": "{}" }]
            }]),
            "claude-opus-4-8",
            None,
            &serde_json::json!([]),
        );
        let blocks = &body["messages"][0]["content"];
        assert_eq!(blocks[0]["type"], "thinking");
        assert_eq!(blocks[0]["thinking"], "plan the edit");
        assert_eq!(blocks[0]["signature"], "sig-1");
        assert_eq!(blocks[1]["type"], "redacted_thinking");
        assert_eq!(blocks[1]["data"], "opaque");
        assert_eq!(blocks[2]["type"], "text");
        assert_eq!(blocks[2]["text"], "done");
        assert_eq!(blocks[3]["type"], "tool_use");
        assert_eq!(blocks[3]["name"], "read_file");

        let dropped = to_messages_body(
            &serde_json::json!([{
                "role": "assistant",
                "content": "hi",
                "thinking": [{ "type": "thinking", "thinking": "secret", "signature": "" }]
            }]),
            "claude-sonnet-4-6",
            None,
            &serde_json::json!([]),
        );
        assert!(!dropped.to_string().contains("secret"));
    }
}
