//! Tools whose arguments the captain chat draws: plans, result cards, and quick
//! replies. The call itself is the record, so these only check its shape.

use serde_json::{json, Value};

pub(crate) const PLAN_STATES: [&str; 4] = ["todo", "active", "done", "skipped"];
const MAX_STEPS: usize = 12;
const MAX_CARD_CHARS: usize = 16_000;

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn rows<'a>(row: &'a Value, key: &str) -> &'a [Value] {
    row.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn s(d: &str) -> Value {
    json!({ "type": "string", "description": d })
}

fn list(d: &str, properties: Value, required: &[&str]) -> Value {
    json!({ "type": "array", "description": d, "items": { "type": "object", "properties": properties, "required": required } })
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({ "type": "function", "function": { "name": name, "description": description,
        "parameters": { "type": "object", "properties": properties, "required": required } } })
}

/// Tools a captain and its members share.
pub(crate) fn shared_defs() -> Vec<Value> {
    vec![
        tool("set_plan", "Show the user a checklist of the steps for this work, and keep it current. Send the whole list each time. The same title updates that plan in place; a new title starts another.",
            json!({
                "title": s("Short name of the goal."),
                "steps": list("Every step, in order. At most 12.", json!({
                    "text": s("A few words."),
                    "status": { "type": "string", "enum": PLAN_STATES },
                    "member": s("Optional name of the member doing this step."),
                }), &["text", "status"]),
            }), &["title", "steps"]),
        tool("show_card", "Show the user a result as an interactive card. Use one kind per call and fill only the matching list. Use real data only. Your reply should not repeat what the card shows.",
            json!({
                "kind": { "type": "string", "enum": ["stats", "chart", "findings", "files"] },
                "title": s("Short heading."),
                "note": s("Optional one-line takeaway."),
                "stats": list("For stats: up to 6 key numbers.", json!({
                    "label": s("What is measured."),
                    "value": s("The value with its unit, such as \"1.2s\" or \"98%\"."),
                    "change": s("Optional comparison, such as \"-30%\"."),
                    "tone": { "type": "string", "enum": ["good", "bad", "neutral"] },
                }), &["label", "value"]),
                "chart": { "type": "string", "enum": ["bar", "line"], "description": "For chart. Defaults to bar." },
                "unit": s("For chart: unit of the values."),
                "points": list("For chart: 2 to 40 values in order.", json!({
                    "label": s("Axis label."),
                    "value": { "type": "number" },
                }), &["label", "value"]),
                "findings": list("For findings: problems or proposals the user can pick from, most important first.", json!({
                    "title": s("One line."),
                    "detail": s("Optional explanation."),
                    "severity": { "type": "string", "enum": ["high", "medium", "low", "info"] },
                    "path": s("Optional file path, with :line when known."),
                }), &["title"]),
                "action": s("For findings: what to do with the picked ones, such as \"Fix\" or \"Build\". Defaults to \"Fix\"."),
                "files": list("For files: files worth opening.", json!({
                    "path": s("Path in the project."),
                    "note": s("Why it matters."),
                }), &["path"]),
            }), &["kind", "title"]),
    ]
}

pub(crate) fn replies_def() -> Value {
    tool("suggest_replies", "Offer the user up to 3 one-click follow-ups under your final reply. Call it just before that reply, when there is an obvious next step. Not for decisions you need: use ask_user for those.",
        json!({ "replies": { "type": "array", "items": { "type": "string" }, "description": "Short messages in the user's voice, such as \"Open a pull request\"." } }),
        &["replies"])
}

fn state(row: &Value) -> &str {
    match text(row, "status") {
        "" => "todo",
        other => other,
    }
}

/// Check one card call. `None` when `name` is not one of these tools.
pub(crate) fn check(name: &str, arguments: &str) -> Option<String> {
    if !matches!(name, "set_plan" | "show_card" | "suggest_replies") {
        return None;
    }
    let result = serde_json::from_str::<Value>(arguments).map_err(|_| "arguments are not valid JSON".to_string()).and_then(|args| {
        if arguments.len() > MAX_CARD_CHARS {
            return Err("this is too long to show. Shorten it.".into());
        }
        match name {
            "set_plan" => plan(&args),
            "show_card" => card(&args),
            _ => replies(&args),
        }
    });
    Some(result.unwrap_or_else(|error| format!("Error: {error}")))
}

fn plan(args: &Value) -> Result<String, String> {
    if text(args, "title").is_empty() {
        return Err("title is required".into());
    }
    let steps = rows(args, "steps");
    if steps.is_empty() || steps.len() > MAX_STEPS {
        return Err(format!("give between 1 and {MAX_STEPS} steps"));
    }
    for step in steps {
        if text(step, "text").is_empty() {
            return Err("every step needs text".into());
        }
        if !PLAN_STATES.contains(&state(step)) {
            return Err("status must be todo, active, done, or skipped".into());
        }
    }
    let done = steps.iter().filter(|step| matches!(state(step), "done" | "skipped")).count();
    Ok(format!("Plan shown: {done} of {} steps done.", steps.len()))
}

fn filled(args: &Value, key: &str, field: &str, min: usize, max: usize) -> Result<(), String> {
    let items = rows(args, key);
    if items.len() < min || items.len() > max {
        return Err(format!("{key} needs between {min} and {max} entries"));
    }
    if items.iter().any(|item| text(item, field).is_empty()) {
        return Err(format!("every entry in {key} needs {field}"));
    }
    Ok(())
}

fn card(args: &Value) -> Result<String, String> {
    if text(args, "title").is_empty() {
        return Err("title is required".into());
    }
    match text(args, "kind") {
        "stats" => {
            filled(args, "stats", "label", 1, 8)?;
            if rows(args, "stats").iter().any(|row| text(row, "value").is_empty() && !row["value"].is_number()) {
                return Err("every stat needs a value".into());
            }
        }
        "chart" => {
            filled(args, "points", "label", 2, 60)?;
            if rows(args, "points").iter().any(|row| row["value"].as_f64().is_none()) {
                return Err("every point needs a numeric value".into());
            }
        }
        "findings" => filled(args, "findings", "title", 1, 20)?,
        "files" => filled(args, "files", "path", 1, 20)?,
        _ => return Err("kind must be stats, chart, findings, or files".into()),
    }
    Ok("Card shown.".into())
}

fn replies(args: &Value) -> Result<String, String> {
    let count = rows(args, "replies").iter().filter(|row| row.as_str().is_some_and(|t| !t.trim().is_empty())).count();
    if count == 0 || count > 4 {
        return Err("give 1 to 3 replies".into());
    }
    Ok("They will appear under your reply. Now write that reply.".into())
}

/// The newest plan in a transcript while steps are still open, as lines for a prompt.
pub(crate) fn open_plan(messages: &[Value]) -> String {
    for (at, row) in messages.iter().enumerate().rev() {
        for call in rows(row, "tool_calls").iter().rev() {
            if text(call, "name") != "set_plan" {
                continue;
            }
            let shown = messages[at + 1..]
                .iter()
                .find(|next| text(next, "role") == "tool" && text(next, "tool_call_id") == text(call, "id"))
                .is_some_and(|next| text(next, "content").starts_with("Plan shown"));
            if !shown {
                continue;
            }
            let args: Value = serde_json::from_str(text(call, "arguments")).unwrap_or_default();
            let steps = rows(&args, "steps");
            if steps.iter().all(|step| matches!(state(step), "done" | "skipped")) {
                return String::new();
            }
            let mut out = format!("\"{}\"", text(&args, "title"));
            for step in steps {
                let who = text(step, "member");
                out.push_str(&format!("\n- [{}] {}{}", state(step), text(step, "text"), if who.is_empty() { String::new() } else { format!(" ({who})") }));
            }
            return out;
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_are_checked() {
        let run = |name: &str, args: Value| check(name, &args.to_string()).unwrap();
        assert!(check("read_file", "{}").is_none());
        assert_eq!(run("set_plan", json!({"title":"Ship","steps":[{"text":"a","status":"done"},{"text":"b","status":"todo"}]})), "Plan shown: 1 of 2 steps done.");
        assert!(run("set_plan", json!({"title":"Ship","steps":[{"text":"a","status":"maybe"}]})).starts_with("Error"));
        assert_eq!(run("show_card", json!({"kind":"chart","title":"t","points":[{"label":"a","value":1},{"label":"b","value":2.5}]})), "Card shown.");
        assert!(run("show_card", json!({"kind":"chart","title":"t","points":[{"label":"a","value":"x"},{"label":"b","value":2}]})).starts_with("Error"));
        assert_eq!(run("show_card", json!({"kind":"stats","title":"t","stats":[{"label":"a","value":3}]})), "Card shown.");
        assert!(run("show_card", json!({"kind":"findings","title":"t"})).starts_with("Error"));
        assert!(run("suggest_replies", json!({"replies":[]})).starts_with("Error"));
    }

    #[test]
    fn only_an_open_plan_is_recalled() {
        let call = |id: &str, status: &str, result: &str| {
            vec![
                json!({"role":"assistant","tool_calls":[{"id":id,"name":"set_plan","arguments":json!({"title":"Ship","steps":[{"text":"Build","status":status,"member":"Bo"}]}).to_string()}]}),
                json!({"role":"tool","tool_call_id":id,"content":result}),
            ]
        };
        let mut rows = call("1", "active", "Plan shown: 0 of 1 steps done.");
        rows.extend(call("2", "done", "Error: no"));
        assert_eq!(open_plan(&rows), "\"Ship\"\n- [active] Build (Bo)");
        rows.extend(call("3", "done", "Plan shown: 1 of 1 steps done."));
        assert_eq!(open_plan(&rows), "");
    }
}
