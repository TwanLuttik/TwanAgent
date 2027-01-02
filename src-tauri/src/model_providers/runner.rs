use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use tauri::{AppHandle, Emitter};
use tokio::time::timeout;

use super::event::{
    apply_thinking, apply_tool, claim_late_tool_delta, finished_thinking_indexed, finished_tools,
    tool_ids, StreamPiece, ThinkingAccum, ToolAccum,
};
use crate::error::{Error, Result};
use crate::workspace::types::{DevChatEvent, DevChatUsage};

/// Hold text and reasoning this long before emitting, unless the buffer is large.
pub const COALESCE_INTERVAL: Duration = Duration::from_millis(50);
/// Flush immediately once a pending buffer reaches this many bytes.
pub const COALESCE_MAX_BYTES: usize = 2048;
/// Shown while tool arguments stream in. The arguments themselves wait for the end.
pub const TOOLING_STATUS: &str = "Preparing a tool call";
/// Tell the local turn the stream is alive even when no text is shown.
const ALIVE_INTERVAL: Duration = Duration::from_secs(5);

pub fn http_client() -> &'static reqwest::Client {
    use std::sync::OnceLock;
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Append one SSE piece. Returns true when the buffer should be emitted now.
pub fn note_coalesced(pending: &mut String, piece: &str, last_emit: &mut Option<Instant>) -> bool {
    if piece.is_empty() {
        return false;
    }
    pending.push_str(piece);
    let due = match *last_emit {
        Some(at) => at.elapsed() >= COALESCE_INTERVAL,
        None => {
            *last_emit = Some(Instant::now());
            false
        }
    };
    due || pending.len() >= COALESCE_MAX_BYTES
}

fn split_progress(text: &str) -> Vec<String> {
    const PIECE: usize = 24;
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let mut end = rest.len().min(PIECE);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        if end == 0 {
            end = rest.len();
        }
        out.push(rest[..end].to_string());
        rest = &rest[end..];
    }
    out
}

pub fn take_coalesced(pending: &mut String) -> Option<String> {
    if pending.is_empty() {
        None
    } else {
        Some(std::mem::take(pending))
    }
}

pub struct StreamSession<'a> {
    app: &'a AppHandle,
    stream_id: &'a str,
    tools: ToolAccum,
    thinking: ThinkingAccum,
    /// Where Claude's blocks sat, so the next request sends them back in that order.
    order: twanagent_service::anthropic::BlockOrder,
    reasoning_items: Vec<serde_json::Value>,
    last_usage: Option<DevChatUsage>,
    cache_known: bool,
    emitted_text: bool,
    emitted_reasoning: bool,
    /// Deltas already flushed. The final message is compared with this plus anything still pending.
    streamed_text: String,
    pending_delta: String,
    pending_reasoning: String,
    last_delta_emit: Option<Instant>,
    last_reasoning_emit: Option<Instant>,
    /// Phase last told to the local turn for output it cannot see yet.
    noted_phase: &'static str,
}

impl<'a> StreamSession<'a> {
    pub fn new(app: &'a AppHandle, stream_id: &'a str) -> Self {
        Self {
            app,
            stream_id,
            tools: ToolAccum::default(),
            thinking: ThinkingAccum::default(),
            order: Default::default(),
            reasoning_items: Vec::new(),
            last_usage: None,
            cache_known: false,
            emitted_text: false,
            emitted_reasoning: false,
            streamed_text: String::new(),
            pending_delta: String::new(),
            pending_reasoning: String::new(),
            last_delta_emit: None,
            last_reasoning_emit: None,
            noted_phase: "",
        }
    }

    pub fn has_output(&self) -> bool {
        self.emitted_text || self.emitted_reasoning || !self.tools.rows.is_empty()
    }

    pub fn has_tools(&self) -> bool {
        !self.tools.rows.is_empty()
    }

    pub fn saw_text(&self) -> bool {
        self.emitted_text || !self.pending_delta.is_empty()
    }

    /// Text the deltas have produced, including a chunk that has not been flushed yet.
    pub fn streamed_text(&self) -> String {
        let mut all = self.streamed_text.clone();
        all.push_str(&self.pending_delta);
        all
    }

    pub fn saw_reasoning(&self) -> bool {
        self.emitted_reasoning || !self.pending_reasoning.is_empty()
    }

    pub fn push(&mut self, piece: StreamPiece) {
        let claimed = match &piece {
            StreamPiece::ToolDelta { index, partial } => {
                claim_late_tool_delta(&mut self.tools, &self.thinking, *index, partial)
            }
            _ => false,
        };
        if !claimed {
            apply_tool(&mut self.tools, &piece);
        }
        apply_thinking(&mut self.thinking, &piece);
        match &piece {
            StreamPiece::TextStart { .. } => self.order.text_start(),
            StreamPiece::Delta(text) => self.order.text(text),
            StreamPiece::ThinkingStart { index } | StreamPiece::RedactedThinking { index, .. } => {
                self.order.thinking_start(*index)
            }
            StreamPiece::ToolStart { index, .. } => self.order.tool_start(*index),
            _ => {}
        }
        let phase = match &piece {
            StreamPiece::ToolStart { name, .. } if !name.is_empty() => TOOLING_STATUS,
            StreamPiece::ThinkingStart { .. } => "Thinking",
            StreamPiece::Delta(_) | StreamPiece::Reasoning(_) => "",
            _ => self.noted_phase,
        };
        if phase != self.noted_phase && !phase.is_empty() {
            // Keep earlier text ahead of the new phase.
            self.flush();
            crate::workspace::chat::note_round_piece(self.stream_id, "status", phase);
        }
        self.noted_phase = phase;
        match piece {
            StreamPiece::Delta(text) => {
                if note_coalesced(&mut self.pending_delta, &text, &mut self.last_delta_emit) {
                    self.flush_delta();
                    self.last_delta_emit = Some(Instant::now());
                }
            }
            StreamPiece::Reasoning(text) => {
                if note_coalesced(
                    &mut self.pending_reasoning,
                    &text,
                    &mut self.last_reasoning_emit,
                ) {
                    self.flush_reasoning();
                    self.last_reasoning_emit = Some(Instant::now());
                }
            }
            StreamPiece::ReasoningItem(item) => {
                twanagent_service::openai::remember_output_item(&mut self.reasoning_items, &item);
            }
            StreamPiece::Usage {
                prompt_tokens,
                completion_tokens,
                cache_read_tokens,
                cache_creation_tokens,
            } => {
                if cache_read_tokens != u64::MAX && !self.cache_known {
                    self.cache_known = true;
                    crate::workspace::chat::note_round_piece(self.stream_id, crate::workspace::chat::CACHE_KNOWN, "1");
                }
                let prev = self.last_usage.as_ref();
                let (prompt_tokens, completion_tokens, cache_read_tokens, cache_creation_tokens) =
                    twanagent_service::anthropic::fold_usage(
                        prev.map(|usage| usage.prompt_tokens).unwrap_or(0),
                        prev.map(|usage| usage.completion_tokens).unwrap_or(0),
                        prev.map(|usage| usage.cache_read_tokens).unwrap_or(0),
                        prev.map(|usage| usage.cache_creation_tokens).unwrap_or(0),
                        prompt_tokens,
                        completion_tokens,
                        cache_read_tokens,
                        cache_creation_tokens,
                    );
                let usage = super::event::usage_event_with_cache(
                    prompt_tokens,
                    completion_tokens,
                    cache_read_tokens,
                    cache_creation_tokens,
                );
                let first = self.last_usage.is_none();
                self.last_usage = Some(usage.clone());
                if first {
                    self.emit(DevChatEvent {
                        stream_id: self.stream_id.into(),
                        kind: "usage".into(),
                        text: None,
                        tool_calls: None,
                        usage: Some(usage),
                        thinking: None,
                        reasoning_items: None,
                        content_blocks: None,
                        conversation: None,
                        epoch: 0,
                    });
                }
            }
            _ => {}
        }
    }

    pub fn flush(&mut self) {
        self.flush_delta();
        self.flush_reasoning();
    }

    pub fn finish(&mut self, text: Option<String>) {
        self.flush();
        let tool_calls = finished_tools(&self.tools);
        let indexed = finished_thinking_indexed(&self.thinking);
        let content_blocks = self.order.blocks(
            &indexed
                .iter()
                .filter_map(|(index, block)| Some((*index, serde_json::to_value(block).ok()?)))
                .collect::<Vec<_>>(),
            &tool_ids(&self.tools),
        );
        let thinking: Vec<_> = indexed.into_iter().map(|(_, block)| block).collect();
        let reasoning_items = std::mem::take(&mut self.reasoning_items);
        self.emit(DevChatEvent {
            stream_id: self.stream_id.into(),
            kind: "done".into(),
            text,
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            usage: self.last_usage.clone(),
            thinking: if thinking.is_empty() {
                None
            } else {
                Some(thinking)
            },
            reasoning_items: if reasoning_items.is_empty() {
                None
            } else {
                Some(reasoning_items)
            },
            content_blocks: if content_blocks.is_empty() {
                None
            } else {
                Some(content_blocks)
            },
            conversation: None,
            epoch: 0,
        });
    }

    fn flush_delta(&mut self) {
        let Some(text) = take_coalesced(&mut self.pending_delta) else {
            return;
        };
        self.emitted_text = true;
        self.streamed_text.push_str(&text);
        // The coalesced buffer is one paint. The local turn wants each piece so a
        // reloaded window can append it instead of replacing the reply.
        for piece in split_progress(&text) {
            crate::workspace::chat::note_round_piece(self.stream_id, "delta", &piece);
        }
        self.emit(DevChatEvent {
            stream_id: self.stream_id.into(),
            kind: "delta".into(),
            text: Some(text),
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            content_blocks: None,
            conversation: None,
            epoch: 0,
        });
    }

    fn flush_reasoning(&mut self) {
        let Some(text) = take_coalesced(&mut self.pending_reasoning) else {
            return;
        };
        self.emitted_reasoning = true;
        for piece in split_progress(&text) {
            crate::workspace::chat::note_round_piece(self.stream_id, "reasoning", &piece);
        }
        self.emit(DevChatEvent {
            stream_id: self.stream_id.into(),
            kind: "reasoning".into(),
            text: Some(text),
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            content_blocks: None,
            conversation: None,
            epoch: 0,
        });
    }

    fn emit(&self, event: DevChatEvent) {
        if event.kind != "delta" && event.kind != "reasoning" {
            crate::workspace::chat::publish_round_event(&event);
        }
        let _ = self.app.emit("dev-chat", event);
    }

    fn stopped(&mut self) {
        self.flush();
        self.emit(DevChatEvent {
            stream_id: self.stream_id.into(),
            kind: "error".into(),
            text: Some("Stopped.".into()),
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            content_blocks: None,
            conversation: None,
            epoch: 0,
        });
    }
}

/// A whole JSON completion, not an SSE stream. Once a `data:` line has arrived the
/// bytes are a stream, and a trailing fragment must not be parsed as a second reply.
fn json_completion_body(raw: &str, saw_sse: bool) -> Option<&str> {
    if saw_sse {
        return None;
    }
    let body = raw.trim();
    if body.starts_with('{') && body.ends_with('}') {
        Some(body)
    } else {
        None
    }
}

struct FailureView {
    saw_text: bool,
    saw_reasoning: bool,
    has_output: bool,
}

/// `Ok(true)` finishes the round. `Err` aborts it so tools do not run.
fn absorb_failed(view: &FailureView, tools: &mut ToolAccum, message: String) -> Result<bool> {
    // Reasoning and a partial tool call are not a reply. Only real text may finish the round,
    // and that finish must not execute tool calls from the failed stream.
    let _ = (view.saw_reasoning, view.has_output);
    if view.saw_text {
        tools.rows.clear();
        Ok(true)
    } else {
        Err(Error::Other(message))
    }
}

/// `Ok(true)` means the round should finish. A failure with no output is `Err`,
/// so a provider error is not saved as an empty reply.
fn absorb_piece(session: &mut StreamSession, piece: StreamPiece) -> Result<bool> {
    match piece {
        StreamPiece::Failed(message) => absorb_failed(
            &FailureView {
                saw_text: session.saw_text(),
                saw_reasoning: session.saw_reasoning(),
                has_output: session.has_output(),
            },
            &mut session.tools,
            message,
        ),
        StreamPiece::Stop => Ok(true),
        other => {
            session.push(other);
            Ok(false)
        }
    }
}

fn feed_pieces(
    session: &mut StreamSession,
    parse: &mut impl FnMut(&str) -> Vec<StreamPiece>,
    data: &str,
) -> Result<bool> {
    let mut stop = false;
    for piece in parse(data) {
        if absorb_piece(session, piece)? {
            stop = true;
        }
    }
    Ok(stop)
}

fn finish_session(
    session: &mut StreamSession,
    parse: &mut impl FnMut(&str) -> Vec<StreamPiece>,
    on_stop: &mut impl FnMut(&mut StreamSession) -> Option<String>,
    raw: &str,
    saw_sse: bool,
) -> Result<()> {
    session.flush();
    if let Some(body) = json_completion_body(raw, saw_sse) {
        let _ = feed_pieces(session, parse, body)?;
    }
    let text = on_stop(session);
    session.finish(text);
    Ok(())
}

/// Run `work` until it finishes or `cancel` is set.
/// Dropping `work` aborts an in-flight HTTP send, so Stop does not wait for the first byte.
pub async fn until_stopped<T>(
    cancel: &AtomicBool,
    work: impl std::future::Future<Output = T>,
) -> std::result::Result<T, ()> {
    tokio::pin!(work);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(());
        }
        tokio::select! {
            biased;
            result = &mut work => return Ok(result),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    }
}

/// Drive one HTTP stream. `parse` turns each `data:` payload into zero or more pieces.
/// A decode error after any output finishes the turn instead of failing it.
/// A JSON body with no `data:` lines is one completion. Dropping it used to look empty.
pub async fn consume_sse(
    app: &AppHandle,
    stream_id: &str,
    resp: reqwest::Response,
    cancel: Arc<AtomicBool>,
    mut parse: impl FnMut(&str) -> Vec<StreamPiece>,
    mut on_stop: impl FnMut(&mut StreamSession) -> Option<String>,
) -> Result<()> {
    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut raw = String::new();
    let mut saw_sse = false;
    let mut session = StreamSession::new(app, stream_id);
    let mut alive = Instant::now();
    loop {
        let holding = !session.pending_delta.is_empty() || !session.pending_reasoning.is_empty();
        // A quiet socket used to ignore Stop until the next byte. Poll the flag instead.
        let wait = if holding { COALESCE_INTERVAL } else { Duration::from_millis(100) };
        let next = timeout(wait, stream.next()).await;
        let chunk = match next {
            Ok(Some(chunk)) => chunk,
            Ok(None) => {
                return finish_session(&mut session, &mut parse, &mut on_stop, &raw, saw_sse)
            }
            Err(_) => {
                if cancel.load(Ordering::Relaxed) {
                    session.stopped();
                    return Ok(());
                }
                // Held text used to wait for the next chunk, or for the end of the round.
                session.flush();
                continue;
            }
        };
        if alive.elapsed() >= ALIVE_INTERVAL {
            alive = Instant::now();
            crate::workspace::chat::note_round_piece(stream_id, "alive", "1");
        }
        if cancel.load(Ordering::Relaxed) {
            session.stopped();
            return Ok(());
        }
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(err) => {
                session.flush();
                if session.has_output() || session.saw_text() || session.saw_reasoning() {
                    let text = on_stop(&mut session);
                    session.finish(text);
                    return Ok(());
                }
                return Err(Error::Other(format!("error decoding response body: {err}")));
            }
        };
        let text = String::from_utf8_lossy(&chunk);
        if !saw_sse && raw.len() < 4_000_000 {
            raw.push_str(&text);
        }
        buf.push_str(&text);
        while let Some(idx) = buf.find('\n') {
            let line = buf[..idx].trim().to_string();
            buf.drain(..=idx);
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            saw_sse = true;
            raw.clear();
            let data = data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                return finish_session(&mut session, &mut parse, &mut on_stop, &raw, true);
            }
            if feed_pieces(&mut session, &mut parse, data)? {
                let text = on_stop(&mut session);
                session.finish(text);
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_pieces_stay_buffered_until_the_interval_elapses() {
        let mut pending = String::new();
        let mut last = None;
        assert!(!note_coalesced(&mut pending, "Hel", &mut last));
        assert_eq!(pending, "Hel");
        assert!(last.is_some());
        assert!(!note_coalesced(&mut pending, "lo", &mut last));
        assert_eq!(pending, "Hello");
    }

    #[test]
    fn piece_after_the_interval_flushes_the_previous_buffer() {
        let mut pending = String::new();
        let mut last = Some(Instant::now() - COALESCE_INTERVAL);
        assert!(note_coalesced(&mut pending, "lo", &mut last));
        assert_eq!(pending, "lo");
    }

    #[test]
    fn large_buffer_flushes_immediately() {
        let mut pending = "x".repeat(COALESCE_MAX_BYTES - 1);
        let mut last = None;
        assert!(!note_coalesced(&mut pending, "", &mut last));
        assert!(last.is_none());
        assert!(note_coalesced(&mut pending, "yy", &mut last));
        assert!(pending.len() >= COALESCE_MAX_BYTES);
    }

    #[test]
    fn flush_now_sends_whatever_is_pending() {
        let mut pending = String::from("held");
        assert_eq!(take_coalesced(&mut pending), Some("held".into()));
        assert!(pending.is_empty());
        assert_eq!(take_coalesced(&mut pending), None);
    }

    #[test]
    fn a_json_body_is_a_completion_only_when_no_sse_arrived() {
        assert_eq!(
            json_completion_body("  {\"choices\":[]}  ", false),
            Some("{\"choices\":[]}")
        );
        assert_eq!(json_completion_body("{\"choices\":[]}", true), None);
        assert_eq!(json_completion_body("data: {\"choices\":[]}", false), None);
        assert_eq!(json_completion_body("", false), None);
    }

    #[test]
    fn failure_after_reasoning_is_an_error() {
        let mut tools = ToolAccum::default();
        let err = absorb_failed(
            &FailureView {
                saw_text: false,
                saw_reasoning: true,
                has_output: true,
            },
            &mut tools,
            "stream broke".into(),
        )
        .unwrap_err();
        assert!(err.to_string().contains("stream broke"));
    }

    #[test]
    fn failure_after_text_does_not_finish_with_a_tool_call() {
        let mut tools = ToolAccum::default();
        apply_tool(
            &mut tools,
            &StreamPiece::ToolStart {
                index: 0,
                id: "call_1".into(),
                name: "run_command".into(),
            },
        );
        let finish = absorb_failed(
            &FailureView {
                saw_text: true,
                saw_reasoning: false,
                has_output: true,
            },
            &mut tools,
            "stream broke".into(),
        )
        .unwrap();
        assert!(finish);
        assert!(
            finished_tools(&tools).is_empty(),
            "a failed stream must not execute tool calls"
        );
    }

    #[test]
    fn empty_pieces_do_not_flush_or_change_the_buffer() {
        let mut pending = String::from("stay");
        let mut last = Some(Instant::now() - COALESCE_INTERVAL - Duration::from_millis(10));
        let before = last;
        assert!(!note_coalesced(&mut pending, "", &mut last));
        assert_eq!(pending, "stay");
        assert_eq!(last, before);
    }
}
