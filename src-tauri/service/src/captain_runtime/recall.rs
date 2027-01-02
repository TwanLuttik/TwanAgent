//! Reading back work that left the prompt. Compaction only hides rows; the
//! stored transcripts keep everything.

use super::*;
use crate::captain_context as channel;
use crate::captain_plan as plan;

pub(super) const TOOL: &str = "recall_work";
const OUT_CHARS: usize = 10_000;
const INDEXED: usize = 15;
const CARD_CHARS: usize = 5_000;
/// Room for a whole card, which `captain_cards` caps at 16,000 bytes.
const WHOLE_CHARS: usize = 20_000;

pub(super) fn tool_def() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    tool(TOOL, "Look up earlier work that is no longer in your context. Read-only and instant; it starts nobody. Only when you need a detail you can't see.",
        json!({ "member": s("Optional member name or id: returns that member's tasks, full reports, cards, and files."),
            "query": s("Optional words to search for, such as a file or feature name. Without member, searches this whole conversation.") }), &[])
}

pub(super) fn member_def() -> Value {
    tool(TOOL, "Search your earlier transcript for a detail that is no longer in your context. Read-only and instant.",
        json!({ "query": { "type": "string", "description": "Words to search for, such as a file or function name. Omit for your earlier tasks and reports." } }), &[])
}

/// `member_def` for a member that was handed others' work.
pub(super) fn scoped_def() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    tool(TOOL, "Look up your earlier transcript or the work of a member you were referred to. Read-only and instant.",
        json!({ "member": s("Optional name or id of a referred member. Omit for your own transcript."),
            "query": s("Words to search for, such as a file or function name. Omit for tasks and reports.") }), &[])
}

/// Told after a summary, so details can be found again.
pub(crate) fn hint(folded: &[Value], captain: bool) -> String {
    if !captain {
        return format!("Your full earlier transcript is still stored. If you need a detail from it, search it with {TOOL}.");
    }
    let team = plan::workers(folded);
    let mut out = String::new();
    if !team.is_empty() {
        out.push_str("Members from earlier work, newest last:");
        for w in &team[team.len().saturating_sub(INDEXED)..] {
            let said = if w.report.is_empty() { plan::lead(&w.task, 100) } else { plan::lead(&w.report, 120) };
            out.push_str(&format!("\n- {} ({}): {said}", w.name, w.id));
        }
        out.push_str("\n\n");
    }
    out.push_str(&format!("The full history is still stored. To recover details of earlier work, call {TOOL} with a member or a query instead of guessing or redoing it."));
    out
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

fn failed(result: &str) -> bool {
    ["Error:", "Skipped:", "Unknown tool:", "User skipped", "The user declined:"].iter().any(|head| result.starts_with(head))
}

fn args_of(arguments: &str) -> Value {
    serde_json::from_str(arguments).unwrap_or(Value::Null)
}

fn list<'a>(args: &'a Value, key: &str) -> &'a [Value] {
    args.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn plain(value: &Value) -> String {
    value.as_str().map_or_else(|| if value.is_null() { String::new() } else { value.to_string() }, |t| t.trim().to_string())
}

/// One finding as a line. `most` bounds its detail.
pub(super) fn finding(row: &Value, most: usize) -> String {
    let extra = |text: &str, open: &str, close: &str| if text.is_empty() { String::new() } else { format!("{open}{text}{close}") };
    format!("{}{}{}{}", extra(field(row, "severity"), "[", "] "), field(row, "title"), extra(field(row, "path"), " (", ")"), extra(&plan::cut(field(row, "detail"), most), ": ", ""))
}

/// A card as compact text.
fn card(arguments: &str) -> String {
    card_within(arguments, 300)
}

/// A card with at most `most` characters of each finding's detail.
pub(super) fn card_within(arguments: &str, most: usize) -> String {
    let args = args_of(arguments);
    let mut out = format!("Card \"{}\"", field(&args, "title"));
    if !field(&args, "note").is_empty() {
        out.push_str(&format!(": {}", field(&args, "note")));
    }
    let extra = |text: &str, open: &str, close: &str| if text.is_empty() { String::new() } else { format!("{open}{text}{close}") };
    for row in list(&args, "stats") {
        out.push_str(&format!("\n- {}: {}{}", field(row, "label"), plain(&row["value"]), extra(field(row, "change"), " (", ")")));
    }
    let points: Vec<String> = list(&args, "points").iter().map(|row| format!("{} {}", field(row, "label"), plain(&row["value"]))).collect();
    if !points.is_empty() {
        out.push_str(&format!("\n{}{}", extra(field(&args, "unit"), "(", ") "), points.join(", ")));
    }
    for row in list(&args, "findings") {
        out.push_str(&format!("\n- {}", finding(row, most)));
    }
    for row in list(&args, "files") {
        out.push_str(&format!("\n- {}{}", field(row, "path"), extra(field(row, "note"), ": ", "")));
    }
    out
}

/// What the cards of a member's latest run show, for the captain. Reports leave
/// this out. Every line opens with a marker, so none reads as another follow-up.
pub(super) fn cards(rows: &[Value]) -> String {
    let args = shown(review::last_stretch(rows));
    let shown: Vec<String> = args.iter().map(|a| card(a)).collect();
    let trimmed = args.iter().any(|a| list(&args_of(a), "findings").iter().any(|f| field(f, "detail").chars().nth(300).is_some()));
    if shown.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = shown
        .iter()
        .flat_map(|card| card.lines())
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| if line.starts_with("- ") { line.to_string() } else { format!("- {line}") })
        .collect();
    let all = lines.join("\n");
    let more = if all.chars().count() > CARD_CHARS {
        format!("\n(Cut short. {TOOL} with this member shows the rest.)")
    } else if trimmed {
        format!("\n(Details shortened. {TOOL} with this member shows them in full.)")
    } else {
        String::new()
    };
    format!("{}{more}", plan::cut(&all, CARD_CHARS))
}

/// Arguments of the cards shown in these rows.
pub(super) fn shown(rows: &[Value]) -> Vec<&str> {
    plan::answered(rows).into_iter().filter(|(_, name, _, result)| *name == "show_card" && result.starts_with("Card shown")).map(|(_, _, args, _)| args).collect()
}

/// A whole card for `recall_work`. A search gets each finding on its own.
fn whole(arguments: &str, apart: bool) -> Vec<String> {
    let args = args_of(arguments);
    if !apart || list(&args, "findings").is_empty() {
        return vec![card_within(arguments, usize::MAX)];
    }
    list(&args, "findings").iter().map(|f| format!("Card \"{}\"\n- {}", field(&args, "title"), finding(f, usize::MAX))).collect()
}

/// Tasks, reports, and cards of a member, oldest first.
pub(super) fn story(rows: &[Value], task: usize, report: usize) -> Vec<String> {
    told(rows, task, report, &|args| vec![card(args)])
}

fn full_story(rows: &[Value], task: usize, report: usize, query: &str) -> Vec<String> {
    told(rows, task, report, &|args| whole(args, !query.is_empty()))
}

fn told(rows: &[Value], task: usize, report: usize, render: &dyn Fn(&str) -> Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut shown = plan::answered(rows).into_iter().filter(|(_, name, _, result)| *name == "show_card" && result.starts_with("Card shown")).peekable();
    for (at, row) in rows.iter().enumerate() {
        while let Some((_, _, args, _)) = shown.next_if(|(from, ..)| *from <= at) {
            out.extend(render(args));
        }
        if field(row, "role") == "user" && !field(row, "content").is_empty() {
            let who = match field(row, "author_kind") {
                captain::STEER_USER => "The user asked",
                captain::STEER => "Then the captain asked",
                _ => "Task",
            };
            out.push(format!("{who}: {}", plan::cut(verify::unmark(row), task)));
        } else if closes(row) {
            out.push(format!("Report: {}", plan::cut(field(row, "content"), report)));
        }
    }
    out
}

fn touch(files: &mut Vec<String>, path: &str) {
    let path = path.trim();
    if path.is_empty() || path.starts_with("scratch://") {
        return;
    }
    files.retain(|known| known != path);
    files.push(path.to_string());
}

/// Files changed and files read, most recent last.
pub(super) fn files(rows: &[Value]) -> (Vec<String>, Vec<String>) {
    let (mut changed, mut read) = (Vec::new(), Vec::new());
    for (_, name, args, result) in plan::answered(rows) {
        if !matches!(name, "write_file" | "edit_file" | "read_file") || failed(result) {
            continue;
        }
        let args = args_of(args);
        touch(if name == "read_file" { &mut read } else { &mut changed }, field(&args, "path"));
    }
    read.retain(|path| !changed.contains(path));
    (changed, read)
}

fn file_lines(rows: &[Value], most: usize) -> String {
    let (changed, read) = files(rows);
    let mut out = Vec::new();
    for (label, list) in [("Files changed", changed), ("Files read", read)] {
        if !list.is_empty() {
            out.push(format!("{label}: {}", list[list.len().saturating_sub(most)..].join(", ")));
        }
    }
    out.join("\n")
}

/// The newest entries that fit, in their order.
pub(super) fn newest(entries: Vec<String>, max: usize) -> String {
    let mut used = 0;
    let mut from = entries.len();
    while from > 0 {
        used += entries[from - 1].len() + 2;
        if used > max && from < entries.len() {
            break;
        }
        from -= 1;
    }
    let body = plan::cut(&entries[from..].join("\n\n"), max);
    if from > 0 { format!("({from} earlier entries left out.)\n\n{body}") } else { body }
}

/// `newest` for `recall_work`, which never cuts into a card.
fn recalled(entries: Vec<String>) -> String {
    let cards: usize = entries.iter().filter(|e| e.starts_with("Card \"")).map(|e| e.len() + 2).sum();
    let room = (OUT_CHARS + cards).min(WHOLE_CHARS);
    let all: usize = entries.iter().map(|e| e.len() + 2).sum();
    let out = newest(entries, room);
    if all > room && cards > 0 { format!("{out}\n\n(Pass a query, such as a finding's title, to see what was left out.)") } else { out }
}

/// What was said in a captain channel.
fn channel_story(rows: &[Value]) -> Vec<String> {
    let mut calls = plan::answered(rows).into_iter().peekable();
    let mut out = Vec::new();
    for (at, row) in rows.iter().enumerate() {
        while let Some((_, name, args, result)) = calls.next_if(|(from, ..)| *from <= at) {
            if failed(result) {
                continue;
            }
            match name {
                "show_card" => out.extend(whole(args, true)),
                "set_plan" => out.extend(plan::Plan::parse(args).map(|p| format!("Plan: {}", p.render()))),
                "ask_user" => out.push(format!("You asked: {}\nAnswer: {}", field(&args_of(args), "question"), plan::cut(result, 1000))),
                "assign" | "message_member" | "create_child_captain" | "handoff" => {
                    let args = args_of(args);
                    let who = [field(&args, "name"), field(&args, "captain")].concat();
                    let said = [field(&args, "task"), field(&args, "message")].concat();
                    out.push(format!("{name} {who}: {}", plan::cut(&said, 800)));
                }
                _ => {}
            }
        }
        let text = field(row, "content");
        if text.is_empty() {
            continue;
        }
        match field(row, "role") {
            "user" if channel::is_followup(row) => out.push(format!("Follow-up: {}", plan::cut(text.split_once("]\n\n").map_or(text, |(_, rest)| rest), 1500))),
            "user" => out.push(format!("Request: {}", plan::cut(plan::body(row), 3000))),
            "assistant" if channel::is_report(row) => {
                if !plan::lifecycle(text) {
                    out.push(format!("{} ({}) reported: {}", channel::author(row), field(row, "author_id"), plan::cut(text, 3000)));
                }
            }
            "assistant" if field(row, "author_kind") != "captain" && !is_quiet(text) => out.push(format!("You replied: {}", plan::cut(text, 2000))),
            _ => {}
        }
    }
    out
}

/// Tool calls and results, for a search that looks deeper than the story.
fn work(rows: &[Value], words: &[String]) -> Vec<String> {
    plan::answered(rows)
        .into_iter()
        .filter(|(_, name, ..)| !matches!(*name, TOOL | "show_card" | "set_plan"))
        .filter_map(|(_, name, args, result)| {
            let hay = format!("{name} {args}\n{result}").to_lowercase();
            if !words.iter().all(|w| hay.contains(w.as_str())) {
                return None;
            }
            // Show the lines around the first hit.
            let lines: Vec<&str> = result.lines().collect();
            let hit = lines.iter().position(|l| words.iter().any(|w| l.to_lowercase().contains(w.as_str()))).unwrap_or(0);
            let near = lines[hit.saturating_sub(3)..(hit + 12).min(lines.len())].join("\n");
            Some(format!("{name} {}\n{}", plan::cut(args, 300), plan::cut(&near, 1200)))
        })
        .collect()
}

fn search(entries: Vec<String>, rows: &[Value], query: &str) -> String {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let score = |entry: &String| {
        let low = entry.to_lowercase();
        words.iter().filter(|w| low.contains(w.as_str())).count()
    };
    let best = entries.iter().map(score).max().unwrap_or(0);
    let mut found: Vec<String> = if best == 0 { Vec::new() } else { entries.into_iter().filter(|e| score(e) == best).collect() };
    let deeper = work(rows, &words);
    found.extend(deeper[deeper.len().saturating_sub(5)..].iter().cloned());
    if found.is_empty() {
        return format!("Nothing found for \"{query}\". Try fewer or other words.");
    }
    recalled(found)
}

/// A member's work as `recall_work` returns it.
fn member_work(child: &Conversation, query: &str) -> String {
    let entries = full_story(&child.messages, 3000, 6000, query);
    let body = if query.is_empty() {
        let files = file_lines(&child.messages, 20);
        format!("{}\n\n{files}", recalled(entries))
    } else {
        search(entries, &child.messages, query)
    };
    format!("{} ({}), {}:\n\n{}", child.title, child.id, captain::teammate_role(child), body.trim())
}

impl TurnScope {
    pub(super) fn recall(&self, arguments: &str) -> String {
        let args = args_of(arguments);
        let (wanted, query) = (field(&args, "member"), field(&args, "query"));
        let id = if self.member.is_empty() { &self.captain } else { &self.member };
        let own = self.service.get_conversation(id).ok();
        if let Some(own) = own.as_ref().filter(|_| !self.member.is_empty() && !wanted.is_empty()) {
            if wanted != own.id && !plan::same(wanted, &own.title) {
                let from = refs::members(&self.service, &self.captain, own);
                if let Some(hit) = from.iter().find(|m| m.id == wanted).or_else(|| from.iter().find(|m| plan::same(&m.title, wanted))) {
                    return member_work(hit, query);
                }
                if !from.is_empty() {
                    let names: Vec<&str> = from.iter().map(|m| m.title.as_str()).collect();
                    return format!("Error: you can only recall your own work and that of {}.", names.join(", "));
                }
            }
        }
        let rows = own.map(|c| c.messages).unwrap_or_default();
        if !self.member.is_empty() {
            let entries = full_story(&rows, 3000, 4000, query);
            return if query.is_empty() { recalled(entries) } else { search(entries, &rows, query) };
        }
        if !wanted.is_empty() {
            return match team::find(&self.service, &self.captain, wanted) {
                Ok(child) => member_work(&child, query),
                Err(why) => format!("Error: {why}"),
            };
        }
        if query.is_empty() {
            let team = captain::team(&self.service, &self.captain);
            let names: Vec<String> = team.iter().take(40).map(|m| format!("- {} ({}), {}", m.title, m.id, m.updated_at)).collect();
            return if names.is_empty() { "No members yet. Pass a query to search this conversation.".into() } else { format!("Your members, newest first:\n{}", names.join("\n")) };
        }
        search(channel_story(&rows), &rows, query)
    }
}
