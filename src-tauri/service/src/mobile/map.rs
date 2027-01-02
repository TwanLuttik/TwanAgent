//! Stored transcripts as the normalized messages a phone sees. Captain chats
//! are laid out by `feed`; this maps a member's own transcript and the shared pieces.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::clean::{base_name, Cleaner};
use super::proto::*;
use crate::captain_plan as plan;

const TEXT_CHARS: usize = 32_000;
const LIVE_CHARS: usize = 16_000;

pub(crate) fn field<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

pub(crate) fn rows<'a>(row: &'a Value, key: &str) -> &'a [Value] {
    row.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn args(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or(Value::Null)
}

pub(crate) fn time(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw.trim()).ok().map(|t| t.timestamp_millis())
}

pub(crate) fn row_time(row: &Value) -> Option<i64> {
    ["finishedAt", "createdAt", "startedAt", "at", "created_at"].iter().find_map(|k| match row.get(*k)? {
        Value::String(s) => time(s),
        Value::Number(n) => n.as_i64().filter(|n| *n > 0).map(|n| if n < 100_000_000_000 { n * 1000 } else { n }),
        _ => None,
    })
}

pub(crate) fn content(row: &Value) -> String {
    match row.get("content") {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Array(parts)) => parts.iter().map(|p| field(p, "text")).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// The palette name, which tells apart gradients that start with the same color.
pub(crate) fn color_id(id: &str) -> Option<String> {
    const KNOWN: [&str; 10] = ["blue", "violet", "rose", "amber", "green", "cyan", "tide", "dusk", "flare", "aurora"];
    KNOWN.contains(&id).then(|| id.to_string())
}

/// Desktop avatar colors from src/lib/captain-avatar.ts.
pub(crate) fn color(id: &str) -> String {
    let (r, g, b) = match id {
        "violet" | "dusk" => (124, 92, 255),
        "rose" => (232, 84, 138),
        "amber" => (232, 160, 48),
        "green" => (46, 168, 112),
        "cyan" => (38, 176, 196),
        "flare" => (255, 112, 64),
        "aurora" => (64, 196, 168),
        other if other.len() == 7 && other.starts_with('#') && other[1..].chars().all(|c| c.is_ascii_hexdigit()) => {
            return other.to_lowercase();
        }
        _ => (52, 107, 241),
    };
    format!("#{r:02x}{g:02x}{b:02x}")
}

pub(crate) fn desktop_only(name: &str) -> bool {
    matches!(name, "request_credential" | "run_interactive")
}

fn hidden_tool(name: &str) -> bool {
    matches!(name, "set_plan" | "show_card" | "suggest_replies" | "ask_user" | "recall_work")
}

pub(crate) fn failed(result: &str) -> bool {
    let r = result.trim_start();
    ["Error:", "Skipped:", "Unknown tool:", "User skipped this command.", "The user declined:"].iter().any(|h| r.starts_with(h))
}

/// A short description. Never the raw arguments.
pub(crate) fn tool(c: &Cleaner, name: &str, raw: &str, status: &str) -> Tool {
    let a = args(raw);
    let file = base_name(field(&a, "path"));
    let with = |verb: &str, what: &str| if what.is_empty() { verb.to_string() } else { format!("{verb} {what}") };
    let (shown, label) = match name {
        "read_file" => (name, with("Read", &file)),
        "write_file" => (name, with("Write", &file)),
        "edit_file" => (name, with("Edit", &file)),
        "list_dir" => (name, with("List", if file.is_empty() { "files" } else { &file })),
        "grep" | "glob" => (name, "Search files".into()),
        "run_command" => (name, if field(&a, "description").is_empty() { "Run a command".into() } else { field(&a, "description").into() }),
        "web_search" => (name, "Search the web".into()),
        "browser_screenshot" => (name, "Take a screenshot".into()),
        "load_skill" => (name, with("Load skill", field(&a, "name"))),
        "assign" => (name, with("Assign", field(&a, "name"))),
        "message_member" => (name, with("Message", field(&a, "name"))),
        "stop_member" => (name, with("Stop", field(&a, "name"))),
        "remember" => (name, "Save a note".into()),
        "forget" => (name, "Forget a note".into()),
        "handoff" => (name, "Hand off work".into()),
        "follow_up" => (name, "Schedule a follow-up".into()),
        "create_routine" => (name, "Create a routine".into()),
        "remove_routine" => (name, "Remove a routine".into()),
        "set_job" => (name, "Update the job".into()),
        "create_child_captain" => (name, with("Start", if field(&a, "name").is_empty() { "a child captain" } else { field(&a, "name") })),
        "finish_job" => (name, "Finish the job".into()),
        "run_macro" => (name, "Run a macro".into()),
        "propose_macro" => (name, "Propose a macro".into()),
        "git_status" => (name, "Check git status".into()),
        "git_diff" => (name, "Read git diff".into()),
        "git_log" => (name, "Read git history".into()),
        "git_commit" => (name, "Commit changes".into()),
        "list_chats" | "read_chat" => (name, "Read other chats".into()),
        "request_credential" => (name, "Credential request (desktop only)".into()),
        "run_interactive" => (name, "Terminal session (desktop only)".into()),
        other if other.starts_with("mcp__") => {
            let rest = other.trim_start_matches("mcp__");
            let (server, what) = rest.split_once("__").unwrap_or((rest, ""));
            ("connector", format!("{server}: {}", what.replace('_', " ")))
        }
        other => {
            let words = other.replace('_', " ");
            let mut chars = words.chars();
            (other, chars.next().map(|f| f.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default())
        }
    };
    Tool { name: c.line(shown, 60), label: c.line(&label, 100), status: status.into() }
}

/// A turn's status line without raw command output or tool ids.
pub(crate) fn status(c: &Cleaner, raw: &str, max: usize) -> String {
    let raw = raw.trim();
    // `command_progress` appends the latest output line.
    let raw = match raw.split_once(" — ") {
        Some((head, _)) if head.starts_with("Running ") => head,
        _ => raw,
    };
    let shown = if let Some(name) = raw.strip_prefix("Using ").filter(|n| !n.contains(' ')) {
        match name {
            "set_plan" => "Updating the plan".to_string(),
            "show_card" => "Preparing a card".into(),
            "suggest_replies" => "Writing a reply".into(),
            "ask_user" => "Asking a question".into(),
            "recall_work" => "Recalling earlier work".into(),
            _ => tool(c, name, "", "running").label,
        }
    } else if let Some(rest) = raw.strip_prefix("MCP ") {
        format!("Using {}", rest.replace('_', " "))
    } else {
        raw.to_string()
    };
    c.line(&shown, max)
}

fn scalar(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().into(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn put(c: &Cleaner, out: &mut Map<String, Value>, from: &Value, key: &str) {
    let v = scalar(&from[key]);
    if !v.is_empty() {
        out.insert(key.into(), json!(c.cut(&v, 1000)));
    }
}

fn one_of(out: &mut Map<String, Value>, from: &Value, key: &str, allowed: &[&str]) {
    let v = field(from, key);
    if allowed.contains(&v) {
        out.insert(key.into(), json!(v));
    }
}

/// A card rebuilt from known fields only.
pub(crate) fn card(c: &Cleaner, raw: &str) -> Option<Card> {
    let a = args(raw);
    let kind = field(&a, "kind");
    let title = c.line(field(&a, "title"), 200);
    if title.is_empty() {
        return None;
    }
    let mut data = Map::new();
    data.insert("kind".into(), json!(kind));
    data.insert("title".into(), json!(title));
    put(c, &mut data, &a, "note");
    let (list, max, need): (&str, usize, &str) = match kind {
        "stats" => ("stats", 8, "label"),
        "chart" => ("points", 60, "label"),
        "findings" => ("findings", 20, "title"),
        "files" => ("files", 20, "path"),
        _ => return None,
    };
    let items: Vec<Value> = rows(&a, list)
        .iter()
        .take(max)
        .filter_map(|r| {
            let mut o = Map::new();
            put(c, &mut o, r, need);
            o.get(need)?;
            match kind {
                "stats" => {
                    put(c, &mut o, r, "value");
                    o.get("value")?;
                    put(c, &mut o, r, "change");
                    one_of(&mut o, r, "tone", &["good", "bad", "neutral"]);
                }
                "chart" => {
                    o.insert("value".into(), json!(r["value"].as_f64()?));
                }
                "findings" => {
                    put(c, &mut o, r, "detail");
                    put(c, &mut o, r, "path");
                    one_of(&mut o, r, "severity", &["high", "medium", "low", "info"]);
                }
                _ => put(c, &mut o, r, "note"),
            }
            Some(Value::Object(o))
        })
        .collect();
    if items.len() < if kind == "chart" { 2 } else { 1 } {
        return None;
    }
    match kind {
        "chart" => {
            one_of(&mut data, &a, "chart", &["bar", "line"]);
            put(c, &mut data, &a, "unit");
        }
        "findings" => put(c, &mut data, &a, "action"),
        _ => {}
    }
    data.insert(list.into(), Value::Array(items));
    Some(Card { kind: kind.into(), title, data: Value::Object(data) })
}

pub(crate) fn plan_of(c: &Cleaner, p: &plan::Plan) -> Plan {
    Plan {
        title: c.line(&p.title, 200),
        steps: p
            .steps
            .iter()
            .take(20)
            .map(|s| Step {
                text: c.cut(&s.text, 300),
                status: if crate::captain_cards::PLAN_STATES.contains(&s.status.as_str()) { s.status.clone() } else { "todo".into() },
                member: (!s.member.is_empty()).then(|| c.line(&s.member, 80)),
            })
            .collect(),
    }
}

/// The plan of the work in progress, or the one just finished.
pub(crate) fn current_plan(c: &Cleaner, messages: &[Value]) -> Option<Plan> {
    let latest = plan::plans(messages).pop()?;
    let from = plan::origin(messages).unwrap_or(0);
    (latest.at >= from || latest.open()).then(|| plan_of(c, &latest))
}

pub(crate) fn choice(c: &Cleaner, messages: &[Value]) -> Option<Choice> {
    let id = crate::captain::pending_ask_id(messages)?;
    let call = messages.iter().rev().flat_map(|r| rows(r, "tool_calls")).find(|k| field(k, "id") == id && field(k, "name") == "ask_user")?;
    let raw = field(call, "arguments");
    let ask = crate::captain::parse_ask_user(raw).ok()?;
    let a = args(raw);
    let wanted = scalar(&a["recommended"]).to_lowercase();
    let mut options: Vec<ChoiceOption> = Vec::new();
    let mut recommended = None;
    for (i, item) in rows(&a, "options").iter().enumerate() {
        let label = match item {
            Value::String(s) => s.trim().to_string(),
            Value::Object(_) => ["label", "text", "title", "value"].iter().find_map(|k| item[*k].as_str()).unwrap_or("").trim().into(),
            other => other.to_string(),
        };
        if label.is_empty() {
            continue;
        }
        let shown = c.cut(&label, 300);
        if options.iter().any(|o| o.label == shown) {
            continue;
        }
        let detail = [scalar(&a["details"][i]), scalar(&item["detail"]), scalar(&item["description"])].into_iter().find(|d| !d.is_empty());
        if recommended.is_none() && ((!wanted.is_empty() && label.to_lowercase() == wanted) || item["recommended"] == true) {
            recommended = Some(shown.clone());
        }
        options.push(ChoiceOption { label: shown, detail: detail.map(|d| c.cut(&d, 500)) });
    }
    Some(Choice { id, question: c.cut(&ask.question, 4000), multiple: a["multiple"] == true && options.len() > 1, options, recommended })
}

pub(crate) fn replies(c: &Cleaner, raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in rows(&args(raw), "replies").iter().filter_map(Value::as_str).map(|s| c.line(s, 200)) {
        if !s.is_empty() && !out.contains(&s) && out.len() < 4 {
            out.push(s);
        }
    }
    out
}

/// Whose transcript this is.
pub(crate) struct Voice<'a> {
    pub captain: &'a str,
    pub member: &'a str,
    pub member_id: &'a str,
    pub created: i64,
    pub running: bool,
}

/// Whether the automatic turn opened at `at` ends without anything to report.
pub(crate) fn quiet_turn(all: &[Value], at: usize) -> bool {
    for row in &all[at + 1..] {
        match field(row, "role") {
            "user" => return false,
            "assistant" => {}
            _ => continue,
        }
        let calls = rows(row, "tool_calls");
        if field(row, "author_kind") == "teammate" || calls.iter().any(|k| matches!(field(k, "name"), "ask_user" | "run_macro")) {
            return false;
        }
        let body = content(row);
        if !body.is_empty() && calls.is_empty() {
            return crate::captain_runtime::is_quiet(&body);
        }
    }
    false
}

/// Ids of calls in the latest round that have no result yet.
pub(crate) fn open_calls(all: &[Value]) -> Vec<String> {
    let Some(at) = all.iter().rposition(|r| matches!(field(r, "role"), "user" | "assistant") && field(r, "author_kind") != "teammate") else {
        return Vec::new();
    };
    rows(&all[at], "tool_calls")
        .iter()
        .map(|k| field(k, "id"))
        .filter(|id| !all[at..].iter().any(|r| field(r, "role") == "tool" && field(r, "tool_call_id") == *id))
        .map(str::to_string)
        .collect()
}

pub(crate) fn messages(c: &Cleaner, all: &[Value], v: &Voice) -> Vec<Message> {
    // Results matched in order, since some providers reuse call ids.
    let mut results: HashMap<(usize, usize), &str> = HashMap::new();
    let mut shots: HashMap<(usize, usize), &Value> = HashMap::new();
    let mut waiting: HashMap<&str, (usize, usize)> = HashMap::new();
    for (i, row) in all.iter().enumerate() {
        for (j, call) in rows(row, "tool_calls").iter().enumerate() {
            waiting.insert(field(call, "id"), (i, j));
        }
        if field(row, "role") == "tool" {
            if let Some(at) = waiting.remove(field(row, "tool_call_id")) {
                results.insert(at, field(row, "content"));
                if !rows(row, "images").is_empty() {
                    shots.insert(at, row);
                }
            }
        }
    }
    let last_own = all.iter().rposition(|r| matches!(field(r, "role"), "user" | "assistant") && field(r, "author_kind") != "teammate");
    let own_role = "member";
    let own_name = c.line(v.member, 80);
    let lead = c.line(v.captain, 80);
    let mut at = v.created;
    let mut out: Vec<Message> = Vec::new();
    // Whether the last message holds only tool calls. The phone draws a
    // message's tools above its text, so they join the text that follows them.
    let mut open_group = false;
    let mut suggestions: Vec<String> = Vec::new();
    let mut plans: Vec<(String, usize)> = Vec::new();
    let mut asked = String::new();
    let own = |out: &mut Vec<Message>, open: &mut bool, mut m: Message| match out.last_mut() {
        Some(prev) if std::mem::take(open) && m.role == own_role => {
            prev.text = m.text;
            prev.at = m.at;
            prev.suggestions = m.suggestions;
            prev.images.append(&mut m.images);
        }
        _ => out.push(m),
    };

    for (i, row) in all.iter().enumerate() {
        if let Some(t) = row_time(row) {
            at = t;
        }
        let kind = field(row, "author_kind");
        let who = field(row, "author_name");
        let msg = |suffix: &str, role: &str, author: &str, text: String| Message {
            id: format!("m{i}{suffix}"), role: role.into(), author: author.into(), text, at, ..Default::default()
        };
        match field(row, "role") {
            "user" => {
                let body = content(row);
                let images = super::images::list(c, row, v.member_id, true);
                if body.is_empty() && images.is_empty() {
                    continue;
                }
                open_group = false;
                suggestions.clear();
                asked.clear();
                let mut m = match kind {
                    "captain" | crate::captain::STEER => {
                        let name = if who.is_empty() || who == "Captain" { lead.clone() } else { c.line(who, 80) };
                        msg("", "captain", &name, c.cut(crate::captain_runtime::unmark_verify(row), TEXT_CHARS))
                    }
                    _ => msg("", "user", "You", c.cut(&body, TEXT_CHARS)),
                };
                m.images = images;
                out.push(m);
            }
            "assistant" => {
                let body = content(row);
                let calls = rows(row, "tool_calls");
                // The turn stores the question again after the call that asked it.
                let repeated = calls.is_empty() && !asked.is_empty() && body == asked;
                asked.clear();
                if !body.is_empty() && !repeated && !crate::captain_runtime::is_quiet(&body) {
                    let mut m = if row["error"] == true || body.starts_with(crate::turn::FAILURE_PREFIX) {
                        msg("", "system", "TwanAgent", c.cut(&body, 2000))
                    } else {
                        msg("", own_role, &own_name, c.cut(&body, TEXT_CHARS))
                    };
                    if calls.is_empty() {
                        m.suggestions = std::mem::take(&mut suggestions);
                    }
                    own(&mut out, &mut open_group, m);
                }
                for (j, call) in calls.iter().enumerate() {
                    let (name, raw) = (field(call, "name"), field(call, "arguments"));
                    let result = results.get(&(i, j)).copied();
                    let suffix = format!(".{j}");
                    match name {
                        "show_card" => {
                            if let Some(k) = result.filter(|r| r.starts_with("Card shown")).and_then(|_| card(c, raw)) {
                                out.push(Message { card: Some(k), ..msg(&suffix, own_role, &own_name, String::new()) });
                                open_group = false;
                            }
                        }
                        "set_plan" => {
                            let Some(p) = result.filter(|r| r.starts_with("Plan shown")).and_then(|_| plan::Plan::parse(raw)) else { continue };
                            let shown = plan_of(c, &p);
                            let k = Card { kind: "plan".into(), title: shown.title.clone(), data: json!(shown) };
                            // Later versions update the card where the plan first appeared.
                            let key = p.title.to_lowercase();
                            let earlier = plans.iter().rev().find(|(t, _)| *t == key).map(|(_, at)| *at).filter(|at| {
                                out[*at].card.as_ref().is_some_and(|k| rows(&k.data, "steps").iter().any(|s| matches!(field(s, "status"), "todo" | "active")))
                            });
                            match earlier {
                                Some(at) => out[at].card = Some(k),
                                None => {
                                    plans.push((key, out.len()));
                                    out.push(Message { card: Some(k), ..msg(&suffix, own_role, &own_name, String::new()) });
                                    open_group = false;
                                }
                            }
                        }
                        "suggest_replies" => {
                            if result.is_some_and(|r| r.starts_with("They will appear")) {
                                suggestions = replies(c, raw);
                            }
                        }
                        "ask_user" => {
                            if result.is_some_and(failed) {
                                continue;
                            }
                            if let Ok(q) = crate::captain::parse_ask_user(raw) {
                                if q.question != body {
                                    own(&mut out, &mut open_group, msg(&suffix, own_role, &own_name, c.cut(&q.question, 4000)));
                                }
                                asked = q.question;
                                open_group = false;
                            }
                        }
                        _ if hidden_tool(name) || name.is_empty() || result == Some(crate::captain::SKIPPED_FOR_ASK) => {}
                        _ if desktop_only(name) && result.is_none() && v.running => {
                            out.push(msg(&suffix, "system", "TwanAgent", desktop_notice(name).into()));
                            open_group = false;
                        }
                        _ => {
                            let status = match result {
                                Some(r) if failed(r) => "error",
                                Some(_) => "done",
                                None if v.running && last_own == Some(i) => "running",
                                None => "error",
                            };
                            let t = tool(c, name, raw, status);
                            let shots = shots.get(&(i, j)).map(|r| super::images::list(c, r, v.member_id, false)).unwrap_or_default();
                            match out.last_mut() {
                                Some(prev) if open_group && prev.tools.len() < 40 => {
                                    prev.tools.push(t);
                                    prev.images.extend(shots);
                                }
                                _ => {
                                    out.push(Message { tools: vec![t], images: shots, ..msg(&suffix, own_role, &own_name, String::new()) });
                                    open_group = true;
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

pub(crate) fn desktop_notice(name: &str) -> &'static str {
    if name == "run_interactive" {
        "A terminal session is waiting for you. Finish it in TwanAgent on your desktop."
    } else {
        "A credential is needed. Provide it in TwanAgent on your desktop."
    }
}

/// The latest thing worth previewing in a list.
pub(crate) fn preview(c: &Cleaner, tail: &[Value]) -> (String, bool) {
    for (i, row) in tail.iter().enumerate().rev() {
        let (role, kind) = (field(row, "role"), field(row, "author_kind"));
        if !matches!(role, "user" | "assistant") || kind == "wake" {
            continue;
        }
        let mut body = content(row);
        // The chat folds working notes away, so the list doesn't quote them.
        if role == "assistant" && kind != "teammate" && !body.is_empty() && super::feed::is_working_note(tail, i) {
            body.clear();
        }
        if body.is_empty() {
            if let Some(q) = rows(row, "tool_calls").iter().find(|k| field(k, "name") == "ask_user").and_then(|k| crate::captain::parse_ask_user(field(k, "arguments")).ok()) {
                body = q.question;
            } else {
                continue;
            }
        }
        if crate::captain_runtime::is_quiet(&body) || (kind == "teammate" && plan::lifecycle(&body)) {
            continue;
        }
        let bad = role == "assistant" && kind != "teammate" && (row["error"] == true || body.starts_with(crate::turn::FAILURE_PREFIX));
        let shown = if role == "user" && row["content"].is_string() { plan::body(row).to_string() } else { body };
        let head: String = shown.chars().take(600).collect();
        return (c.line(&head.replace(['*', '`', '#'], ""), 140), bad);
    }
    (String::new(), false)
}

pub(crate) fn live(c: &Cleaner, status: &str, text: &str, tools: &[(String, String)]) -> Live {
    let count = text.chars().count();
    let tail: String = if count > LIVE_CHARS { text.chars().skip(count - LIVE_CHARS).collect() } else { text.to_string() };
    let quiet = !tail.trim().is_empty() && (crate::captain_runtime::QUIET.starts_with(tail.trim()) || crate::captain_runtime::is_quiet(&tail));
    let status = match tools.iter().find(|(n, _)| desktop_only(n)) {
        Some((n, _)) => desktop_notice(n).to_string(),
        None => self::status(c, status, 140),
    };
    Live {
        running: true,
        status,
        text: if quiet { String::new() } else { c.text(&tail) },
        tools: tools.iter().filter(|(n, _)| !hidden_tool(n)).take(20).map(|(n, a)| tool(c, n, a, "running")).collect(),
        activity: String::new(),
    }
}

pub(crate) fn approval_title(action: &str) -> &'static str {
    match action {
        a if a.starts_with("Edit ") => "Edit a file",
        a if a.starts_with("Commit:") => "Commit changes",
        a if a.starts_with("Create routine") => "Create a routine",
        a if a.starts_with("Follow up") => "Schedule a follow-up",
        a if a.starts_with("Run macro") => "Run a macro",
        a if a.split(' ').next().is_some_and(|w| w.contains("__")) && a.contains(" {") => "Use a connector",
        _ => "Run a command",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, name: &str, a: Value) -> Value {
        json!({ "id": id, "name": name, "arguments": a.to_string() })
    }

    #[test]
    fn transcripts_are_normalized() {
        let c = Cleaner::new("/srv/app");
        let all = vec![
            json!({"role":"system","content":"SYSTEM PROMPT"}),
            json!({"role":"user","content":"Fix it","author_kind":"user","finishedAt":"2026-01-01T00:00:00Z"}),
            json!({"role":"assistant","content":"","tool_calls":[call("1","run_command",json!({"command":"cat RAWARGS","description":"Check logs"})), call("2","set_plan",json!({"title":"P","steps":[{"text":"a","status":"active"}]}))]}),
            json!({"role":"tool","tool_call_id":"1","content":"RAWOUTPUT"}),
            json!({"role":"tool","tool_call_id":"2","content":"Plan shown: 0 of 1 steps done."}),
            json!({"role":"assistant","content":"Found /srv/app/x.rs"}),
            json!({"role":"assistant","content":"","tool_calls":[call("3","show_card",json!({"kind":"stats","title":"T","stats":[{"label":"a","value":3}],"junk":"LEAK"})), call("4","suggest_replies",json!({"replies":["Ship"],"reply":"Done"}))]}),
            json!({"role":"tool","tool_call_id":"3","content":"Card shown."}),
            json!({"role":"tool","tool_call_id":"4","content":"They will appear under your reply."}),
            json!({"role":"assistant","content":"Done"}),
            json!({"role":"assistant","content":"NO_UPDATE"}),
            json!({"role":"assistant","content":"","tool_calls":[call("5","ask_user",json!({"question":"Which?","options":["A","B"],"details":["first"],"recommended":"b"}))]}),
        ];
        let out = messages(&c, &all, &Voice { captain: "Cap", member: "Mem", member_id: "mem", created: 1, running: false });
        let dump = serde_json::to_string(&out).unwrap();
        for bad in ["SYSTEM", "RAWARGS", "RAWOUTPUT", "LEAK", "Automatic", "NO_UPDATE", "/srv/app", "Working."] {
            assert!(!dump.contains(bad), "{bad}");
        }
        assert_eq!(out.len(), 7);
        assert_eq!(out[1].tools[0].label, "Check logs");
        assert_eq!(out[2].card.as_ref().unwrap().kind, "plan");
        assert_eq!((out[3].role.as_str(), out[3].text.as_str()), ("member", "Found x.rs"));
        assert_eq!(out[4].card.as_ref().unwrap().data["stats"][0]["value"], "3");
        assert_eq!(out[5].suggestions, ["Ship"]);
        let q = choice(&c, &all).unwrap();
        assert_eq!(q.recommended.as_deref(), Some("B"));
        assert_eq!(q.options[0].detail.as_deref(), Some("first"));
        assert_eq!(color("green"), "#2ea870");
        assert_eq!(color_id("tide").as_deref(), Some("tide"));
        assert_eq!(color_id("#123456"), None);
    }

    #[test]
    fn tools_lead_into_the_next_text_and_questions_show_once() {
        let c = Cleaner::new("/srv/app");
        let v = Voice { captain: "Cap", member: "Mem", member_id: "mem", created: 1, running: false };
        let mut all = vec![
            json!({"role":"user","content":"Go"}),
            json!({"role":"assistant","content":"Looking.","tool_calls":[call("1","read_file",json!({"path":"a.rs"}))]}),
            json!({"role":"tool","tool_call_id":"1","content":"x"}),
        ];
        let before = messages(&c, &all, &v);
        assert_eq!((before[1].text.as_str(), before[1].tools.len()), ("Looking.", 0));
        all.push(json!({"role":"assistant","content":"Found it."}));
        let after = messages(&c, &all, &v);
        assert_eq!((after[2].id.as_str(), after[2].text.as_str(), after[2].tools.len()), (before[2].id.as_str(), "Found it.", 1));

        all.push(json!({"role":"assistant","content":"","tool_calls":[call("2","ask_user",json!({"question":"Which?"})), call("3","grep",json!({}))]}));
        all.push(json!({"role":"tool","tool_call_id":"3","content":crate::captain::SKIPPED_FOR_ASK}));
        all.push(crate::captain::question_message("Which?"));
        let out = messages(&c, &all, &v);
        assert_eq!(out.len(), 4);
        assert_eq!(out[3].text, "Which?");

        all.push(json!({"role":"assistant","content":"","tool_calls":[call("6","browser_screenshot",json!({}))]}));
        all.push(json!({"role":"tool","tool_call_id":"6","content":"Captured https://example.com/ (10×10).","images":[{"id":"p","path":"/d/attachments/mem/p.png"}]}));
        all.push(json!({"role":"assistant","content":"Seen."}));
        let out = messages(&c, &all, &v);
        assert_eq!(out[4].images[0].member_id, "mem");
        assert_eq!(status(&c, "Running tests — secret output", 100), "Running tests");
        assert_eq!(status(&c, "Using set_plan", 100), "Updating the plan");
    }
}
