//! Findings the user picked on a card. The message names only titles and paths;
//! the app looks the full details up and hands them to the captain and the builder.

use super::*;
use crate::captain_context as channel;
use crate::captain_plan as plan;

/// `picked:<row of the request>:<check>:<indices the task names>`.
const MARK: &str = "picked:";
const MOST_CHARS: usize = 18_000;
/// Members searched when the named one has no such card.
const SEARCHED: usize = 12;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Pick {
    /// Row of the request in the captain's channel.
    at: usize,
    check: u64,
    card: String,
    /// The member whose card it was. Empty for the captain's own.
    from: String,
    source: String,
    items: Vec<Value>,
}

/// FNV-1a, stable across restarts.
fn check(text: &str) -> u64 {
    text.trim().bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

fn is_person(row: &Value) -> bool {
    field(row, "role") == "user" && !is_auto_author(field(row, "author_kind")) && !channel::is_steer(row)
}

/// (what follows `from `, the list) of a request written by `findingsRequest`.
fn parts(text: &str) -> Option<(&str, &str)> {
    let (head, list) = text.split_once('\n')?;
    if !list.starts_with("- ") {
        return None;
    }
    let at = head.find(" this from \"").map(|i| i + 11).or_else(|| head.find(" these from \"").map(|i| i + 12))?;
    Some((head[at..].strip_suffix(':')?, list))
}

/// The findings of one card that `list` names, when `source` names that card.
fn matched(arguments: &str, source: &str, from: &str, list: &str) -> Option<(String, Vec<Value>)> {
    let args: Value = serde_json::from_str(arguments).ok()?;
    let title = field(&args, "title");
    if field(&args, "kind") != "findings" || title.is_empty() {
        return None;
    }
    let named = if from.is_empty() { format!("\"{title}\"") } else { format!("\"{title}\" ({from})") };
    if source != named && !source.eq_ignore_ascii_case(&named) {
        return None;
    }
    let fenced = format!("\n{}\n", list.trim_end());
    let items: Vec<Value> = args["findings"]
        .as_array()?
        .iter()
        .filter(|f| {
            let (title, path) = (field(f, "title"), field(f, "path"));
            let line = if path.is_empty() { format!("\n- {title}\n") } else { format!("\n- {title} ({path})\n") };
            !title.is_empty() && fenced.contains(&line.replace("\r\n", "\n"))
        })
        .cloned()
        .collect();
    (!items.is_empty()).then(|| (title.to_string(), items))
}

fn in_rows(rows: &[Value], source: &str, from: &str, list: &str) -> Option<(String, Vec<Value>)> {
    recall::shown(rows).into_iter().rev().find_map(|args| matched(args, source, from, list))
}

/// What the request at `at` picked.
fn resolve(service: &ProjectService, parent: &str, rows: &[Value], at: usize) -> Option<Pick> {
    let row = rows.get(at).filter(|r| is_person(r))?;
    let raw = field(row, "content");
    let text = raw.replace("\r\n", "\n");
    let (source, list) = parts(&text)?;
    let make = |(card, items): (String, Vec<Value>), from: &str, id: &str| Pick { at, check: check(raw), card, from: from.into(), source: id.into(), items };
    if source.ends_with('"') {
        if let Some(hit) = in_rows(&rows[..at], source, "", list) {
            return Some(make(hit, "", ""));
        }
    }
    // Members that reported before the request, newest first.
    let mut seen: Vec<(&str, &str)> = Vec::new();
    for post in rows[..at].iter().rev().filter(|r| channel::is_report(r)) {
        let id = field(post, "author_id");
        if !id.is_empty() && !seen.iter().any(|(known, _)| *known == id) {
            seen.push((id, channel::author(post)));
        }
    }
    let look = |id: &str, name: &str| {
        let child = service.get_conversation(id).ok().filter(|c| c.parent_id.as_deref() == Some(parent))?;
        let name = if name.is_empty() { child.title.trim() } else { name };
        in_rows(&child.messages, source, name, list).map(|hit| make(hit, name, id))
    };
    let named = |name: &str| source.to_lowercase().ends_with(&format!(" ({})", name.to_lowercase()));
    if source.ends_with(')') {
        if let Some(hit) = seen.iter().filter(|(_, name)| named(name)).find_map(|(id, name)| look(id, name)) {
            return Some(hit);
        }
        let team = captain::team(service, parent);
        if let Some(hit) = team.iter().filter(|m| named(m.title.trim())).take(SEARCHED).find_map(|m| look(&m.id, m.title.trim())) {
            return Some(hit);
        }
    }
    // A client that left the name out, or shows another one.
    let loose = |rows: &[Value]| {
        recall::shown(rows).into_iter().rev().find_map(|args| {
            let card: Value = serde_json::from_str(args).ok()?;
            let open = format!("\"{}\"", field(&card, "title"));
            let rest = source.strip_prefix(open.as_str())?;
            let from = if rest.is_empty() { "" } else { rest.strip_prefix(" (")?.strip_suffix(')')? };
            matched(args, source, from, list)
        })
    };
    seen.iter().take(SEARCHED).find_map(|(id, name)| {
        let child = service.get_conversation(id).ok().filter(|c| c.parent_id.as_deref() == Some(parent))?;
        loose(&child.messages).map(|hit| make(hit, name, id))
    })
}

/// The pick behind the work going on at the end of `rows`.
pub(super) fn current(service: &ProjectService, parent: &str, rows: &[Value]) -> Option<Pick> {
    resolve(service, parent, rows, plan::origin(rows)?)
}

fn render(items: &[&Value]) -> String {
    let all = items.iter().map(|f| format!("- {}", recall::finding(f, usize::MAX))).collect::<Vec<_>>().join("\n");
    plan::cut(&all, MOST_CHARS)
}

/// Whether `task` names this finding outright, by its title or its exact path.
fn mentions(task: &str, f: &Value) -> bool {
    let low = task.to_lowercase();
    let (title, path) = (field(f, "title").to_lowercase(), field(f, "path").to_lowercase());
    let has = |needle: &str| {
        !needle.is_empty()
            && low.match_indices(needle).any(|(at, _)| {
                let edge = |c: Option<char>| !c.is_some_and(char::is_alphanumeric);
                edge(low[..at].chars().next_back()) && edge(low[at + needle.len()..].chars().next())
            })
    };
    has(&title) || has(&path)
}

impl Pick {
    fn origin(&self) -> String {
        if self.from.is_empty() { format!("\"{}\"", self.card) } else { format!("\"{}\" from {}", self.card, self.from) }
    }

    /// The note in the captain's status.
    pub(super) fn brief(&self) -> String {
        let items: Vec<&Value> = self.items.iter().collect();
        format!("Full details of the findings the user picked from {}:\n{}\nThe app hands these details to the builder you give this work, so name the findings in the task instead of retyping them.", self.origin(), render(&items))
    }

    /// The findings a task names.
    fn chosen(&self, task: &str) -> Vec<usize> {
        (0..self.items.len()).filter(|&i| mentions(task, &self.items[i])).collect()
    }
}

fn clear(child: &mut Conversation) -> bool {
    let old: Vec<String> = child.instructions.lines().skip(1).filter(|l| l.starts_with(MARK)).map(|l| l.trim().to_string()).collect();
    for line in &old {
        captain::mark(child, line, false);
    }
    !old.is_empty()
}

/// Tie a builder's next pass to the findings picked for it. True when its marks changed.
pub(super) fn mark(pick: Option<&Pick>, child: &mut Conversation, task: &str) -> bool {
    let had = clear(child);
    let Some(pick) = pick.filter(|_| captain::teammate_role(child) == "builder") else { return had };
    let chosen: Vec<String> = pick.chosen(task).iter().map(usize::to_string).collect();
    captain::mark(child, &format!("{MARK}{}:{:x}:{}", pick.at, pick.check, chosen.join(",")), true);
    true
}

fn read(child: &Conversation) -> Option<(usize, u64, Vec<usize>)> {
    let mark = child.instructions.lines().skip(1).find_map(|l| l.strip_prefix(MARK))?;
    let mut bits = mark.trim().split(':');
    let (at, sum, chosen) = (bits.next()?.parse::<usize>().ok()?, bits.next()?, bits.next()?);
    Some((at, u64::from_str_radix(sum, 16).ok()?, chosen.split(',').filter_map(|i| i.parse().ok()).collect()))
}

/// The pick and the findings this builder gets: all of them, unless the
/// captain plainly split them and other builders name every one left out.
fn tied(service: &ProjectService, parent: &str, child: &Conversation) -> Option<(Pick, Vec<usize>)> {
    let (at, sum, chosen) = read(child)?;
    let rows = service.get_conversation(parent).ok()?.messages;
    let holds = |i: usize| rows.get(i).is_some_and(|r| is_person(r) && check(field(r, "content")) == sum);
    let at = if holds(at) { at } else { (0..rows.len()).rev().find(|&i| holds(i))? };
    let pick = resolve(service, parent, &rows, at)?;
    let all: Vec<usize> = (0..pick.items.len()).collect();
    if chosen.is_empty() || all.iter().all(|i| chosen.contains(i)) {
        return Some((pick, all));
    }
    let mut others: Vec<usize> = Vec::new();
    for m in captain::team(service, parent).iter().filter(|m| m.id != child.id).take(SEARCHED) {
        if let Some((_, theirs, named)) = service.get_conversation(&m.id).ok().as_ref().and_then(read) {
            if theirs == sum {
                others.extend(named);
            }
        }
    }
    let split = all.iter().all(|i| chosen.contains(i) || others.contains(i));
    Some((pick, if split { chosen } else { all }))
}

/// The note a builder opens with.
pub(super) fn note(service: &ProjectService, parent: &str, child: &Conversation) -> String {
    let Some((pick, chosen)) = tied(service, parent, child) else { return String::new() };
    let items: Vec<&Value> = chosen.iter().filter_map(|&i| pick.items.get(i)).collect();
    if items.is_empty() {
        return String::new();
    }
    format!("[From the app, not a new message.] Full details of the findings the user picked from {}. Work on the ones your task covers:\n{}", pick.origin(), render(&items))
}

/// What a builder's view of the member behind its pick leaves out.
pub(super) struct Source {
    pub id: String,
    card: String,
    /// Picked findings that other builders took.
    rest: Vec<Value>,
}

pub(super) fn source(service: &ProjectService, parent: &str, child: &Conversation) -> Option<Source> {
    let (pick, chosen) = tied(service, parent, child)?;
    if pick.source.is_empty() {
        return None;
    }
    let rest = pick.items.into_iter().enumerate().filter(|(i, _)| !chosen.contains(i)).map(|(_, f)| f).collect();
    Some(Source { id: pick.source, card: pick.card, rest })
}

impl Source {
    /// `rows` with the picked card narrowed to what this builder doesn't get
    /// on its own. Findings the user didn't pick stay out; other cards stay.
    pub(super) fn trim(&self, rows: &[Value]) -> Vec<Value> {
        let mut out = rows.to_vec();
        let mut hit = false;
        for row in out.iter_mut().rev() {
            let Some(calls) = row.get_mut("tool_calls").and_then(Value::as_array_mut) else { continue };
            for at in (0..calls.len()).rev() {
                if hit || field(&calls[at], "name") != "show_card" {
                    continue;
                }
                let mut card: Value = serde_json::from_str(field(&calls[at], "arguments")).unwrap_or_default();
                if field(&card, "kind") != "findings" || field(&card, "title") != self.card {
                    continue;
                }
                hit = true;
                if self.rest.is_empty() {
                    calls.remove(at);
                } else {
                    card["findings"] = json!(self.rest);
                    card["title"] = json!(format!("{} (picked, given to other members)", self.card));
                    calls[at]["arguments"] = json!(card.to_string());
                }
            }
        }
        out
    }
}
