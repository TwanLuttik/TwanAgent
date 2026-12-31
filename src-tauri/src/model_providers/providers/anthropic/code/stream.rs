//! Reads Claude Code's `stream-json` output as one TwanAgent round. No I/O.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::bridge::{Call, Tools};
use crate::model_providers::event::StreamPiece;

pub(super) const SIGNED_OUT: &str =
    "Claude Code isn’t signed in. Run claude auth login in a terminal, or add an Anthropic API key in Settings.";

#[derive(Debug, PartialEq)]
pub(super) enum Step {
    More,
    /// A tool call started. Its arguments come with the end of the round.
    Tooling,
    /// Claude is waiting for these calls.
    Calls(Vec<Call>),
    /// The turn is over. Carries a reply the stream never showed.
    Done(Option<String>),
    Failed(String),
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

#[derive(Default)]
pub(super) struct Reader {
    pub said: String,
    calls: Vec<Call>,
    /// Message ids whose stream events arrived.
    streamed: HashSet<String>,
    /// Calls Claude Code answered by itself, such as a refused one.
    settled: HashSet<String>,
    /// A new message started after earlier text in this round.
    gap: bool,
    /// Error category and text from a synthetic assistant message.
    error: Option<(String, String)>,
}

impl Reader {
    pub fn read(&mut self, line: &Value, tools: &Tools, out: &mut Vec<StreamPiece>) -> Step {
        if line.get("parent_tool_use_id").is_some_and(|id| !id.is_null()) {
            return Step::More;
        }
        match text(line, "type") {
            "stream_event" => self.event(line, tools, out),
            "assistant" => self.assistant(line, tools, out),
            "user" => {
                for block in content(line) {
                    if text(block, "type") == "tool_result" {
                        let id = text(block, "tool_use_id");
                        self.settled.insert(id.to_string());
                        self.calls.retain(|call| call.id != id);
                    }
                }
                Step::More
            }
            "result" => self.result(line),
            "system" if !tools.is_empty() && bridge_failed(line) => Step::Failed(
                "Claude Code could not load TwanAgent’s tools. Check that your organization allows local MCP servers, or update Claude Code.".into(),
            ),
            _ => Step::More,
        }
    }

    fn say(&mut self, piece: &str, out: &mut Vec<StreamPiece>) {
        if piece.is_empty() {
            return;
        }
        if std::mem::take(&mut self.gap) && !self.said.is_empty() {
            self.said.push_str("\n\n");
            out.push(StreamPiece::Delta("\n\n".into()));
        }
        self.said.push_str(piece);
        out.push(StreamPiece::Delta(piece.to_string()));
    }

    fn event(&mut self, line: &Value, tools: &Tools, out: &mut Vec<StreamPiece>) -> Step {
        let event = &line["event"];
        match text(event, "type") {
            "message_start" => {
                self.streamed.insert(text(&event["message"], "id").to_string());
                self.gap = true;
            }
            "message_stop" if !self.calls.is_empty() => {
                return Step::Calls(std::mem::take(&mut self.calls));
            }
            _ => {}
        }
        match super::super::parse_sse_data(&event.to_string()) {
            Some(StreamPiece::Delta(piece)) => self.say(&piece, out),
            Some(piece @ StreamPiece::Reasoning(_)) => out.push(piece),
            Some(piece @ StreamPiece::Usage { .. }) => out.push(piece),
            Some(piece @ StreamPiece::ThinkingStart { .. }) => out.push(piece),
            Some(StreamPiece::ToolStart { name, .. }) if tools.original(&name).is_some() => {
                return Step::Tooling;
            }
            // Claude Code reports its own failures in the result.
            _ => {}
        }
        Step::More
    }

    fn assistant(&mut self, line: &Value, tools: &Tools, out: &mut Vec<StreamPiece>) -> Step {
        let message = &line["message"];
        let category = text(line, "error");
        let failed = !category.is_empty() || line["is_api_error_message"] == true;
        let body = content(line)
            .iter()
            .filter(|block| text(block, "type") == "text")
            .map(|block| text(block, "text"))
            .collect::<Vec<_>>()
            .join("");
        if failed {
            self.error = Some((category.to_string(), body));
            return Step::More;
        }
        let id = text(message, "id");
        let unseen = !self.streamed.contains(id) && text(message, "model") != "<synthetic>";
        if unseen {
            self.gap = true;
            let start = json!({ "type": "message_start", "message": { "usage": message["usage"] } });
            if let Some(piece @ StreamPiece::Usage { .. }) = super::super::parse_sse_data(&start.to_string()) {
                out.push(piece);
            }
        }
        let mut step = Step::More;
        for block in content(line) {
            match text(block, "type") {
                "text" if unseen => self.say(text(block, "text"), out),
                "thinking" if unseen && !text(block, "thinking").is_empty() => {
                    out.push(StreamPiece::Reasoning(text(block, "thinking").into()));
                }
                "tool_use" => {
                    let call = text(block, "id");
                    let Some(name) = tools.original(text(block, "name")) else { continue };
                    if call.is_empty() || self.settled.contains(call) || self.calls.iter().any(|row| row.id == call) {
                        continue;
                    }
                    let input = block.get("input").filter(|input| input.is_object()).cloned();
                    self.calls.push(Call { id: call.into(), name: name.into(), input: input.unwrap_or_else(|| json!({})) });
                    if unseen {
                        step = Step::Tooling;
                    }
                }
                _ => {}
            }
        }
        step
    }

    /// Calls from a reply that came without stream events. No `message_stop` ends that reply.
    pub fn unstreamed(&self, line: &Value) -> bool {
        !self.calls.is_empty()
            && text(line, "type") == "assistant"
            && !self.streamed.contains(text(&line["message"], "id"))
    }

    pub fn take_calls(&mut self) -> Vec<Call> {
        std::mem::take(&mut self.calls)
    }

    fn result(&mut self, line: &Value) -> Step {
        let subtype = text(line, "subtype");
        let body = text(line, "result");
        if line["is_error"] == true || subtype.starts_with("error") {
            let (category, said) = self.error.take().unwrap_or_default();
            let listed = line["errors"]
                .as_array()
                .map(|rows| rows.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            let detail = [body, said.as_str(), listed.as_str()]
                .into_iter()
                .find(|part| !part.trim().is_empty())
                .unwrap_or(subtype);
            return Step::Failed(failure(&category, line["api_error_status"].as_u64(), detail));
        }
        if self.said.trim().is_empty() && !body.trim().is_empty() {
            self.said = body.to_string();
            return Step::Done(Some(body.to_string()));
        }
        Step::Done(None)
    }
}

fn bridge_failed(line: &Value) -> bool {
    text(line, "subtype") == "init"
        && line["mcp_servers"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| {
                text(row, "name") == super::bridge::SERVER
                    && matches!(text(row, "status"), "failed" | "needs-auth" | "disabled")
            })
        })
}

fn content(line: &Value) -> &[Value] {
    line.pointer("/message/content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// The turn loop retries outage wording forever and folds the chat on context wording.
/// Claude Code has already retried, so only a real outage keeps that wording.
pub(super) fn failure(category: &str, status: Option<u64>, detail: &str) -> String {
    let detail: String = detail.trim().chars().take(600).collect();
    let lower = detail.to_lowercase();
    if category == "authentication_failed" || status == Some(401) || lower.contains("not logged in") || lower.contains("/login") {
        return SIGNED_OUT.into();
    }
    if lower.contains("context limit reached") || lower.contains("request too large") {
        return format!("Claude Code: prompt is too long. {detail}").replace("stopped", "ended");
    }
    if twanagent_service::compact::is_context_length_error(&detail) {
        return format!("Claude Code: {detail}");
    }
    if category == "model_not_found" {
        return "Your Claude plan or this version of Claude Code can’t use that model. Pick another model, or update Claude Code.".into();
    }
    let limited = category == "rate_limit"
        || category == "billing_error"
        || status == Some(429)
        || lower.contains("hit your")
        || lower.contains("usage limit")
        || lower.contains("limit reached");
    if limited {
        return format!("Claude usage limit reached. {}", calm(&detail));
    }
    let outage = matches!(category, "overloaded" | "server_error") || status.is_some_and(|code| code >= 500);
    if outage {
        return format!("Claude is temporarily unavailable. {detail}");
    }
    format!("Claude Code: {}", calm(&detail))
}

/// Reword what the turn loop would retry forever.
fn calm(detail: &str) -> String {
    if !twanagent_service::transient_provider_error(detail) {
        return detail.to_string();
    }
    let mut out = detail.to_string();
    for (from, to) in [
        ("rate limit", "usage limit"),
        ("Rate limit", "Usage limit"),
        ("Rate Limit", "Usage limit"),
        ("too many requests", "limit reached"),
        ("Too many requests", "Limit reached"),
        ("Too Many Requests", "Limit reached"),
        ("unavailable", "not available"),
        ("Unavailable", "Not available"),
        ("error 429", "status 429"),
        ("Error: 429", "status 429"),
    ] {
        out = out.replace(from, to);
    }
    if twanagent_service::transient_provider_error(&out) {
        return "Try again in a moment.".into();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Tools {
        Tools::new(&[json!({ "name": "read_file", "input_schema": { "type": "object" } })])
    }

    fn event(event: Value) -> Value {
        json!({ "type": "stream_event", "event": event, "parent_tool_use_id": null })
    }

    fn start(id: &str) -> Value {
        event(json!({ "type": "message_start", "message": { "id": id, "usage": { "input_tokens": 10, "output_tokens": 1 } } }))
    }

    fn delta(piece: &str) -> Value {
        event(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": piece } }))
    }

    fn whole(id: &str, block: Value) -> Value {
        json!({ "type": "assistant", "message": { "id": id, "model": "claude-x", "content": [block] } })
    }

    fn tool(id: &str, name: &str) -> Value {
        json!({ "type": "tool_use", "id": id, "name": name, "input": { "path": "a" } })
    }

    fn run(lines: &[Value]) -> (Reader, Vec<StreamPiece>, Step) {
        let (mut reader, mut out, tools) = (Reader::default(), Vec::new(), tools());
        for line in lines {
            let step = reader.read(line, &tools, &mut out);
            if !matches!(step, Step::More | Step::Tooling) {
                return (reader, out, step);
            }
        }
        (reader, out, Step::More)
    }

    #[test]
    fn a_reply_streams_once_and_ends_with_the_result() {
        let (reader, out, step) = run(&[
            start("m1"),
            delta("Hel"),
            delta("lo"),
            whole("m1", json!({ "type": "text", "text": "Hello" })),
            event(json!({ "type": "message_stop" })),
            json!({ "type": "result", "subtype": "success", "is_error": false, "result": "Hello" }),
        ]);
        assert_eq!(reader.said, "Hello");
        assert_eq!(step, Step::Done(None));
        assert!(matches!(out[0], StreamPiece::Usage { prompt_tokens: 10, .. }));
    }

    #[test]
    fn tool_calls_end_the_round_without_the_ones_claude_code_refused() {
        let (_, _, step) = run(&[
            start("m1"),
            whole("m1", tool("a", "mcp__twanagent__read_file")),
            whole("m1", tool("b", "mcp__twanagent__read_file")),
            whole("m1", tool("c", "Bash")),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "b" }] } }),
            event(json!({ "type": "message_stop" })),
        ]);
        assert_eq!(step, Step::Calls(vec![Call { id: "a".into(), name: "read_file".into(), input: json!({ "path": "a" }) }]));
    }

    #[test]
    fn a_second_message_in_one_round_is_kept_apart() {
        let (reader, _, _) = run(&[
            start("m1"),
            delta("One"),
            event(json!({ "type": "message_stop" })),
            start("m2"),
            delta("Two"),
        ]);
        assert_eq!(reader.said, "One\n\nTwo");
    }

    #[test]
    fn a_reply_without_stream_events_still_arrives() {
        let line = whole("m9", tool("a", "mcp__twanagent__read_file"));
        let (reader, _, _) = run(&[whole("m9", json!({ "type": "text", "text": "Hi" })), line.clone()]);
        assert_eq!(reader.said, "Hi");
        assert!(reader.unstreamed(&line));
    }

    #[test]
    fn failures_are_worded_for_the_turn_loop() {
        let (_, out, step) = run(&[
            json!({ "type": "assistant", "error": "authentication_failed", "message": { "model": "<synthetic>", "content": [{ "type": "text", "text": "Not logged in · Please run /login" }] } }),
            json!({ "type": "result", "subtype": "success", "is_error": true, "result": "Not logged in · Please run /login" }),
        ]);
        assert!(out.is_empty());
        assert_eq!(step, Step::Failed(SIGNED_OUT.into()));

        let retried = twanagent_service::transient_provider_error;
        for (category, status, detail) in [
            ("rate_limit", Some(429), "API Error: Rate limit reached"),
            ("rate_limit", None, "You've hit your limit · resets 3pm"),
            ("", Some(429), "Too many requests"),
            ("unknown", None, "Request timed out"),
            ("authentication_failed", Some(401), "nope"),
            ("model_not_found", Some(404), "nope"),
        ] {
            let message = failure(category, status, detail);
            assert!(!retried(&message), "{message}");
        }
        assert!(failure("rate_limit", None, "You've hit your limit · resets 3pm").contains("resets 3pm"));
        assert!(retried(&failure("overloaded", Some(529), "Overloaded")));
        assert!(twanagent_service::compact::is_context_length_error(&failure("invalid_request", Some(400), "Prompt is too long")));
        assert!(twanagent_service::compact::is_context_length_error(&failure("", None, "Context limit reached · /compact or /clear to continue")));
        let (_, _, step) = run(&[json!({ "type": "system", "subtype": "init", "mcp_servers": [{ "name": "twanagent", "status": "failed" }] })]);
        assert!(matches!(step, Step::Failed(_)));
    }
}
