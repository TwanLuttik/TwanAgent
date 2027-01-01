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

/// The post that marks a member's start. The chat and analytics read it; the
/// model learns the same from the tool result and its status note.
pub(crate) fn is_start(body: &str) -> bool {
    let body = body.trim();
    body.eq_ignore_ascii_case("working.") || body.eq_ignore_ascii_case("working")
}

/// A report reaches the model as incoming text, so it is not mistaken for the
/// captain's own words and never ends the prompt on an assistant turn.
pub(crate) fn report_for_model(row: &Value) -> Option<Value> {
    let body = text(row, "content").trim();
    if body.is_empty() || is_start(body) {
        return None;
    }
    Some(json!({
        "role": "user",
        "content": format!("{REPORT_HEAD} {}. Not a message from the user.]\n\n{body}", author(row)),
    }))
}

fn is_result(row: &Value) -> bool {
    let body = text(row, "content").trim();
    is_report(row) && !body.is_empty() && !crate::captain_plan::lifecycle(body)
}

/// Rows of the reports the follow-up at `at` is about, oldest first: all that
/// came in since the turn before it began, and the latest of each member it names.
pub(crate) fn concerned(rows: &[Value], at: usize) -> Vec<usize> {
    let wake = &rows[at];
    if !is_followup(wake) {
        return Vec::new();
    }
    let retry = |row: &Value| is_followup(row) && text(row, "content").starts_with(crate::captain_runtime::RETRY_HEAD);
    // A retry is about the same reports as the turn it repeats.
    let mut end = at;
    while retry(&rows[end]) {
        match rows[..end].iter().rposition(|row| text(row, "role") == "user") {
            Some(before) if is_followup(&rows[before]) => end = before,
            _ => break,
        }
    }
    let from = rows[..end].iter().rposition(|row| text(row, "role") == "user").map_or(0, |i| i + 1);
    let mut out: Vec<usize> = (from..at).filter(|&i| is_result(&rows[i])).collect();
    let labels = format!(", {}, ", text(wake, "author_name"));
    let body = text(wake, "content").split_once("]\n\n").map_or(text(wake, "content"), |(_, body)| body);
    let mut seen: Vec<&str> = Vec::new();
    for i in (0..at).rev() {
        if !is_result(&rows[i]) {
            continue;
        }
        let name = author(&rows[i]);
        if seen.contains(&name) {
            continue;
        }
        seen.push(name);
        let named = labels.contains(&format!(", {name}, "))
            || [" has finished.", " failed before finishing", " ran out of steps", " was stopped before"].iter().any(|end| {
                let said = format!("{name}{end}");
                body.starts_with(&said) || body.contains(&format!("\n{said}"))
            });
        if i < from && named {
            out.push(i);
        }
    }
    out.sort_unstable();
    out
}

/// Reports folded away at `through` that a follow-up around the cut still
/// needs, each group with the row it belongs in front of.
pub(crate) fn carried(rows: &[Value], through: usize) -> Vec<(usize, Vec<Value>)> {
    let is_turn = |row: &Value| text(row, "role") == "user";
    let closes = |row: &Value| text(row, "role") == "assistant" && !is_report(row) && calls(row).is_empty() && !text(row, "content").trim().is_empty();
    let mut taken: Vec<usize> = Vec::new();
    let mut out = Vec::new();
    let mut add = |at: usize, found: Vec<usize>| {
        let found: Vec<usize> = found.into_iter().filter(|&i| i < through && !taken.contains(&i)).collect();
        if !found.is_empty() {
            out.push((at, found.iter().map(|&i| rows[i].clone()).collect()));
            taken.extend(found);
        }
    };
    // The cut fell inside a follow-up's turn.
    if let Some(at) = rows[..through].iter().rposition(is_turn).filter(|&at| is_followup(&rows[at])) {
        if !rows[at..through].iter().any(closes) {
            let mut found = concerned(rows, at);
            found.extend((at..through).filter(|&i| is_result(&rows[i])));
            add(through, found);
        }
    }
    if let Some(at) = rows[through..].iter().position(is_turn).map(|i| through + i) {
        add(at, concerned(rows, at));
    }
    out
}

/// Opens the id of a call the app recorded for the captain.
pub(crate) const APP_CALL: &str = "app_";

/// Such a call as the model reads it: a note, so providers never see a tool
/// call the model didn't make.
fn app_note(call: &Value, result: &str) -> Value {
    let why = result.split_once('\n').map_or("", |(_, rest)| rest.trim());
    let plan = crate::captain_plan::Plan::parse(text(call, "arguments")).map(|p| p.render()).unwrap_or_default();
    json!({ "role": "user", "author_kind": "wake", "content": format!("[The app updated your plan. Not a message from the user.] {why}\n{plan}") })
}

pub(crate) fn by_app(row: &Value) -> bool {
    matches!(calls(row), [call] if text(call, "id").starts_with(APP_CALL) && text(call, "name") == "set_plan")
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
        if by_app(row) {
            if let Some(&index) = found.get(&(at, 0)) {
                let note = app_note(&calls(row)[0], text(&rows[index], "content"));
                out.push(Shaped { row: note, at, answers: false });
            }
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
