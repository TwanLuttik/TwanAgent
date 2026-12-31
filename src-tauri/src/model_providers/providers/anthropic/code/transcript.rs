//! TwanAgent's transcript as Claude Code input. No I/O.

use std::collections::HashMap;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// Pictures from earlier turns that a new process gets again.
const HISTORY_IMAGES: usize = 6;

/// One transcript row, with its content in Messages API blocks.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Row {
    User(Vec<Value>),
    Assistant(Vec<Value>),
    Tool { id: String, content: Vec<Value> },
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Transcript {
    pub system: String,
    pub rows: Vec<Row>,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn blocks_of(message: &Value) -> Vec<Value> {
    let body = super::super::to_messages_body(&json!([message]), "", None, &Value::Null);
    body.pointer("/messages/0/content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub(super) fn text_block(text: impl Into<String>) -> Value {
    json!({ "type": "text", "text": text.into() })
}

impl Transcript {
    pub fn read(messages: &Value) -> Self {
        let mut out = Self::default();
        for message in messages.as_array().map(Vec::as_slice).unwrap_or(&[]) {
            match text(message, "role") {
                "system" => {
                    let body =
                        super::super::to_messages_body(&json!([message]), "", None, &Value::Null);
                    let part = text(&body, "system");
                    if !part.is_empty() {
                        if !out.system.is_empty() {
                            out.system.push_str("\n\n");
                        }
                        out.system.push_str(part);
                    }
                }
                "tool" => {
                    let blocks = blocks_of(message);
                    let Some(block) = blocks.first() else { continue };
                    let content = match &block["content"] {
                        Value::String(body) if !body.is_empty() => vec![text_block(body.as_str())],
                        Value::Array(parts) => parts.clone(),
                        _ => Vec::new(),
                    };
                    out.rows.push(Row::Tool {
                        id: text(block, "tool_use_id").to_string(),
                        content,
                    });
                }
                "assistant" => {
                    // Signed thinking belongs to the request that made it.
                    let mut plain = message.clone();
                    if let Some(map) = plain.as_object_mut() {
                        map.remove("thinking");
                        map.remove("content_blocks");
                    }
                    let blocks = blocks_of(&plain);
                    if !blocks.is_empty() {
                        out.rows.push(Row::Assistant(blocks));
                    }
                }
                _ => {
                    let blocks = blocks_of(message);
                    if !blocks.is_empty() {
                        out.rows.push(Row::User(blocks));
                    }
                }
            }
        }
        out
    }
}

fn joined(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter(|block| text(block, "type") == "text")
        .map(|block| text(block, "text"))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn call_ids(blocks: &[Value]) -> Vec<String> {
    blocks
        .iter()
        .filter(|block| text(block, "type") == "tool_use")
        .map(|block| text(block, "id").to_string())
        .collect()
}

fn is_media(block: &Value) -> bool {
    matches!(text(block, "type"), "image" | "document")
}

/// What the process answered last. The next request has to carry it back.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Reply {
    pub text: String,
    pub calls: Vec<String>,
}

impl Reply {
    fn matches(&self, blocks: &[Value]) -> bool {
        if call_ids(blocks) != self.calls {
            return false;
        }
        let saved = joined(blocks);
        // A silent reply is saved as "Done."
        saved.trim() == self.text.trim()
            || (self.text.trim().is_empty() && self.calls.is_empty() && saved.trim() == "Done.")
    }
}

/// The rows a process has already read.
#[derive(Debug, Clone, Default)]
pub(super) struct Seen {
    rows: Vec<[u8; 32]>,
    reply: Reply,
}

fn print(row: &Row) -> [u8; 32] {
    let mut hash = Sha256::new();
    let blocks = match row {
        Row::User(blocks) => {
            hash.update(b"u");
            blocks
        }
        Row::Assistant(blocks) => {
            hash.update(b"a");
            blocks
        }
        Row::Tool { id, content } => {
            hash.update(b"t");
            hash.update(id.as_bytes());
            content
        }
    };
    for block in blocks {
        hash.update([0u8]);
        hash.update(block.to_string().as_bytes());
    }
    hash.finalize().into()
}

/// The next input for a process that is still running.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Next {
    Prompt(Vec<Value>),
    Results(Vec<(String, Vec<Value>)>),
}

impl Seen {
    pub fn new(rows: &[Row], reply: Reply) -> Self {
        Self {
            rows: rows.iter().map(print).collect(),
            reply,
        }
    }

    /// `None` when this transcript does not carry on from what the process read.
    pub fn next(&self, rows: &[Row]) -> Option<Next> {
        let at = self.rows.len();
        if rows.len() <= at + 1 {
            return None;
        }
        if self.rows.iter().zip(rows).any(|(seen, row)| *seen != print(row)) {
            return None;
        }
        match &rows[at] {
            Row::Assistant(blocks) if self.reply.matches(blocks) => {}
            _ => return None,
        }
        let fresh = &rows[at + 1..];
        let mut prompt = Vec::new();
        let mut results: HashMap<&str, Vec<Value>> = HashMap::new();
        for row in fresh {
            match row {
                Row::User(blocks) => prompt.extend(blocks.iter().cloned()),
                Row::Tool { id, content } if self.reply.calls.contains(id) => {
                    results.insert(id, content.clone());
                }
                _ => return None,
            }
        }
        if self.reply.calls.is_empty() {
            return Some(Next::Prompt(prompt));
        }
        let mut out = Vec::new();
        for id in &self.reply.calls {
            out.push((id.clone(), results.remove(id.as_str())?));
        }
        // News that arrived while tools ran rides along with the last result.
        if let Some((_, last)) = out.last_mut() {
            last.extend(prompt);
        }
        Some(Next::Results(out))
    }
}

/// The first input for a new process. Earlier turns travel as a written record.
pub(super) fn opening(rows: &[Row]) -> Vec<Value> {
    let split = rows
        .iter()
        .rposition(|row| !matches!(row, Row::User(_)))
        .map_or(0, |at| at + 1);
    let (history, now) = rows.split_at(split);
    let mut out = Vec::new();
    if !history.is_empty() {
        out.extend(record(history));
    }
    for row in now {
        if let Row::User(blocks) = row {
            out.extend(blocks.iter().cloned());
        }
    }
    if now.is_empty() {
        out.push(text_block(
            "Continue the task from where the record above ends. The tool calls listed there already ran, so do not repeat them.",
        ));
    }
    out
}

fn record(rows: &[Row]) -> Vec<Value> {
    let media_total = rows
        .iter()
        .map(|row| match row {
            Row::User(blocks) | Row::Assistant(blocks) => blocks,
            Row::Tool { content, .. } => content,
        })
        .flatten()
        .filter(|block| is_media(block))
        .count();
    let mut skip = media_total.saturating_sub(HISTORY_IMAGES);
    let mut out = Vec::new();
    let mut buf = String::from(
        "This conversation started earlier. Here is the record of it so far.\n\n<conversation_record>\n",
    );
    let mut body = |blocks: &[Value], buf: &mut String, out: &mut Vec<Value>| {
        for block in blocks {
            match text(block, "type") {
                "text" => {
                    buf.push_str(text(block, "text"));
                    buf.push('\n');
                }
                "tool_use" => {
                    let name = text(block, "name");
                    buf.push_str(&format!("[Called tool {name} with {}]\n", block["input"]));
                }
                _ if is_media(block) => {
                    if skip > 0 {
                        skip -= 1;
                        buf.push_str("[An attachment that is no longer included]\n");
                    } else {
                        buf.push_str("[Attachment follows]");
                        out.push(text_block(std::mem::take(buf)));
                        out.push(block.clone());
                    }
                }
                _ => {}
            }
        }
    };
    let mut called: HashMap<String, String> = HashMap::new();
    for row in rows {
        match row {
            Row::User(blocks) => {
                buf.push_str("\n## User\n");
                body(blocks, &mut buf, &mut out);
            }
            Row::Assistant(blocks) => {
                for block in blocks {
                    if text(block, "type") == "tool_use" {
                        called.insert(text(block, "id").into(), text(block, "name").into());
                    }
                }
                buf.push_str("\n## Assistant\n");
                body(blocks, &mut buf, &mut out);
            }
            Row::Tool { id, content } => {
                let name = called.get(id).map(String::as_str).unwrap_or("tool");
                buf.push_str(&format!("\n## Result of {name}\n"));
                body(content, &mut buf, &mut out);
            }
        }
    }
    buf.push_str("\n</conversation_record>\n\nEnd of the record. What follows is new.");
    out.push(text_block(buf));
    out
}

/// Messages API blocks as MCP tool result content.
pub(super) fn mcp_content(blocks: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = blocks
        .iter()
        .filter_map(|block| {
            let data = block.pointer("/source/data").and_then(Value::as_str).unwrap_or("");
            let mime = block
                .pointer("/source/media_type")
                .and_then(Value::as_str)
                .unwrap_or("");
            match text(block, "type") {
                "text" if !text(block, "text").is_empty() => Some(text_block(text(block, "text"))),
                "image" => Some(json!({ "type": "image", "data": data, "mimeType": mime })),
                "document" => Some(json!({
                    "type": "resource",
                    "resource": { "uri": "file:///attachment.pdf", "mimeType": mime, "blob": data },
                })),
                _ => None,
            }
        })
        .collect();
    if out.is_empty() {
        out.push(text_block("(no output)"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(body: &str) -> Value {
        json!({ "role": "user", "content": body })
    }

    #[test]
    fn a_new_chat_sends_only_the_prompt() {
        let read = Transcript::read(&json!([
            { "role": "system", "content": "Be brief." },
            user("hello"),
        ]));
        assert_eq!(read.system, "Be brief.");
        assert_eq!(opening(&read.rows), vec![text_block("hello")]);
    }

    #[test]
    fn earlier_turns_travel_as_a_record() {
        let read = Transcript::read(&json!([
            user("look"),
            { "role": "assistant", "content": "", "tool_calls": [{ "id": "c1", "name": "read_file", "arguments": "{\"path\":\"a\"}" }] },
            { "role": "tool", "tool_call_id": "c1", "content": "forty-two" },
            { "role": "assistant", "content": "It says 42." },
            user("and now?"),
        ]));
        let sent = opening(&read.rows);
        assert_eq!(sent.len(), 2);
        let record = text(&sent[0], "text");
        assert!(record.contains("[Called tool read_file with {\"path\":\"a\"}]"), "{record}");
        assert!(record.contains("## Result of read_file\nforty-two"), "{record}");
        assert_eq!(sent[1], text_block("and now?"));

        let resumed = opening(&read.rows[..3]);
        assert!(text(&resumed[1], "text").starts_with("Continue the task"));
    }

    #[test]
    fn old_pictures_are_left_out_of_the_record() {
        let mut rows = Vec::new();
        for n in 0..HISTORY_IMAGES + 2 {
            rows.push(json!({ "role": "user", "content": "shot", "images": [{ "dataUrl": format!("data:image/png;base64,AAAA{n}") }] }));
        }
        rows.push(json!({ "role": "assistant", "content": "ok" }));
        rows.push(user("next"));
        let sent = opening(&Transcript::read(&Value::Array(rows)).rows);
        assert_eq!(sent.iter().filter(|block| is_media(block)).count(), HISTORY_IMAGES);
        assert!(text(&sent[0], "text").contains("no longer included"));
    }

    #[test]
    fn a_running_process_gets_only_what_is_new() {
        let first = Transcript::read(&json!([user("hi")]));
        let seen = Seen::new(&first.rows, Reply { text: "Hello\n".into(), calls: vec![] });
        let more = Transcript::read(&json!([user("hi"), { "role": "assistant", "content": "Hello" }, user("again")]));
        assert_eq!(seen.next(&more.rows), Some(Next::Prompt(vec![text_block("again")])));
        // The same request again, an edited past, and another reply all start over.
        assert_eq!(seen.next(&first.rows), None);
        let edited = Transcript::read(&json!([user("yo"), { "role": "assistant", "content": "Hello" }, user("again")]));
        assert_eq!(seen.next(&edited.rows), None);
        let other = Transcript::read(&json!([user("hi"), { "role": "assistant", "content": "Bye" }, user("again")]));
        assert_eq!(seen.next(&other.rows), None);
    }

    #[test]
    fn tool_results_go_back_to_their_calls() {
        let first = Transcript::read(&json!([user("go")]));
        let seen = Seen::new(&first.rows, Reply { text: String::new(), calls: vec!["a".into(), "b".into()] });
        let asked = json!({ "role": "assistant", "content": null, "tool_calls": [
            { "id": "a", "name": "git_status", "arguments": "{}" },
            { "id": "b", "name": "git_log", "arguments": "{}" },
        ] });
        let a = json!({ "role": "tool", "tool_call_id": "a", "content": "clean" });
        let b = json!({ "role": "tool", "tool_call_id": "b", "content": "none" });
        let partial = Transcript::read(&json!([user("go"), asked, a]));
        assert_eq!(seen.next(&partial.rows), None);
        let full = Transcript::read(&json!([user("go"), asked, b, a, user("news")]));
        assert_eq!(
            seen.next(&full.rows),
            Some(Next::Results(vec![
                ("a".into(), vec![text_block("clean")]),
                ("b".into(), vec![text_block("none"), text_block("news")]),
            ]))
        );
    }

    #[test]
    fn results_become_mcp_content() {
        assert_eq!(mcp_content(&[]), vec![text_block("(no output)")]);
        let read = Transcript::read(&json!([{ "role": "tool", "tool_call_id": "a", "content": "shot", "images": [{ "dataUrl": "data:image/png;base64,AAAA" }] }]));
        let Row::Tool { content, .. } = &read.rows[0] else { panic!() };
        assert_eq!(
            mcp_content(content),
            vec![text_block("shot"), json!({ "type": "image", "data": "AAAA", "mimeType": "image/png" })]
        );
    }
}
