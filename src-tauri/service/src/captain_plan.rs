//! What a captain's or member's transcript says about the work in progress.
//!
//! Plans live only in `set_plan` calls and member progress only in channel
//! posts. This reads both back, so the prompt, the guards on `set_plan`, and
//! the record kept through compaction all agree.

use std::collections::HashMap;

use serde_json::Value;

use crate::captain_context as channel;

pub(crate) const LIMIT_NOTE: &str = "Automatic follow-ups are at their limit.";
/// Opens the report of a run that used up its steps.
pub(crate) const CUT_SHORT: &str = "Stopped early at the step limit";

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn rows<'a>(row: &'a Value, key: &str) -> &'a [Value] {
    row.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

pub(crate) fn same(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

pub(crate) fn cut(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

fn flat(text: &str, max: usize) -> String {
    cut(&text.split_whitespace().collect::<Vec<_>>().join(" "), max)
}

/// The opening paragraph of a task or report.
pub(crate) fn lead(text: &str, max: usize) -> String {
    flat(text.trim().split("\n\n").next().unwrap_or(""), max)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Step {
    pub text: String,
    pub status: String,
    pub member: String,
}

impl Step {
    pub fn open(&self) -> bool {
        !matches!(self.status.as_str(), "done" | "skipped")
    }

    pub fn line(&self) -> String {
        let who = if self.member.is_empty() { String::new() } else { format!(" ({})", self.member) };
        format!("- [{}] {}{who}", self.status, self.text)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    pub title: String,
    pub steps: Vec<Step>,
    /// Row of the call that started this plan.
    pub since: usize,
    /// Row of its latest update.
    pub at: usize,
}

impl Plan {
    pub fn parse(arguments: &str) -> Option<Plan> {
        let args: Value = serde_json::from_str(arguments).ok()?;
        let title = text(&args, "title").to_string();
        let steps: Vec<Step> = rows(&args, "steps")
            .iter()
            .filter(|row| !text(row, "text").is_empty())
            .map(|row| Step {
                text: text(row, "text").into(),
                status: match text(row, "status") {
                    "" => "todo".into(),
                    other => other.into(),
                },
                member: text(row, "member").into(),
            })
            .collect();
        (!title.is_empty() && !steps.is_empty()).then_some(Plan { title, steps, since: 0, at: 0 })
    }

    pub fn done(&self) -> usize {
        self.steps.iter().filter(|step| !step.open()).count()
    }

    pub fn open(&self) -> bool {
        self.steps.iter().any(Step::open)
    }

    pub fn head(&self) -> String {
        format!("\"{}\" ({} of {} steps done)", self.title, self.done(), self.steps.len())
    }

    pub fn render(&self) -> String {
        let mut out = self.head();
        for step in &self.steps {
            out.push('\n');
            out.push_str(&step.line());
        }
        out
    }
}

/// Every call that got a result, in order: (row, name, arguments, result).
pub(crate) fn answered(messages: &[Value]) -> Vec<(usize, &str, &str, &str)> {
    answered_at(messages).into_iter().map(|(from, _, name, args, result)| (from, name, args, result)).collect()
}

/// `answered` with the row of the result after the row of the call.
fn answered_at(messages: &[Value]) -> Vec<(usize, usize, &str, &str, &str)> {
    let mut waiting: HashMap<&str, (usize, &Value)> = HashMap::new();
    let mut out = Vec::new();
    for (at, row) in messages.iter().enumerate() {
        for call in rows(row, "tool_calls") {
            waiting.insert(text(call, "id"), (at, call));
        }
        if text(row, "role") == "tool" {
            if let Some((from, call)) = waiting.remove(text(row, "tool_call_id")) {
                out.push((from, at, text(call, "name"), text(call, "arguments"), text(row, "content")));
            }
        }
    }
    out
}

/// The latest version of each plan, most recently updated last.
pub(crate) fn plans(messages: &[Value]) -> Vec<Plan> {
    let mut out: Vec<Plan> = Vec::new();
    for (at, name, arguments, result) in answered(messages) {
        if name != "set_plan" || !result.starts_with("Plan shown") {
            continue;
        }
        let Some(mut plan) = Plan::parse(arguments) else { continue };
        plan.since = at;
        plan.at = at;
        if let Some(i) = out.iter().position(|old| same(&old.title, &plan.title)) {
            let old = out.remove(i);
            if old.open() {
                plan.since = old.since;
            }
        }
        out.push(plan);
    }
    out
}

/// The plan updated last, while steps are still open.
pub(crate) fn current(messages: &[Value]) -> Option<Plan> {
    plans(messages).pop().filter(Plan::open)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Done,
    Failed,
    Stopped,
}

pub(crate) fn outcome(report: &str) -> Outcome {
    let report = report.trim();
    let lower = report.to_lowercase();
    if report.starts_with(crate::turn::FAILURE_PREFIX) || lower.starts_with("failed:") || lower.starts_with("failed.") {
        Outcome::Failed
    } else if lower == "stopped" || lower == "stopped." || report.starts_with(CUT_SHORT) {
        Outcome::Stopped
    } else {
        Outcome::Done
    }
}

pub(crate) fn failure(report: &str) -> String {
    let report = report.trim();
    lead(report.strip_prefix(crate::turn::FAILURE_PREFIX).unwrap_or(report), 200)
}

pub(crate) fn lifecycle(post: &str) -> bool {
    let lower = post.to_lowercase();
    lower == "working."
        || lower == "working"
        || post.starts_with(LIMIT_NOTE)
        || ["needs approval:", "approved:", "denied:"].iter().any(|head| lower.starts_with(head))
}

/// One member as the channel shows it.
#[derive(Debug, Clone, Default)]
pub(crate) struct Worker {
    pub id: String,
    pub name: String,
    pub task: String,
    /// Empty while this stretch has no report.
    pub report: String,
    /// Row where the latest stretch began or ended.
    pub at: usize,
}

pub(crate) fn started_id(result: &str) -> &str {
    result.lines().rev().find_map(|line| line.trim().strip_prefix("Member id:")).map_or("", str::trim)
}

/// Members in the channel, most recently active last.
pub(crate) fn workers(messages: &[Value]) -> Vec<Worker> {
    let mut events: Vec<(usize, Option<(&str, &str, &str)>)> = answered(messages)
        .into_iter()
        .filter(|(_, name, _, _)| matches!(*name, "assign" | "message_member"))
        .map(|(at, name, args, result)| (at, Some((name, args, result))))
        .collect();
    events.extend(messages.iter().enumerate().filter(|(_, row)| channel::is_report(row)).map(|(at, _)| (at, None)));
    events.sort_by_key(|(at, _)| *at);
    let mut out: Vec<Worker> = Vec::new();
    for (at, call) in events {
        let (id, name, task, report) = match call {
            Some((name, args, result)) => {
                let id = started_id(result);
                if id.is_empty() || result.contains(" will read this before their next step.") {
                    continue;
                }
                let args: Value = serde_json::from_str(args).unwrap_or_default();
                let head = result.lines().next().unwrap_or("");
                let who = head
                    .split_once(" started.")
                    .or_else(|| head.split_once(" is queued"))
                    .map_or(text(&args, "name"), |(who, _)| who)
                    .to_string();
                let task = text(&args, if name == "assign" { "task" } else { "message" }).to_string();
                (id.to_string(), who, Some(task), String::new())
            }
            None => {
                let row = &messages[at];
                let post = text(row, "content");
                let starting = post.eq_ignore_ascii_case("working.") || post.eq_ignore_ascii_case("working");
                if post.is_empty() || (!starting && lifecycle(post)) {
                    continue;
                }
                let id = text(row, "author_id").to_string();
                (id, channel::author(row).to_string(), None, if starting { String::new() } else { post.to_string() })
            }
        };
        let found = out.iter().position(|w| if id.is_empty() { same(&w.name, &name) } else { w.id == id });
        let mut worker = found.map(|i| out.remove(i)).unwrap_or_default();
        worker.id = id;
        if !name.is_empty() {
            worker.name = name;
        }
        if let Some(task) = task {
            worker.task = task;
        } else if report.is_empty() && !worker.report.is_empty() {
            // Continued by the user. The channel doesn't hold that request.
            worker.task.clear();
        }
        worker.report = report;
        worker.at = at;
        out.push(worker);
    }
    out
}

/// The newest member a plan step names.
pub(crate) fn worker<'a>(team: &'a [Worker], name: &str) -> Option<&'a Worker> {
    if name.is_empty() {
        return None;
    }
    team.iter().rev().find(|w| w.id == name || same(&w.name, name))
}

fn starts_work(row: &Value) -> bool {
    text(row, "role") == "user" && !channel::is_followup(row) && !channel::is_steer(row)
}

pub(crate) fn body(row: &Value) -> &str {
    let content = text(row, "content");
    if matches!(text(row, "author_kind"), "routine" | "handoff" | "child_start") && content.starts_with('[') {
        return content.split_once("]\n\n").map_or(content, |(_, rest)| rest.trim());
    }
    content
}

/// Row of the request that began the work going on at the end of `messages`.
pub(crate) fn origin(messages: &[Value]) -> Option<usize> {
    messages.iter().rposition(starts_work)
}

fn origin_of(messages: &[Value], plan: Option<&Plan>) -> Option<usize> {
    match plan {
        Some(plan) => origin(&messages[..plan.since.min(messages.len())]).or_else(|| origin(messages)),
        None => origin(messages),
    }
}

const REQUEST_CHARS: usize = 12_000;

/// What compaction must not lose: the request, the plan, and where each member stood.
/// Built only from the folded rows, so it stays the same until the next fold.
pub(crate) fn kept(folded: &[Value], captain: bool) -> String {
    let plan = current(folded);
    let mut parts: Vec<String> = Vec::new();
    let from = if captain { origin_of(folded, plan.as_ref()) } else { folded.iter().position(|row| text(row, "role") == "user") };
    if let Some(from) = from {
        let first = body(&folded[from]);
        if !first.is_empty() {
            let label = if captain { "The request this work started from" } else { "Your task from the captain" };
            parts.push(format!("{label}, word for word:\n{}", cut(first, REQUEST_CHARS)));
        }
        let later: Vec<&Value> = folded[from + 1..]
            .iter()
            .filter(|row| text(row, "role") == "user" && !channel::is_followup(row) && !body(row).is_empty())
            .collect();
        if !later.is_empty() {
            let lines: Vec<String> = later[later.len().saturating_sub(4)..]
                .iter()
                .map(|row| {
                    let who = if text(row, "author_kind") == crate::captain::STEER { "The captain" } else { "The user" };
                    format!("- {who}: {}", cut(if channel::is_steer(row) { crate::captain_runtime::unmark_verify(row) } else { body(row) }, 3000))
                })
                .collect();
            parts.push(format!("Later messages, oldest first. These win where they differ:\n{}", lines.join("\n")));
        }
    }
    let team = if captain { workers(folded) } else { Vec::new() };
    if let Some(plan) = &plan {
        let mut out = format!("Your plan: {}", plan.head());
        for step in &plan.steps {
            out.push('\n');
            out.push_str(&step.line());
            if let Some(w) = worker(&team, &step.member).filter(|_| step.open()) {
                out.push_str(&format!(" -> {}", stood(w)));
            }
        }
        out.push_str("\nTrust this over the summary. Don't redo finished steps, skip open ones, or mark a step done before its result is in.");
        parts.push(out);
    }
    let since = from.unwrap_or(0);
    let recent: Vec<&Worker> = team.iter().filter(|w| w.at >= since).collect();
    if !recent.is_empty() {
        let lines: Vec<String> = recent[recent.len().saturating_sub(8)..]
            .iter()
            .map(|w| {
                let task = if w.task.is_empty() { String::new() } else { format!(" Task: {}", lead(&w.task, 240)) };
                let said = if outcome(&w.report) == Outcome::Done && !w.report.is_empty() { format!(" Reported: {}", flat(&w.report, 500)) } else { String::new() };
                format!("- {} ({}): {}.{task}{said}", w.name, w.id, stood(w))
            })
            .collect();
        parts.push(format!("Members on this work:\n{}", lines.join("\n")));
    }
    if !captain {
        let mut files: Vec<&str> = Vec::new();
        for (_, name, _, result) in answered(folded) {
            if !matches!(name, "write_file" | "edit_file") {
                continue;
            }
            let path = result.strip_prefix("Wrote ").or_else(|| result.strip_prefix("Edited ")).unwrap_or("");
            let path = path.split(" (").next().unwrap_or("").trim();
            if !path.is_empty() && !files.contains(&path) {
                files.push(path);
            }
        }
        if !files.is_empty() {
            let more = files.len().saturating_sub(40);
            parts.push(format!("Files you already changed{}:\n{}", if more > 0 { format!(" (and {more} earlier)") } else { String::new() }, files[more..].join("\n")));
        }
    }
    if parts.is_empty() {
        return String::new();
    }
    format!("Exact record of the work so far, taken from the conversation before it was summarized:\n\n{}", parts.join("\n\n"))
}

fn stood(w: &Worker) -> String {
    if w.report.is_empty() {
        return "was still working".into();
    }
    match outcome(&w.report) {
        Outcome::Done => "finished".into(),
        Outcome::Failed => format!("failed ({})", failure(&w.report)),
        Outcome::Stopped => "was stopped".into(),
    }
}

/// For each user row from `from` on that arrived while work was under way: the
/// title of the open plan, or empty when only members were busy.
/// Depends only on earlier rows, so it never changes for a row.
pub(crate) fn busy_rows(messages: &[Value], from: usize) -> HashMap<usize, String> {
    let mut out = HashMap::new();
    // Ordered by where each result landed: a result stored after a user row
    // must not change that row's reminder later.
    let calls = answered_at(messages);
    let mut next = 0;
    let mut open = String::new();
    let mut busy: Vec<&str> = Vec::new();
    for (at, row) in messages.iter().enumerate() {
        while next < calls.len() && calls[next].1 < at {
            let (_, _, name, args, result) = calls[next];
            next += 1;
            if name == "set_plan" && result.starts_with("Plan shown") {
                if let Some(plan) = Plan::parse(args) {
                    open = if plan.open() { plan.title } else { String::new() };
                }
            } else if matches!(name, "assign" | "message_member") {
                let id = started_id(result);
                if !id.is_empty() && !result.contains(" will read this before their next step.") {
                    if !busy.contains(&id) {
                        busy.push(id);
                    }
                }
            }
        }
        if channel::is_report(row) {
            let (id, post) = (text(row, "author_id"), text(row, "content"));
            if post.eq_ignore_ascii_case("working.") {
                // A post can land before the result of the call that started it.
                if !busy.contains(&id) {
                    busy.push(id);
                }
            } else if !post.is_empty() && !lifecycle(post) {
                busy.retain(|other| *other != id);
            }
        } else if at >= from
            && (!open.is_empty() || !busy.is_empty())
            && text(row, "role") == "user"
            && !crate::captain_runtime::is_auto_author(text(row, "author_kind"))
        {
            out.insert(at, open.clone());
        }
    }
    out
}

/// A tool call as the summarizer should read it, when 300 characters would lose it.
pub(crate) fn call_for_summary(name: &str, arguments: &str) -> Option<String> {
    match name {
        "set_plan" => Plan::parse(arguments).map(|plan| format!("set_plan {}", plan.render())),
        "assign" | "message_member" | "create_child_captain" => {
            let args: Value = serde_json::from_str(arguments).ok()?;
            let said = if name == "assign" { text(&args, "task") } else { text(&args, "message") };
            Some(format!("{name} {}: {}", text(&args, "name"), cut(said, 1500)))
        }
        _ => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn call(id: &str, name: &str, args: Value, result: &str) -> Vec<Value> {
        vec![
            json!({"role":"assistant","content":"","tool_calls":[{"id":id,"name":name,"arguments":args.to_string()}]}),
            json!({"role":"tool","tool_call_id":id,"content":result}),
        ]
    }

    pub(crate) fn plan(id: &str, steps: &[(&str, &str, &str)]) -> Vec<Value> {
        let steps: Vec<Value> = steps.iter().map(|(t, s, m)| json!({"text":t,"status":s,"member":m})).collect();
        call(id, "set_plan", json!({"title":"Ship","steps":steps}), "Plan shown: x")
    }

    fn post(name: &str, id: &str, content: &str) -> Value {
        json!({"role":"assistant","content":content,"author_kind":"teammate","author_name":name,"author_id":id})
    }

    #[test]
    fn the_newest_open_plan_is_current() {
        let mut rows = plan("1", &[("Build", "active", "Bo")]);
        rows.extend(call("2", "set_plan", json!({"title":"Ship","steps":[{"text":"Build","status":"done"}]}), "Error: no"));
        rows.extend(plan("1", &[("Build", "done", "Bo"), ("Test", "todo", "")]));
        let now = current(&rows).unwrap();
        assert_eq!((now.since, now.at), (0, 4));
        assert_eq!(now.render(), "\"Ship\" (1 of 2 steps done)\n- [done] Build (Bo)\n- [todo] Test");
        rows.extend(plan("3", &[("Build", "done", "Bo")]));
        assert!(current(&rows).is_none());
    }

    #[test]
    fn compaction_keeps_the_request_plan_and_members() {
        let mut rows = vec![json!({"role":"user","content":"old"}), json!({"role":"user","content":"Ship the docs","author_kind":"user"})];
        rows.extend(plan("1", &[("Build", "active", "Bo"), ("Test", "todo", "")]));
        rows.extend(call("2", "assign", json!({"role":"builder","task":"Build it","name":"Bo"}), "Bo started. Later.\nMember id: m1"));
        rows.push(post("Bo", "m1", "Working."));
        rows.push(post("Bo", "m1", "Couldn't continue: out of steps"));
        rows.push(json!({"role":"user","content":"[x]\n\nBo failed.","author_kind":"wake"}));
        rows.push(json!({"role":"user","content":"how is it going","author_kind":"user"}));
        let record = kept(&rows, true);
        assert!(record.contains("word for word:\nShip the docs"), "{record}");
        assert!(record.contains("- The user: how is it going"), "{record}");
        assert!(record.contains("- [active] Build (Bo) -> failed (out of steps)"), "{record}");
        assert!(record.contains("- [todo] Test"), "{record}");
        assert!(record.contains("- Bo (m1): failed (out of steps). Task: Build it"), "{record}");
        let busy = busy_rows(&rows, 0);
        assert_eq!(busy.get(&(rows.len() - 1)).map(String::as_str), Some("Ship"));
        assert_eq!(busy.len(), 1);
    }

    #[test]
    fn a_member_keeps_its_task_and_changed_files() {
        let mut rows = vec![json!({"role":"user","content":"Write docs","author_kind":"captain"})];
        rows.extend(plan("1", &[("Nav", "done", ""), ("Pages", "todo", "")]));
        rows.extend(call("2", "edit_file", json!({}), "Edited src/nav.ts (2 replacements)"));
        rows.push(crate::captain::steer_message("Ada", "Smaller batch"));
        let record = kept(&rows, false);
        assert!(record.contains("Your task from the captain, word for word:\nWrite docs"), "{record}");
        assert!(record.contains("- The captain: Smaller batch") && record.contains("- [todo] Pages") && record.ends_with("src/nav.ts"), "{record}");
    }
}
