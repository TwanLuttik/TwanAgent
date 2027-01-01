//! The shape of a captain channel as the model reads it.
//!
//! The stored channel is in arrival order: a member's post can land between a
//! tool call and its result, and the answer to `ask_user` is stored after the
//! user's message. Providers want every result right behind its call. The
//! stored rows stay as they are; only this copy is rearranged.

use std::collections::HashMap;

use serde_json::{json, Value};

/// Opens every member report in the model copy. The captain brief names it.
pub(crate) const REPORT_HEAD: &str = "[Report from team member";
const UNFINISHED: &str = "Error: the command did not finish.";
const UNANSWERED: &str = "The user has not answered this question.";

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn calls(row: &Value) -> &[Value] {
    if text(row, "role") != "assistant" {
        return &[];
    }
    row.get("tool_calls")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// True when these rows can only come from a captain channel.
/// A member's own transcript opens with a user row from the captain and does not count.
pub(crate) fn is_channel(rows: &[Value]) -> bool {
    rows.iter().any(|row| match (text(row, "role"), text(row, "author_kind")) {
        ("user", kind) if kind == "user" || crate::captain_runtime::is_auto_author(kind) => true,
        ("assistant", "teammate" | "captain") => true,
        _ => calls(row).iter().any(|call| text(call, "name") == "ask_user"),
    })
}

pub(crate) fn is_report(row: &Value) -> bool {
    text(row, "role") == "assistant" && text(row, "author_kind") == "teammate"
}

pub(crate) fn is_followup(row: &Value) -> bool {
    text(row, "role") == "user" && text(row, "author_kind") == "wake"
}

/// A later message to a member, which carries on with the same task.
pub(crate) fn is_steer(row: &Value) -> bool {
    text(row, "role") == "user" && matches!(text(row, "author_kind"), crate::captain::STEER | crate::captain::STEER_USER)
}

pub(crate) fn steer_for_model(row: &Value) -> Value {
    let who = if text(row, "author_kind") == crate::captain::STEER_USER { "the user" } else { "the captain" };
    json!({
        "role": "user",
        "content": format!("[New message from {who} about your task. Keep what still applies, adjust to this, and finish with a fresh report.]\n\n{}", crate::captain_runtime::unmark_verify(row)),
    })
}

pub(crate) fn author(row: &Value) -> &str {
    let name = text(row, "author_name").trim();
    if name.is_empty() {
        "Teammate"
    } else {
        name
    }
}

/// A report reaches the model as incoming text, so it is not mistaken for the
/// captain's own words and never ends the prompt on an assistant turn.
pub(crate) fn report_for_model(row: &Value) -> Option<Value> {
    let body = text(row, "content").trim();
    if body.is_empty() {
        return None;
    }
    Some(json!({
        "role": "user",
        "content": format!("{REPORT_HEAD} {}. Not a message from the user.]\n\n{body}", author(row)),
    }))
}

fn question(call: &Value) -> Option<String> {
    if text(call, "name") != "ask_user" {
        return None;
    }
    crate::captain::parse_ask_user(text(call, "arguments"))
        .ok()
        .map(|ask| ask.question)
}

pub(crate) struct Shaped {
    pub row: Value,
    /// Where `row` sat before shaping.
    pub at: usize,
    /// The user's message that answered an `ask_user` call.
    pub answers: bool,
}

/// Results move up behind their calls. Everything that sat between them keeps
/// its order and follows. A call without a result gets one, and a result whose
/// call was folded away is left out.
pub(crate) fn shape(rows: &[Value]) -> Vec<Shaped> {
    // Where each call's result is, keyed by (row of the call, index of the call).
    let mut open: HashMap<&str, (usize, usize)> = HashMap::new();
    let mut found: HashMap<(usize, usize), usize> = HashMap::new();
    for (at, row) in rows.iter().enumerate() {
        for (slot, call) in calls(row).iter().enumerate() {
            open.insert(text(call, "id"), (at, slot));
        }
        if text(row, "role") == "tool" {
            if let Some(key) = open.remove(text(row, "tool_call_id")) {
                found.insert(key, at);
            }
        }
    }

    let mut answers = vec![false; rows.len()];
    let mut repeated = vec![false; rows.len()];
    for (at, row) in rows.iter().enumerate() {
        for (slot, call) in calls(row).iter().enumerate() {
            let Some(asked) = question(call) else {
                continue;
            };
            let result = found.get(&(at, slot)).copied();
            let end = result.unwrap_or(rows.len());
            let between = at + 1..end;
            if let Some(line) = between.clone().find(|&i| {
                text(&rows[i], "role") == "assistant"
                    && text(&rows[i], "author_kind") == "captain"
                    && text(&rows[i], "content").trim() == asked
            }) {
                repeated[line] = true;
            }
            if let Some(result) = result {
                let answer = text(&rows[result], "content").trim();
                if let Some(line) = between.rev().find(|&i| {
                    text(&rows[i], "role") == "user" && text(&rows[i], "content").trim() == answer
                }) {
                    answers[line] = true;
                }
            }
        }
    }

    let mut out = Vec::with_capacity(rows.len());
    for (at, row) in rows.iter().enumerate() {
        if text(row, "role") == "tool" || repeated[at] {
            continue;
        }
        out.push(Shaped { row: row.clone(), at, answers: answers[at] });
        for (slot, call) in calls(row).iter().enumerate() {
            let result = match found.get(&(at, slot)) {
                Some(&index) => rows[index].clone(),
                None => json!({
                    "role": "tool",
                    "tool_call_id": text(call, "id"),
                    "content": if question(call).is_some() { UNANSWERED } else { UNFINISHED },
                }),
            };
            out.push(Shaped { row: result, at, answers: false });
        }
    }
    out
}
