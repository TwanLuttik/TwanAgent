//! A captain's transcript as the desktop captain chat draws it. Mirrors
//! `buildFeed` in src/lib/captain-timeline.ts, `channelRows` and
//! `isWorkingNote` in src/lib/captain.ts, and the plan and findings helpers
//! beside them. Change both together.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

use regex::Regex;
use serde_json::{json, Map, Value};

use super::clean::Cleaner;
use super::images;
use super::map::{self, field, rows};
use super::proto::{Card, Image, Message, Plan, Tool};
use crate::captain::{self, AssignArgs};
use crate::captain_db::{Approval, LiveMember};
use crate::captain_macros::{MacroProposal, MacroRun};
use crate::captain_plan::{self as plan, Outcome};
use crate::captain_runtime::{is_quiet, unmark_verify, RETRY_HEAD};
use crate::turn::FAILURE_PREFIX;

const TEXT_CHARS: usize = 32_000;
const REPORT_CHARS: usize = 16_000;
const TASK_CHARS: usize = 4_000;
const NOTE_CHARS: usize = 4_000;
/// Steps kept in one folded group, newest last.
const MOST_STEPS: usize = 80;
/// Members whose own transcripts fill in their cards, newest first.
const SUMMARIZED: usize = 40;
const RECORDED: &str = "[Recorded by the app.";
const CARRY_ON: &str = "That failed. Please try again from where you left off.";

macro_rules! re {
    ($p:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($p).expect("valid pattern"))
    }};
}

fn role(r: &Value) -> &str { field(r, "role") }
fn body(r: &Value) -> &str { field(r, "content") }
fn author(r: &Value) -> &str { field(r, "author_kind") }
fn calls(r: &Value) -> &[Value] { rows(r, "tool_calls") }
fn args(call: &Value) -> Value { serde_json::from_str(field(call, "arguments")).unwrap_or(Value::Null) }
fn stamp(r: &Value) -> Option<i64> { map::time(field(r, "finishedAt")) }

fn is_auto(who: &str) -> bool {
    matches!(who, "wake" | "routine" | "handoff" | "child_start")
}

fn own(who: &str) -> bool {
    who.is_empty() || who == "captain"
}

fn auto_body(text: &str) -> &str {
    if !text.starts_with('[') {
        return text;
    }
    text.split_once("]\n\n").map_or(text, |(_, rest)| rest.trim())
}

fn is_app_call(r: &Value) -> bool {
    if role(r) == "tool" {
        return field(r, "tool_call_id").starts_with(crate::captain_context::APP_CALL);
    }
    crate::captain_context::by_app(r)
}

fn is_failure(r: &Value) -> bool {
    r["error"] == true || body(r).starts_with(FAILURE_PREFIX)
}

/// Text the captain said on the way to its answer.
pub(crate) fn is_working_note(all: &[Value], at: usize) -> bool {
    if !calls(&all[at]).is_empty() {
        return true;
    }
    for next in &all[at + 1..] {
        if role(next) == "user" {
            return false;
        }
        if is_app_call(next) {
            continue;
        }
        if role(next) == "assistant" && !body(next).is_empty() && calls(next).is_empty() {
            return false;
        }
        if role(next) == "tool" || calls(next).iter().any(|k| field(k, "name") != "ask_user") {
            return true;
        }
    }
    false
}

/// `captainShowsStream`: the saved closing reply already holds this streamed text.
pub(crate) fn shows_stream(all: &[Value], stream: &str) -> bool {
    let want = stream.trim();
    if want.is_empty() {
        return true;
    }
    let end = all.iter().rev().find(|r| !(role(r) == "assistant" && author(r) == "teammate"));
    end.is_some_and(|r| role(r) == "assistant" && calls(r).is_empty() && body(r).starts_with(want))
}

/// `captainActivityLabel` in src/lib/captain.ts.
pub(crate) fn activity(c: &Cleaner, name: &str, raw: &str, writing: bool) -> String {
    let who = c.line(name, 80);
    let who = if who.is_empty() { "Captain".to_string() } else { who };
    let text = raw.trim();
    let doing = match text {
        "Thinking" | "Thinking…" | "Starting" | "Working" => if writing { "is typing" } else { "is thinking" },
        "" | "Waiting for the model" | "Writing a reply" => "is typing",
        "Preparing a tool call" => "is thinking",
        "Queued behind other Grok chats" => "is waiting for a turn",
        "Compacting the conversation" => "is compacting the conversation",
        "Waiting for a credential" => "needs a credential",
        "Waiting for you in the terminal" => "needs you in the terminal",
        other => match other.strip_prefix("Using ").unwrap_or(other) {
            "assign" => "is bringing in the team",
            "create_child_captain" => "is starting a child captain",
            "finish_job" => "is wrapping up",
            "message_member" => "is briefing the team",
            "stop_member" => "is stopping a member",
            "ask_user" => "has a question",
            "remember" => "is making a note",
            "forget" => "is forgetting a note",
            "set_job" => "is saving its job",
            "create_routine" => "is setting up a routine",
            "run_macro" => "is starting a macro",
            "propose_macro" => "is proposing a macro",
            "follow_up" => "is scheduling a follow-up",
            "remove_routine" => "is removing a routine",
            "handoff" => "is handing work over",
            "set_plan" => "is updating the plan",
            "show_card" => "is putting results together",
            "suggest_replies" => "is typing",
            "recall_work" => "is looking up earlier work",
            _ => return map::status(c, other, 140),
        },
    };
    format!("{who} {doing}")
}

// ---------- Pieces ----------

const STEP_WORDS: [(&[&str], &str, &str); 10] = [
    (&["edit_file"], "made 1 edit", "made # edits"),
    (&["read_file", "list_dir"], "looked at 1 file", "looked at # files"),
    (&["grep", "glob"], "ran 1 search", "ran # searches"),
    (&["web_search"], "searched the web", "searched the web # times"),
    (&["run_command", "run_interactive"], "ran 1 command", "ran # commands"),
    (&["request_credential"], "asked for a credential", "asked for # credentials"),
    (&["git_status", "git_diff", "git_log"], "checked git", "checked git"),
    (&["list_chats", "read_chat"], "checked other chats", "checked other chats"),
    (&["browser_screenshot"], "opened a page", "opened # pages"),
    (&["load_skill"], "used a skill", "used # skills"),
];

pub(crate) fn steps_summary(names: &[&str]) -> String {
    let say = |n: usize, one: &str, many: &str| (n, if n == 1 { one.to_string() } else { many.replace('#', &n.to_string()) });
    let mut parts: Vec<(usize, String)> = Vec::new();
    for (tools, one, many) in STEP_WORDS {
        let n = names.iter().filter(|x| tools.contains(x)).count();
        if n > 0 {
            parts.push(say(n, one, many));
        }
    }
    let mcp = names.iter().filter(|x| x.starts_with("mcp__")).count();
    if mcp > 0 {
        parts.push(say(mcp, "used 1 connector tool", "used # connector tools"));
    }
    let mut other = names.len() - parts.iter().map(|p| p.0).sum::<usize>();
    parts.sort_by_key(|(n, s)| std::cmp::Reverse(n + if s.starts_with("made ") { names.len() } else { 0 }));
    other += parts.iter().skip(2).map(|p| p.0).sum::<usize>();
    let mut said: Vec<String> = parts.into_iter().take(2).map(|p| p.1).collect();
    if other > 0 {
        said.push(if !said.is_empty() { format!("{other} more") } else if other == 1 { "took 1 step".into() } else { format!("took {other} steps") });
    }
    let line = said.join(", ");
    if line.is_empty() {
        return "Thought it through".into();
    }
    line[..1].to_uppercase() + &line[1..]
}

fn started_id(result: &str) -> &str {
    re!(r"\nMember id: (\S+)\s*$").captures(result).or_else(|| re!(r"^Assigned .* \(([^()\s]+)\)$").captures(result.trim())).and_then(|m| m.get(1)).map_or("", |m| m.as_str())
}

fn outcome(report: &str) -> &'static str {
    match plan::outcome(report) {
        Outcome::Done => "done",
        Outcome::Failed => "failed",
        Outcome::Stopped => "stopped",
    }
}

fn child_brief(content: &str) -> (String, String) {
    let raw = content.trim().replace("\r\n", "\n").replace('\r', "\n");
    if !raw.starts_with('[') {
        return (String::new(), raw);
    }
    let (head, task) = raw.split_once(']').unwrap_or((&raw, ""));
    let parent = re!(r"(?s)^\[Child captain started by (.+?), not a new message").captures(head).or_else(|| re!(r"(?s)This reruns the job (.+?) started you with").captures(head));
    (parent.map_or(String::new(), |m| m[1].trim().to_string()), task.trim().to_string())
}

/// Child reports in a wake body as (id, name, summary), and whatever else it held.
fn split_child_reports(source: &str) -> (Vec<(String, String, String)>, String) {
    let text = source.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim();
    let opens = |at: usize| at == 0 || text[..at].ends_with("\n\n");
    let mut starts: Vec<(usize, Option<(String, String, usize)>)> = re!(r"(?m)^(.+?) finished as your child captain \(([^\s()]+)\):[ \t]?")
        .captures_iter(text)
        .filter_map(|m| {
            let all = m.get(0)?;
            opens(all.start()).then(|| (all.start(), Some((m[2].to_string(), m[1].trim().to_string(), all.end()))))
        })
        .collect();
    if starts.is_empty() {
        return (Vec::new(), source.to_string());
    }
    for m in re!(r"(?m)^(?:.+? finished the work you handed over: |.+? (?:has finished\.|failed before finishing: |ran out of steps before finishing\.|was stopped before finishing\.))").find_iter(text) {
        if opens(m.start()) && !starts.iter().any(|s| s.0 == m.start()) {
            starts.push((m.start(), None));
        }
    }
    starts.sort_by_key(|s| s.0);
    let mut reports = Vec::new();
    let mut rest: Vec<&str> = Vec::new();
    if starts[0].0 > 0 {
        rest.push(text[..starts[0].0].trim());
    }
    for (i, (at, report)) in starts.iter().enumerate() {
        let end = starts.get(i + 1).map_or(text.len(), |s| s.0);
        match report {
            Some((id, name, from)) => reports.push((id.clone(), name.clone(), text[*from..end].trim().to_string())),
            None => rest.push(text[*at..end].trim()),
        }
    }
    rest.retain(|r| !r.is_empty());
    (reports, rest.join("\n\n"))
}

enum Channel {
    User,
    Captain,
    Teammate,
    Handoff { id: String, name: String, text: String },
    Brief { id: String, name: String, text: String },
    Note { name: String, text: String },
}

fn auto_item(r: &Value) -> Option<Channel> {
    let (who, text, name) = (author(r), body(r), field(r, "author_name"));
    let said = auto_body(text);
    let id = field(r, "author_id").to_string();
    if text.starts_with(RETRY_HEAD) {
        let from = if name.is_empty() { String::new() } else { format!(" from {name}") };
        let what = match who {
            "handoff" => format!("handoff{from}"),
            "routine" => if name.is_empty() { "routine".into() } else { name.into() },
            "child_start" => format!("the job{from}"),
            _ => "follow-up".into(),
        };
        return Some(Channel::Note { name: name.into(), text: format!("Retrying {what}") });
    }
    let or = |a: &str, b: &str| if a.is_empty() { b.to_string() } else { a.to_string() };
    match who {
        "child_start" => {
            let (parent, task) = child_brief(text);
            Some(Channel::Brief { id, name: or(name, &or(&parent, "Another captain")), text: task })
        }
        "routine" => {
            let what = if said.starts_with("Follow-up ") { "Follow-up" } else { "Routine" };
            Some(Channel::Note { name: name.into(), text: if name.is_empty() { what.into() } else { format!("{what}: {name}") } })
        }
        "handoff" => Some(Channel::Handoff { id, name: or(name, "Another captain"), text: said.into() }),
        _ => {
            let (_, rest) = split_child_reports(said);
            let m = re!(r"(?m)^(.+?) finished the work you handed over: ").captures(&rest)?;
            let after = rest[m.get(0)?.end()..].trim();
            Some(Channel::Handoff { id: String::new(), name: m[1].to_string(), text: or(after, "Done.") })
        }
    }
}

fn question(call: &Value) -> Option<captain::AskUserArgs> {
    if field(call, "name") != "ask_user" {
        return None;
    }
    captain::parse_ask_user(field(call, "arguments")).ok()
}

fn channel(all: &[Value]) -> HashMap<usize, Channel> {
    let mut asked = HashSet::new();
    let mut open: Vec<String> = Vec::new();
    for (i, r) in all.iter().enumerate() {
        if role(r) != "assistant" {
            continue;
        }
        if !calls(r).is_empty() {
            open = calls(r).iter().filter_map(question).map(|q| q.question).collect();
        } else if own(author(r)) && open.iter().any(|q| q == body(r)) {
            asked.insert(i);
            open.clear();
        }
    }
    let mut out = HashMap::new();
    let mut last_user: Option<&str> = None;
    for (i, r) in all.iter().enumerate() {
        let (text, who) = (body(r), author(r));
        if text.is_empty() {
            continue;
        }
        let item = match role(r) {
            "user" if is_auto(who) => {
                if who == "routine" && map::quiet_turn(all, i) {
                    continue;
                }
                let Some(item) = auto_item(r) else { continue };
                item
            }
            "user" if last_user == Some(text) => continue,
            "user" => Channel::User,
            "assistant" if who == "teammate" => Channel::Teammate,
            "assistant" if own(who) && !is_quiet(text) && (asked.contains(&i) || !is_working_note(all, i)) => Channel::Captain,
            _ => continue,
        };
        last_user = matches!(item, Channel::User).then_some(text);
        out.insert(i, item);
    }
    out
}

/// The row holding the result of each call, matched in order because ids repeat.
type Results = HashMap<(usize, usize), usize>;

fn results(all: &[Value]) -> Results {
    let mut open: HashMap<&str, (usize, usize)> = HashMap::new();
    let mut out = HashMap::new();
    for (i, r) in all.iter().enumerate() {
        for (j, k) in calls(r).iter().enumerate() {
            if !field(k, "id").is_empty() {
                open.insert(field(k, "id"), (i, j));
            }
        }
        if role(r) == "tool" {
            if let Some(at) = open.remove(field(r, "tool_call_id")) {
                out.insert(at, i);
            }
        }
    }
    out
}

/// Calls with their result rows, in the order the results came.
fn answered<'a>(all: &'a [Value], res: &Results) -> Vec<(&'a Value, &'a Value)> {
    let mut list: Vec<_> = res.iter().map(|(&(i, j), &r)| (r, i, j)).collect();
    list.sort();
    list.into_iter().map(|(r, i, j)| (&calls(&all[i])[j], &all[r])).collect()
}

// ---------- Findings ----------

struct After {
    turns: Vec<(usize, bool)>,
    picks: Vec<(usize, String)>,
}

fn aftermaths(all: &[Value], res: &Results, last_user: Option<usize>) -> After {
    let mut out = After { turns: Vec::new(), picks: Vec::new() };
    let mut roles: HashMap<&str, String> = HashMap::new();
    let mut named: HashMap<String, String> = HashMap::new();
    for (i, r) in all.iter().enumerate() {
        if role(r) == "user" {
            if author(r) == "wake" {
                continue;
            }
            out.turns.push((i, false));
            let text = body(r).replace("\r\n", "\n").replace('\r', "\n");
            if !is_auto(author(r)) && re!(r#"^[^\n]+ (?:this|these) from "[^\n]*:\n- "#).is_match(&text) {
                out.picks.push((i, text));
            }
            continue;
        }
        for (j, k) in calls(r).iter().enumerate() {
            let name = field(k, "name");
            let done = res.get(&(i, j)).map(|&at| body(&all[at]));
            if name == "run_macro" && done.is_some_and(|d| d.starts_with("Started macro")) {
                out.turns.push((i, true));
            }
            if !matches!(name, "assign" | "message_member") {
                continue;
            }
            match done {
                Some(d) if d == "busy" || map::failed(d) => continue,
                None if last_user.is_some_and(|l| i < l) => continue,
                _ => {}
            }
            let id = started_id(done.unwrap_or(""));
            let kind = if name == "assign" {
                let Ok(a) = captain::parse_assign(field(k, "arguments")) else { continue };
                if !id.is_empty() {
                    roles.insert(id, a.role.clone());
                }
                named.insert(a.name.to_lowercase(), a.role.clone());
                a.role
            } else {
                let a = args(k);
                let wanted = field(&a, "name");
                roles.get(id).or_else(|| roles.get(wanted)).or_else(|| named.get(&wanted.to_lowercase())).cloned().unwrap_or_default()
            };
            if kind == "builder" {
                out.turns.push((i, true));
            }
        }
    }
    out
}

impl After {
    /// Marks a findings card with what followed it.
    fn mark(&self, card: &mut Card, row: usize, from: &str, offered: bool) {
        if card.kind != "findings" {
            return;
        }
        let next = self.turns.iter().find(|t| t.0 > row);
        let state = match next {
            None => "open",
            Some((_, true)) if !offered => "taken",
            Some(_) => "answered",
        };
        let action = match field(&card.data, "action") { "" => "Fix", a => a }.to_string();
        let source = if from.is_empty() { format!("\"{}\"", card.title) } else { format!("\"{}\" ({from})", card.title) };
        let found = rows(&card.data, "findings").to_vec();
        let one = format!("{action} this from {source}:");
        let many = format!("{action} these from {source}:");
        let mut chosen: HashSet<&str> = HashSet::new();
        for (_, pick) in self.picks.iter().filter(|p| p.0 > row) {
            let mut lines = pick.split('\n');
            let head = lines.next().unwrap_or("");
            if head != one && !(found.len() > 1 && head == many) {
                continue;
            }
            let lines: Vec<&str> = lines.collect();
            for f in &found {
                let (title, path) = (field(f, "title"), field(f, "path"));
                let line = if path.is_empty() { format!("- {title}") } else { format!("- {title} ({path})") };
                if lines.contains(&line.as_str()) || (line.contains('\n') && pick.contains(&line)) {
                    chosen.insert(title);
                }
            }
        }
        let picked: Vec<&str> = found.iter().map(|f| field(f, "title")).filter(|t| chosen.contains(t)).collect();
        card.data["after"] = json!(state);
        if !picked.is_empty() {
            card.data["picked"] = json!(picked);
        }
    }
}

// ---------- Member work ----------

/// One stretch of a member's own transcript.
#[derive(Clone, Default)]
pub(crate) struct Work {
    task: String,
    by_user: bool,
    /// The captain wrote `task`.
    briefed: bool,
    notes: Vec<(String, String)>,
    sum: crate::captain_summary::Run,
    files: Vec<String>,
    shots: Vec<Image>,
    plan: Option<plan::Plan>,
    cards: Vec<Card>,
    report: Option<(String, &'static str)>,
}

#[derive(Clone, Default)]
pub(crate) struct MemberWork {
    role: String,
    runs: Vec<Work>,
    /// Markdown files its tools used.
    pub touched: Vec<String>,
}

fn steer_text(r: &Value) -> &str {
    if author(r) == captain::STEER { unmark_verify(r).trim() } else { body(r) }
}

fn steer_from(r: &Value) -> &str {
    match (author(r), field(r, "author_name")) {
        (captain::STEER_USER, _) => "",
        (_, "") => "Captain",
        (_, n) => n,
    }
}

fn closing(r: &Value) -> bool {
    role(r) == "assistant" && calls(r).is_empty() && !body(r).is_empty()
}

pub(crate) fn member_work(c: &Cleaner, id: &str, kind: &str, all: &[Value]) -> MemberWork {
    let mut cuts = vec![0];
    let mut closed = false;
    for (i, r) in all.iter().enumerate() {
        if crate::captain_context::is_steer(r) && closed {
            cuts.push(i);
            closed = false;
        } else if role(r) == "assistant" {
            closed = closing(r);
        }
    }
    cuts.push(all.len());
    let mut carried: Option<plan::Plan> = None;
    let mut runs = Vec::new();
    for (w, sum) in cuts.windows(2).zip(crate::captain_summary::runs(all)) {
        let part = &all[w[0]..w[1]];
        let mut work = Work { sum, ..Default::default() };
        let first = part.iter().position(|r| role(r) == "user");
        let resumed = first.is_some_and(|i| crate::captain_context::is_steer(&part[i]));
        if let Some(i) = first {
            work.task = steer_text(&part[i]).to_string();
            work.by_user = resumed && steer_from(&part[i]).is_empty();
            work.briefed = matches!(author(&part[i]), "captain" | captain::STEER);
        }
        for (i, r) in part.iter().enumerate() {
            if crate::captain_context::is_steer(r) && !(resumed && first == Some(i)) {
                work.notes.push((c.line(steer_from(r), 80), c.cut(steer_text(r), NOTE_CHARS)));
            }
        }
        for (k, done) in answered(part, &results(part)) {
            let (name, raw, said) = (field(k, "name"), field(k, "arguments"), body(done));
            match name {
                "set_plan" if said.starts_with("Plan shown") => work.plan = plan::Plan::parse(raw).or(work.plan),
                "show_card" if said.starts_with("Card shown") => work.cards.extend(map::card(c, raw)),
                "write_file" | "edit_file" if !map::failed(said) => {
                    let path = c.line(field(&args(k), "path"), 200);
                    if !path.is_empty() && !path.starts_with("scratch://") && !work.files.contains(&path) && work.files.len() < 30 {
                        work.files.push(path);
                    }
                }
                _ => {}
            }
            work.shots.extend(images::list(c, done, id, false));
        }
        let extra = work.shots.len().saturating_sub(3);
        work.shots.drain(..extra);
        work.report = part.iter().rev().find(|r| !matches!(role(r), "tool" | "system")).filter(|r| closing(r)).map(|r| (body(r).to_string(), work.sum.outcome));
        if work.plan.is_none() {
            work.plan = carried.take();
        }
        carried = work.plan.clone().filter(plan::Plan::open);
        runs.push(work);
    }
    MemberWork { role: kind.into(), runs, touched: super::docs::touched(all) }
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect()
}

/// `summaryFor`: the stretch behind one card.
fn work_for<'a>(run: &Run, runs: &'a [Work]) -> Option<&'a Work> {
    let last = runs.last()?;
    if run.task.is_empty() && run.report.is_none() && run.resumed && run.later == 0 && last.report.is_some() {
        return None;
    }
    let guess = (runs.len() - 1).checked_sub(run.later).map(|i| &runs[i]);
    let fits = |w: &Work| {
        if !run.task.is_empty() {
            return flat(&w.task) == flat(&run.task);
        }
        match (&run.report, &w.report) {
            (Some((mine, "done")), Some((theirs, _))) if mine != "Done." => flat(mine) == flat(theirs),
            _ => true,
        }
    };
    if guess.is_some_and(fits) {
        return guess;
    }
    if !run.task.is_empty() || run.report.is_some() {
        if let Some(w) = runs.iter().rev().find(|w| fits(w)) {
            return Some(w);
        }
    }
    if run.task.is_empty() { guess } else { None }
}

// ---------- Building ----------

#[derive(Default, Clone)]
struct Run {
    key: String,
    id: String,
    name: String,
    role: String,
    task: String,
    resumed: bool,
    later: usize,
    started: bool,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    report: Option<(String, &'static str)>,
    ended: usize,
    notes: Vec<String>,
    fresh: bool,
    stands: bool,
    waiting: bool,
    holder: usize,
}

#[derive(Default)]
struct Steps {
    row: Option<usize>,
    names: Vec<String>,
    tools: Vec<Tool>,
    /// (index into `tools` this note comes before, text)
    notes: Vec<(usize, String)>,
    shots: Vec<Image>,
}

struct Ask {
    id: String,
    question: String,
    open: bool,
    answered: bool,
    picked: Vec<String>,
}

enum Kind {
    User { quote: Option<(String, String)>, images: Vec<Image> },
    Captain { ask: Option<Ask>, failed: bool },
    Handoff { id: String, name: String },
    Brief { id: String, name: String },
    Note { name: String, detail: String },
    Steps(Steps),
    Event(Value),
    Plan { plan: plan::Plan, updated: usize },
    Card(Card),
    Team(Vec<usize>),
    Child { id: String, name: String, task: String, summary: String },
    Macro { proposal: bool, id: String, name: String },
}

struct Item {
    key: String,
    row: usize,
    last: usize,
    at: Option<i64>,
    text: String,
    kind: Kind,
}

enum Later {
    Assign { seed: String, id: String, a: AssignArgs, live: bool },
    Steer { id: String, note: String },
    Resume { seed: String, id: String, name: String, task: String },
    Child { seed: String, id: String, name: String, task: String },
    Plan(plan::Plan),
    Item(String, String, Kind),
}

#[derive(Default)]
struct Builder {
    items: Vec<Item>,
    runs: Vec<Run>,
    latest: HashMap<String, usize>,
    names: HashMap<String, (String, String)>,
    children: HashMap<String, usize>,
    team: Option<usize>,
    work: Steps,
}

impl Builder {
    fn take_work(&mut self) -> Option<Steps> {
        let w = std::mem::take(&mut self.work);
        (!w.names.is_empty() || !w.notes.is_empty()).then_some(w)
    }

    fn flush(&mut self) {
        if let Some(w) = self.take_work() {
            let row = w.row.unwrap_or(0);
            let text = steps_summary(&w.names.iter().map(String::as_str).collect::<Vec<_>>());
            self.items.push(Item { key: format!("s{row}"), row, last: row, at: None, text, kind: Kind::Steps(w) });
        }
    }

    fn add(&mut self, key: String, row: usize, at: Option<i64>, text: &str, kind: Kind) -> usize {
        self.flush();
        self.items.push(Item { key, row, last: row, at, text: text.into(), kind });
        self.items.len() - 1
    }

    fn start(&mut self, key: String, row: usize, at: Option<i64>, mut run: Run) -> usize {
        let n = self.runs.len();
        run.key = format!("r{key}");
        if !run.id.is_empty() {
            self.latest.insert(run.id.clone(), n);
        }
        let tail = self.items.len().checked_sub(1);
        run.holder = match self.team.filter(|t| Some(*t) == tail) {
            Some(t) => {
                if let Kind::Team(list) = &mut self.items[t].kind {
                    list.push(n);
                }
                self.items[t].last = row;
                t
            }
            None => {
                let t = self.add(format!("t{key}"), row, at, &run.name, Kind::Team(vec![n]));
                self.team = Some(t);
                t
            }
        };
        self.runs.push(run);
        n
    }

    fn touch(&mut self, run: usize, row: usize) {
        let item = &mut self.items[self.runs[run].holder];
        item.last = item.last.max(row);
    }

    fn child(&mut self, key: String, row: usize, at: Option<i64>, id: &str, name: &str, task: &str, summary: &str) {
        if let Some(&i) = self.children.get(id) {
            if let Kind::Child { task: t, summary: s, .. } = &mut self.items[i].kind {
                if t.is_empty() {
                    *t = task.into();
                }
                if !summary.is_empty() {
                    *s = summary.into();
                }
            }
            return;
        }
        let i = self.add(key, row, at, name, Kind::Child { id: id.into(), name: name.into(), task: task.into(), summary: summary.into() });
        if !id.is_empty() {
            self.children.insert(id.into(), i);
        }
    }

    fn known_role(&self, id: &str) -> String {
        self.names.get(id).map(|n| n.1.clone()).unwrap_or_default()
    }
}

fn event_of(c: &Cleaner, call: &Value, result: &str) -> Option<(String, Value)> {
    let name = field(call, "name");
    let arg = |k: &str, max: usize| c.cut(field(&args(call), k), max);
    let (kind, label, subject, detail, mut more) = match name {
        "remember" => {
            re!(r"^Saved memory (\S+?)\.?$").captures(result)?;
            let label = if field(&args(call), "id").is_empty() { "Remembered" } else { "Updated memory" };
            ("memory", label.to_string(), arg("note", 1000), String::new(), json!({}))
        }
        "forget" if result == "Forgotten." => ("forgot", "Forgot a memory".into(), String::new(), String::new(), json!({})),
        "set_job" if result == "Job saved." => ("job", "New job".into(), arg("job", 2000), String::new(), json!({})),
        "create_routine" | "follow_up" => {
            let m = re!(r#"^(Routine|Follow-up) (\S+) "([\s\S]*)" is (?:on|set): (.+?)\.?$"#).captures(result)?;
            let once = &m[1] == "Follow-up";
            (if once { "follow_up" } else { "routine" }, m[1].to_string(), c.line(&m[3], 200), String::new(), json!({"trigger": c.line(&m[4], 100)}))
        }
        "remove_routine" => ("unscheduled", "Removed".into(), c.line(&re!(r#"^Removed "([\s\S]*)"\.$"#).captures(result)?[1], 200), String::new(), json!({})),
        "handoff" => ("handoff", "Handed to".into(), c.line(&re!(r"^Handed to ([\s\S]+?)\. You will hear back").captures(result)?[1], 80), arg("message", NOTE_CHARS), json!({})),
        _ => return None,
    };
    let text = if subject.is_empty() { label.clone() } else { format!("{label}: {subject}") };
    more["kind"] = json!("event");
    more["type"] = json!(kind);
    more["label"] = json!(label);
    put(&mut more, "subject", subject);
    put(&mut more, "detail", detail);
    Some((text, more))
}

fn put(v: &mut Value, key: &str, s: String) {
    if !s.is_empty() {
        v[key] = json!(s);
    }
}

fn flag(v: &mut Value, key: &str, on: bool) {
    if on {
        v[key] = json!(true);
    }
}

fn many<T: serde::Serialize>(v: &mut Value, key: &str, list: &[T]) {
    if !list.is_empty() {
        v[key] = json!(list);
    }
}

fn read_ask(all: &[Value], i: usize, call: &Value, done: Option<usize>, pending: Option<(&str, usize)>, answered: &mut HashSet<usize>) -> Option<Ask> {
    let q = question(call)?;
    let said = done.map(|d| body(&all[d]));
    if said.is_some_and(|s| s.starts_with("Error:") || s.starts_with("Skipped:")) {
        return None;
    }
    let mut at = None;
    for (n, next) in all.iter().enumerate().skip(i + 1) {
        if done == Some(n) {
            break;
        }
        if role(next) != "user" || is_auto(author(next)) {
            continue;
        }
        if said.is_none_or(|s| s == body(next)) {
            at = Some(n);
        }
        break;
    }
    let answer = at.map(|n| body(&all[n])).or(said).unwrap_or("");
    let mut labels: Vec<&str> = Vec::new();
    for o in &q.options {
        if !labels.contains(&o.as_str()) {
            labels.push(o);
        }
    }
    let multiple = args(call)["multiple"] == true && labels.len() > 1;
    let picked: Vec<String> = if labels.contains(&answer) {
        vec![answer.into()]
    } else if multiple && !answer.is_empty() && answer.split('\n').all(|p| labels.contains(&p.trim())) {
        answer.split('\n').map(|p| p.trim().into()).collect()
    } else {
        Vec::new()
    };
    if let Some(n) = at.filter(|&n| !picked.is_empty() && rows(&all[n], "images").is_empty()) {
        answered.insert(n);
    }
    let id = field(call, "id");
    Some(Ask { id: id.into(), open: done.is_none() && at.is_none() && pending == Some((id, i)), question: q.question, answered: !answer.is_empty(), picked })
}

/// `pendingAsk` in src/lib/captain.ts.
fn pending_ask(all: &[Value]) -> Option<(&str, usize)> {
    let done: HashSet<&str> = all.iter().filter(|r| role(r) == "tool").map(|r| field(r, "tool_call_id")).collect();
    all.iter().enumerate().rev().filter(|(_, r)| role(r) == "assistant").find_map(|(i, r)| {
        calls(r).iter().find(|k| !field(k, "id").is_empty() && !done.contains(field(k, "id")) && question(k).is_some()).map(|k| (field(k, "id"), i))
    })
}

/// `captainRetry`, as the text a phone can send.
fn retry(c: &Cleaner, all: &[Value], res: &Results) -> Option<String> {
    let mut end = None;
    for (i, r) in all.iter().enumerate().rev() {
        if role(r) == "user" {
            return None;
        }
        if role(r) != "assistant" || !own(author(r)) || is_app_call(r) {
            continue;
        }
        if !calls(r).is_empty() {
            return None;
        }
        if body(r).is_empty() {
            continue;
        }
        if !is_failure(r) {
            return None;
        }
        end = Some(i);
        break;
    }
    let end = end?;
    let carry = Some(CARRY_ON.to_string());
    let Some(at) = all[..end].iter().rposition(|r| role(r) == "user") else { return carry };
    let prompt = &all[at];
    let (text, who, name) = (body(prompt), author(prompt), c.line(field(prompt, "author_name"), 80));
    let or = |d: &'static str| if name.is_empty() { d.to_string() } else { name.clone() };
    if is_auto(who) {
        if text.is_empty() {
            return carry;
        }
        return Some(match who {
            "routine" => format!("Please run {} again.", if name.is_empty() { "that routine".into() } else { format!("\"{name}\"") }),
            "child_start" => format!("Please try the job {} gave you again.", or("your parent captain")),
            "handoff" => format!("Please try the work {} handed you again.", or("the other captain")),
            _ if name.is_empty() => "Please pick up where that failed.".into(),
            _ => format!("Please pick up where that failed and continue after {name} finished."),
        });
    }
    if text.is_empty() || !rows(prompt, "images").is_empty() {
        return carry;
    }
    let asked: HashSet<&str> = all[..at].iter().rev().take_while(|r| role(r) != "user").flat_map(calls).filter(|k| field(k, "name") == "ask_user").map(|k| field(k, "id")).collect();
    if all[at + 1..].iter().any(|r| role(r) == "tool" && asked.contains(field(r, "tool_call_id")) && body(r) == text) {
        return carry;
    }
    const ONCE: [&str; 11] = ["assign", "create_child_captain", "finish_job", "message_member", "handoff", "create_routine", "run_macro", "propose_macro", "follow_up", "run_command", "edit_file"];
    let started = (at + 1..end).any(|i| {
        calls(&all[i]).iter().enumerate().any(|(j, k)| {
            let said = res.get(&(i, j)).map_or("", |&d| body(&all[d]));
            ONCE.contains(&field(k, "name")) && said != "busy" && !map::failed(said)
        })
    });
    let clean = c.text(text);
    // Resending scrubbed or shortened text would ask for something else.
    if started || clean != text || text.chars().count() > super::proto::MAX_TEXT { carry } else { Some(clean) }
}

/// What surrounds the transcript.
pub(crate) struct Around<'a> {
    pub captain: &'a str,
    pub created: i64,
    pub busy: bool,
    pub live: &'a [LiveMember],
    pub approvals: &'a [Approval],
    pub macros: &'a [MacroRun],
    pub proposals: &'a [MacroProposal],
    /// Reports go straight to the user.
    pub reports_stand: bool,
    /// (phase, summary) of a child captain.
    pub child: &'a dyn Fn(&str) -> Option<(String, String)>,
    pub work: &'a dyn Fn(&str) -> Option<Arc<MemberWork>>,
    /// Collects the keys of runs whose shown task the captain didn't write, and
    /// ids of child items whose summary isn't the one stored for that child.
    pub foreign: Option<&'a std::cell::RefCell<HashSet<String>>>,
}

pub(crate) fn build(c: &Cleaner, all: &[Value], now: &Around) -> Vec<Message> {
    let res = results(all);
    let result_of = |i: usize, j: usize| res.get(&(i, j)).map(|&d| body(&all[d]));
    let mut shown = channel(all);
    let pending = pending_ask(all);
    let last_user = all.iter().rposition(|r| role(r) == "user");
    let last_own = all.iter().rposition(|r| matches!(role(r), "user" | "assistant") && author(r) != "teammate");

    let mut b = Builder::default();
    let mut claimed: HashSet<&str> = HashSet::new();
    for (i, r) in all.iter().enumerate() {
        if role(r) == "assistant" && author(r) == "teammate" && !field(r, "author_id").is_empty() {
            b.names.entry(field(r, "author_id").into()).or_insert_with(|| (crate::captain_context::author(r).into(), String::new()));
        }
        for (j, k) in calls(r).iter().enumerate() {
            let name = field(k, "name");
            if !matches!(name, "assign" | "message_member") {
                continue;
            }
            let id = started_id(result_of(i, j).unwrap_or(""));
            if id.is_empty() {
                continue;
            }
            claimed.insert(id);
            if name == "assign" {
                if let Ok(a) = captain::parse_assign(field(k, "arguments")) {
                    b.names.insert(id.into(), (a.name, a.role));
                }
            }
        }
    }

    let mut plans: HashMap<String, usize> = HashMap::new();
    let mut answered: HashSet<usize> = HashSet::new();
    let mut ask: Option<Ask> = None;
    let (mut quiet, mut replied, mut asking) = (false, false, false);
    let mut turn_start = 0;
    let mut replies: Vec<String> = Vec::new();

    for (i, r) in all.iter().enumerate() {
        let (text, who, at) = (body(r), author(r), stamp(r));
        let item = shown.remove(&i);

        if role(r) == "user" {
            b.flush();
            b.team = None;
            replies.clear();
            replied = false;
            quiet = who == "routine" && map::quiet_turn(all, i);
            if answered.contains(&i) {
                continue;
            }
            if who == "wake" && text.starts_with(RECORDED) {
                let told = format!("\n{}", auto_body(text));
                for run in &mut b.runs {
                    if (run.fresh || (run.report.is_some() && run.ended > turn_start)) && told.contains(&format!("\n{} has finished.", run.name)) {
                        run.stands = true;
                        run.fresh = true;
                    }
                }
            }
            turn_start = i;
            if who == "wake" {
                for (n, (id, name, summary)) in split_child_reports(auto_body(text)).0.into_iter().enumerate() {
                    b.child(format!("k{i}.{n}"), i, at, &id, &name, "", if summary.is_empty() { "Done." } else { &summary });
                }
            }
            let key = format!("m{i}");
            match item {
                Some(Channel::User) => {
                    let (quote, said) = match re!(r"(?s)^> \*\*([^*\n]+?):\*\* ([^\n]+)(?:\n\n(.*))?$").captures(text) {
                        Some(m) => (Some((m[1].to_string(), m[2].to_string())), m.get(3).map_or("", |s| s.as_str().trim()).to_string()),
                        None => (None, text.to_string()),
                    };
                    b.add(key, i, at, &said, Kind::User { quote, images: images::list(c, r, "", true) });
                }
                Some(Channel::Note { name, text: note }) => {
                    let detail = if who != "routine" && text.starts_with(RETRY_HEAD) {
                        String::new()
                    } else {
                        let said = re!(r#"^(Routine|Follow-up) "[^"]*": "#).replace(auto_body(text), "");
                        said.split("\n\nWhat triggered it").next().unwrap_or("").trim().to_string()
                    };
                    b.add(key, i, at, &note, Kind::Note { name, detail });
                }
                Some(Channel::Brief { id, name, text }) => { b.add(key, i, at, &text, Kind::Brief { id, name }); }
                Some(Channel::Handoff { id, name, text }) => { b.add(key, i, at, &text, Kind::Handoff { id, name }); }
                _ if !is_auto(who) && text.is_empty() && !rows(r, "images").is_empty() => {
                    b.add(key, i, at, "", Kind::User { quote: None, images: images::list(c, r, "", true) });
                }
                _ => {}
            }
            continue;
        }
        if role(r) != "assistant" {
            continue;
        }

        if matches!(item, Some(Channel::Teammate)) {
            let (id, name) = (field(r, "author_id"), crate::captain_context::author(r));
            if text.starts_with(plan::LIMIT_NOTE) {
                b.add(format!("m{i}"), i, at, text, Kind::Note { name: String::new(), detail: String::new() });
                continue;
            }
            let mut found = if id.is_empty() { None } else { b.latest.get(id).copied() };
            if found.is_none() && !id.is_empty() && !claimed.contains(id) {
                found = b.runs.iter().position(|x| x.id.is_empty() && plan::same(&x.name, name));
                if let Some(n) = found {
                    b.runs[n].id = id.into();
                    b.latest.insert(id.into(), n);
                }
            }
            let starting = crate::captain_context::is_start(text);
            let decision = re!(r"(?is)^(needs approval|approved|denied):\s*(.*)$").captures(text);
            let open = found.is_some_and(|n| b.runs[n].report.is_none());
            let n = match found {
                Some(n) if open && !(starting && b.runs[n].started) => n,
                _ => {
                    let kind = found.map(|n| b.runs[n].role.clone()).filter(|k| !k.is_empty()).unwrap_or_else(|| b.known_role(id));
                    b.start(format!("{i}"), i, at, Run { id: id.into(), name: name.into(), role: kind, resumed: found.is_some(), ..Default::default() })
                }
            };
            b.touch(n, i);
            let group = &mut b.items[b.runs[n].holder];
            if group.at.is_none() {
                group.at = at;
            }
            let run = &mut b.runs[n];
            if starting {
                run.started = true;
                run.started_at = at;
            } else if decision.is_none() {
                run.ended_at = at;
                run.report = Some((text.into(), outcome(text)));
                run.fresh = true;
                run.ended = i;
            }
            continue;
        }
        if !own(who) {
            continue;
        }

        if calls(r).is_empty() {
            if matches!(item, Some(Channel::Captain)) {
                let asked = if ask.as_ref().is_some_and(|a| a.question == text) { ask.take() } else { None };
                for run in b.runs.iter_mut().filter(|x| x.report.is_some()) {
                    run.fresh = false;
                }
                replied = true;
                b.team = None;
                b.add(format!("m{i}"), i, at, text, Kind::Captain { ask: asked, failed: is_failure(r) });
            } else if !text.is_empty() && !quiet && !is_quiet(text) && is_working_note(all, i) {
                b.work.row.get_or_insert(i);
                let n = b.work.tools.len();
                b.work.notes.push((n, c.cut(text, NOTE_CHARS)));
            }
            continue;
        }

        ask = None;
        if quiet {
            continue;
        }
        let mut kept: Vec<(usize, &Value)> = Vec::new();
        let mut later: Vec<Later> = Vec::new();
        for (j, k) in calls(r).iter().enumerate() {
            let (name, raw) = (field(k, "name"), field(k, "arguments"));
            if name.is_empty() {
                continue;
            }
            let result = result_of(i, j);
            let live = result.is_none() && last_user.is_none_or(|l| i > l);
            let seed = format!("{i}.{j}");
            match name {
                "assign" => {
                    if let Ok(a) = captain::parse_assign(raw) {
                        if result.map_or(live, |s| s != "busy" && !map::failed(s)) {
                            later.push(Later::Assign { seed, id: started_id(result.unwrap_or("")).into(), a, live });
                            continue;
                        }
                    }
                }
                "message_member" => {
                    let a = args(k);
                    let (note, wanted) = (field(&a, "message"), field(&a, "name"));
                    if !note.is_empty() && result.map_or(live, |s| !map::failed(s)) {
                        let mut known = started_id(result.unwrap_or("")).to_string();
                        if known.is_empty() {
                            known = if b.names.contains_key(wanted) { wanted.into() } else { b.runs.iter().rev().find(|x| !x.id.is_empty() && plan::same(&x.name, wanted)).map(|x| x.id.clone()).unwrap_or_default() };
                        }
                        let current = b.latest.get(&known).map(|&n| &b.runs[n]);
                        let steered = match result {
                            None => current.is_some_and(|x| x.report.is_none()),
                            Some(s) => s.split('\n').next().unwrap_or("").contains(" will read this before their next step."),
                        };
                        if steered {
                            later.push(Later::Steer { id: known, note: note.into() });
                        } else {
                            let who = result.and_then(|s| re!(r"^(.+?) (?:started\.|is queued)").captures(s)).map(|m| m[1].to_string()).filter(|s| !s.is_empty())
                                .or_else(|| b.names.get(&known).map(|n| n.0.clone()).filter(|s| !s.is_empty()))
                                .or_else(|| current.map(|x| x.name.clone()).filter(|s| !s.is_empty()))
                                .unwrap_or_else(|| wanted.into());
                            later.push(Later::Resume { seed, id: known, name: who, task: note.into() });
                        }
                        continue;
                    }
                }
                "create_child_captain" => {
                    let a = args(k);
                    let started = result.and_then(|s| re!(r"^Started child captain ([\s\S]+?)\.\s*\nChild id:\s*(\S+)$").captures(s));
                    let who = started.as_ref().map(|m| m[1].trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| field(&a, "name").split_whitespace().collect::<Vec<_>>().join(" "));
                    if !who.is_empty() && (started.is_some() || live) {
                        later.push(Later::Child { seed, id: started.map(|m| m[2].to_string()).unwrap_or_default(), name: who, task: field(&a, "task").into() });
                        continue;
                    }
                }
                "run_macro" | "propose_macro" => {
                    if live {
                        continue;
                    }
                    let proposal = name == "propose_macro";
                    let pattern = if proposal { re!(r#"^Proposed macro "([\s\S]*?)"\. [\s\S]*\nMacro proposal id: (\S+)$"#) } else { re!(r#"^Started macro "([\s\S]*?)"\. [\s\S]*\nMacro run id: (\S+)$"#) };
                    if let Some(m) = result.and_then(|s| pattern.captures(s)) {
                        later.push(Later::Item(format!("c{seed}"), m[1].into(), Kind::Macro { proposal, id: m[2].into(), name: m[1].into() }));
                        continue;
                    }
                }
                "finish_job" => continue,
                "ask_user" => {
                    if ask.is_none() {
                        if let Some(q) = read_ask(all, i, k, res.get(&(i, j)).copied(), pending, &mut answered) {
                            asking |= q.open;
                            ask = Some(q);
                            continue;
                        }
                    }
                }
                "set_plan" => match result.filter(|s| s.starts_with("Plan shown")).and_then(|_| plan::Plan::parse(raw)) {
                    Some(p) => {
                        later.push(Later::Plan(p));
                        continue;
                    }
                    None if live => continue,
                    None => {}
                },
                "show_card" => match result.filter(|s| s.starts_with("Card shown")).and_then(|_| map::card(c, raw)) {
                    Some(card) => {
                        later.push(Later::Item(format!("c{seed}"), card.title.clone(), Kind::Card(card)));
                        continue;
                    }
                    None if live => continue,
                    None => {}
                },
                "suggest_replies" => {
                    if result.is_some_and(|s| s.starts_with("They will appear")) {
                        replies = map::replies(c, raw);
                    }
                    continue;
                }
                "stop_member" if result.is_some_and(|s| s.starts_with("Stopping ")) => continue,
                "stop_member" => {}
                _ => {
                    if let Some((said, e)) = result.and_then(|s| event_of(c, k, s)) {
                        later.push(Later::Item(format!("c{seed}"), said, Kind::Event(e)));
                        continue;
                    }
                }
            }
            kept.push((j, k));
        }

        let note = if !text.is_empty() && !is_quiet(text) && ask.as_ref().is_none_or(|a| a.question != text) { text } else { "" };
        if !kept.is_empty() || !note.is_empty() {
            b.work.row.get_or_insert(i);
            if !note.is_empty() {
                let n = b.work.tools.len();
                b.work.notes.push((n, c.cut(note, NOTE_CHARS)));
            }
            for (j, k) in kept {
                let name = field(k, "name");
                let done = res.get(&(i, j)).map(|&d| &all[d]);
                let status = match done {
                    Some(d) if map::failed(body(d)) => "error",
                    Some(_) => "done",
                    None if now.busy && last_own == Some(i) => "running",
                    None => "error",
                };
                b.work.names.push(name.into());
                b.work.tools.push(map::tool(c, name, field(k, "arguments"), status));
                if let Some(d) = done {
                    b.work.shots.extend(images::list(c, d, "", false));
                }
            }
        }
        for l in later {
            match l {
                Later::Assign { seed, id, a, live } => { b.start(seed, i, at, Run { id, name: a.name, role: a.role, task: a.task, waiting: live, ..Default::default() }); }
                Later::Steer { id, note } => {
                    if let Some(&n) = b.latest.get(&id) {
                        b.runs[n].notes.push(note);
                        b.touch(n, i);
                    }
                }
                Later::Resume { seed, id, name, task } => {
                    let kind = b.known_role(&id);
                    b.start(seed, i, at, Run { id, name, role: kind, task, resumed: true, ..Default::default() });
                }
                Later::Child { seed, id, name, task } => b.child(format!("k{seed}"), i, at, &id, &name, &task, ""),
                Later::Plan(p) => {
                    let key = p.title.to_lowercase();
                    if let Some(Item { kind: Kind::Plan { plan: old, updated }, .. }) = plans.get(&key).map(|&n| &mut b.items[n]) {
                        if old.open() {
                            *old = p;
                            *updated = i;
                            continue;
                        }
                    }
                    let n = b.add(format!("p{i}.{}", b.items.len()), i, at, &p.title.clone(), Kind::Plan { plan: p, updated: i });
                    plans.insert(key, n);
                }
                Later::Item(key, said, kind) => { b.add(key, i, at, &said, kind); }
            }
        }
    }

    let trailing = b.take_work();
    let after = aftermaths(all, &res, last_user);
    let mut seen: HashMap<String, usize> = HashMap::new();
    for run in b.runs.iter_mut().rev().filter(|x| !x.id.is_empty()) {
        let n = seen.entry(run.id.clone()).or_default();
        run.later = *n;
        *n += 1;
    }
    let runs = &mut b.runs;
    let mut items = std::mem::take(&mut b.items);
    items.retain_mut(|item| match &mut item.kind {
        Kind::Team(list) => {
            list.retain(|&n| !runs[n].id.is_empty() || runs[n].waiting);
            !list.is_empty()
        }
        _ => true,
    });
    with_macros(&mut items, now.macros);
    with_live(&mut items, runs, now.live);

    let replies = if replied && !asking && trailing.is_none() { replies } else { Vec::new() };
    if let Some(w) = trailing {
        let row = w.row.unwrap_or(0);
        let text = steps_summary(&w.names.iter().map(String::as_str).collect::<Vec<_>>());
        items.push(Item { key: format!("s{row}"), row, last: usize::MAX, at: None, text, kind: Kind::Steps(w) });
    }
    let again = if matches!(items.last().map(|i| &i.kind), Some(Kind::Captain { failed: true, .. })) { retry(c, all, &res) } else { None };
    render(c, items, runs, &after, now, replies, again)
}

/// `withMacroRuns`: runs the user started, and live ones not in the transcript yet.
fn with_macros(items: &mut Vec<Item>, runs: &[MacroRun]) {
    let named: HashSet<&str> = items.iter().filter_map(|i| if let Kind::Macro { id, .. } = &i.kind { Some(id.as_str()) } else { None }).collect();
    let mut extra: Vec<&MacroRun> = runs.iter().filter(|r| !named.contains(r.id.as_str()) && (r.started_by == "user" || r.live())).collect();
    if extra.is_empty() {
        return;
    }
    extra.sort_by_key(|r| r.started_at);
    let mut extra = extra.into_iter().peekable();
    let place = |r: &MacroRun, row: usize| Item { key: format!("x{}", r.id), row, last: row, at: Some(r.started_at), text: r.name.clone(), kind: Kind::Macro { proposal: false, id: r.id.clone(), name: r.name.clone() } };
    let mut out = Vec::with_capacity(items.len());
    let mut row = 0;
    for item in items.drain(..) {
        while let Some(r) = extra.next_if(|r| item.at.is_some_and(|at| at > r.started_at)) {
            out.push(place(r, row));
        }
        row = item.last;
        out.push(item);
    }
    out.extend(extra.map(|r| place(r, row + 1)));
    *items = out;
}

/// `withLiveRuns`: cards for live members the transcript doesn't show yet.
fn with_live(items: &mut Vec<Item>, runs: &mut Vec<Run>, live: &[LiveMember]) {
    if live.is_empty() {
        return;
    }
    let mut last: HashMap<String, usize> = HashMap::new();
    let mut unbound: HashSet<String> = HashSet::new();
    let shown: Vec<usize> = items.iter().flat_map(|i| if let Kind::Team(l) = &i.kind { l.clone() } else { Vec::new() }).collect();
    for &n in &shown {
        if runs[n].id.is_empty() { unbound.insert(runs[n].name.to_lowercase()); } else { last.insert(runs[n].id.clone(), n); }
    }
    let mut extra = Vec::new();
    for l in live {
        let before = last.get(&l.id).copied();
        match before {
            Some(n) if runs[n].report.is_none() || !runs[n].ended_at.is_some_and(|e| l.started_at > e + 1000) => continue,
            None if unbound.contains(&l.name.to_lowercase()) => continue,
            _ => {}
        }
        for &n in &shown {
            if runs[n].id == l.id {
                runs[n].later += 1;
            }
        }
        extra.push(runs.len());
        runs.push(Run { key: format!("rl{}", l.id), id: l.id.clone(), name: l.name.clone(), role: l.role.clone(), resumed: before.is_some(), ..Default::default() });
    }
    if let Some(&first) = extra.first() {
        let end = items.last().map_or(0, |i| i.last) + 1;
        items.push(Item { key: format!("tl{}", runs[first].id), row: end, last: end, at: None, text: runs[first].name.clone(), kind: Kind::Team(extra) });
    }
}

// ---------- Plans ----------

struct Plans {
    /// Latest run of each member, newest first, with its card's last row.
    latest: Vec<(usize, usize)>,
    current: Option<usize>,
    moving: bool,
}

impl Plans {
    fn find(&self, runs: &[Run], name: &str) -> Option<(usize, usize)> {
        if name.is_empty() {
            return None;
        }
        self.latest.iter().copied().find(|&(n, _)| runs[n].id == name || plan::same(&runs[n].name, name))
    }

    fn of(items: &[Item], runs: &[Run], now: &Around) -> Self {
        let mut seen = HashSet::new();
        let mut latest = Vec::new();
        for item in items.iter().rev() {
            if let Kind::Team(list) = &item.kind {
                for &n in list.iter().rev() {
                    if seen.insert(if runs[n].id.is_empty() { &runs[n].key } else { &runs[n].id }) {
                        latest.push((n, item.last));
                    }
                }
            }
        }
        let mut p = Plans { latest, current: None, moving: false };
        let mut best: Option<(usize, usize, &plan::Plan)> = None;
        let mut from: Option<usize> = None;
        for (n, item) in items.iter().enumerate() {
            match &item.kind {
                Kind::Plan { plan, updated } if best.is_none_or(|b| *updated >= b.1) => best = Some((n, *updated, plan)),
                Kind::User { .. } | Kind::Brief { .. } => from = Some(item.row),
                Kind::Handoff { id, .. } if !id.is_empty() => from = Some(item.row),
                Kind::Note { name, .. } if !name.is_empty() => from = Some(item.row),
                _ => {}
            }
        }
        if let Some((n, updated, plan)) = best.filter(|b| b.2.open()) {
            p.current = Some(n);
            let from = from.unwrap_or(0);
            let in_play = updated >= from || plan.steps.iter().any(|s| {
                s.open() && !s.member.is_empty() && (now.live.iter().any(|l| l.id == s.member || plan::same(&l.name, &s.member)) || p.find(runs, &s.member).is_some_and(|h| h.1 >= from))
            });
            p.moving = in_play && (now.busy || now.macros.iter().any(MacroRun::live) || !now.live.is_empty());
        }
        p
    }

    fn view(&self, c: &Cleaner, plan: &plan::Plan, current: bool, runs: &[Run], now: &Around) -> Value {
        let moving = current && self.moving;
        let busy = now.busy || now.macros.iter().any(MacroRun::live);
        let shown: Plan = map::plan_of(c, plan);
        let mut v = json!(shown);
        v["kind"] = json!("plan");
        flag(&mut v, "current", current);
        flag(&mut v, "moving", moving);
        for (i, s) in plan.steps.iter().take(shown.steps.len()).enumerate() {
            let run = self.find(runs, &s.member).map(|(n, _)| &runs[n]);
            let theirs = || plan.steps.iter().enumerate().filter(|(_, o)| o.open() && plan::same(&o.member, &s.member));
            let owner = theirs().find(|(_, o)| o.status == "active").or_else(|| theirs().next()).map(|o| o.0) == Some(i);
            let mine = run.filter(|_| owner);
            let state = if !s.open() {
                s.status.as_str()
            } else {
                let going = mine.filter(|r| r.report.is_none()).and_then(|r| {
                    let live = if r.later == 0 { now.live.iter().find(|l| l.id == r.id) } else { None };
                    if !r.id.is_empty() && now.approvals.iter().any(|a| a.member_id == r.id) {
                        Some("waiting")
                    } else if let Some(l) = live {
                        Some(if l.status == "Queued" { "queued" } else { "working" })
                    } else {
                        (r.id.is_empty() && busy).then_some("working")
                    }
                });
                going.unwrap_or_else(|| match mine.and_then(|r| r.report.as_ref()) {
                    _ if s.status != "active" => "todo",
                    Some((_, "failed")) => "failed",
                    Some((_, "stopped")) => "stopped",
                    Some(_) => if moving && busy { "checking" } else { "paused" },
                    None => if moving { "working" } else { "paused" },
                })
            };
            v["steps"][i]["state"] = json!(state);
            if let Some(r) = run.filter(|r| !r.id.is_empty()) {
                v["steps"][i]["member_id"] = json!(r.id);
            }
        }
        v
    }
}

// ---------- Output ----------

fn run_view(c: &Cleaner, run: &Run, work: Option<&MemberWork>, after: &After, now: &Around) -> (Value, String) {
    let w = work.and_then(|m| work_for(run, &m.runs));
    let live = now.live.iter().any(|l| l.id == run.id);
    let waits = now.approvals.iter().any(|a| a.member_id == run.id);
    // A report the member saved counts when its post never arrived.
    let report = run.report.as_ref().or_else(|| w.filter(|_| !live && !waits && run.later == 0).and_then(|w| w.report.as_ref()));
    let name = c.line(&run.name, 80);
    let kind = [run.role.as_str(), now.live.iter().find(|l| l.id == run.id).map_or("", |l| l.role.as_str()), work.map_or("", |m| m.role.as_str())].into_iter().find(|k| !k.is_empty()).unwrap_or("");
    let mut v = json!({"key": run.key, "id": run.id, "name": name, "role": c.line(kind, 20)});
    let task = if run.task.is_empty() { w.map_or("", |w| w.task.as_str()) } else { &run.task };
    put(&mut v, "task", c.cut(task, TASK_CHARS));
    if let Some(foreign) = now.foreign {
        if run.task.is_empty() && !w.is_some_and(|w| w.briefed) {
            foreign.borrow_mut().insert(run.key.clone());
        }
    }
    flag(&mut v, "resumed", run.resumed);
    flag(&mut v, "by_user", run.resumed && run.task.is_empty() && w.is_some_and(|w| w.by_user));
    flag(&mut v, "later", run.later > 0);
    flag(&mut v, "started", run.started);
    flag(&mut v, "stands", run.fresh && (now.reports_stand || run.stands));
    if let Some(t) = run.started_at { v["started_at"] = json!(t); }
    if let Some(t) = run.ended_at { v["ended_at"] = json!(t); }
    let mut said = String::new();
    if let Some((text, how)) = report {
        said = c.cut(text.strip_prefix(FAILURE_PREFIX).unwrap_or(text), REPORT_CHARS);
        v["report"] = json!(said);
        v["outcome"] = json!(how);
    }
    let lead = c.line(now.captain, 80);
    let notes: Vec<Value> = match w.filter(|w| !w.notes.is_empty()) {
        Some(w) => w.notes.iter().rev().take(8).rev().map(|(from, t)| json!({"from": if from == "Captain" { &lead } else { from }, "text": t})).collect(),
        None => run.notes.iter().rev().take(8).rev().map(|t| json!({"from": lead, "text": c.cut(t, NOTE_CHARS)})).collect(),
    };
    many(&mut v, "notes", &notes);
    if let Some(w) = w {
        let s = &w.sum;
        let mut sum = Map::new();
        for (k, n) in [("steps", s.steps), ("files", s.files), ("additions", s.additions), ("deletions", s.deletions)] {
            if n > 0 {
                sum.insert(k.into(), json!(n));
            }
        }
        let mut sum = Value::Object(sum);
        many(&mut sum, "paths", &w.files);
        many(&mut sum, "checks", &s.checks);
        if sum.as_object().is_some_and(|o| !o.is_empty()) {
            v["work"] = sum;
        }
        many(&mut v, "images", &w.shots);
        if let Some(p) = w.plan.as_ref().filter(|_| report.is_none()) {
            v["plan"] = json!(map::plan_of(c, p));
        }
        let mut cards = w.cards.clone();
        if run.report.is_some() {
            for card in &mut cards {
                after.mark(card, run.ended, &name, false);
            }
        }
        many(&mut v, "cards", &cards);
    }
    (v, said)
}

fn macro_view(c: &Cleaner, proposal: bool, id: &str, name: &str, now: &Around) -> Value {
    let mut v = json!({"kind": "macro", "what": if proposal { "proposal" } else { "run" }, "id": id, "name": c.line(name, 120)});
    if proposal {
        if let Some(p) = now.proposals.iter().find(|p| p.id == id) {
            v["status"] = json!(p.status);
            put(&mut v, "reason", c.cut(&p.reason, 1000));
            put(&mut v, "description", c.cut(&p.draft.description, 600));
            let steps: Vec<Value> = p.draft.steps.iter().take(40).map(|s| json!({"title": c.line(if s.title.is_empty() { &s.kind } else { &s.title }, 160), "status": "pending"})).collect();
            many(&mut v, "steps", &steps);
        }
        return v;
    }
    let Some(r) = now.macros.iter().find(|r| r.id == id) else { return v };
    v["name"] = json!(c.line(&r.name, 120));
    v["status"] = json!(r.status);
    v["started_at"] = json!(r.started_at);
    if r.ended_at > 0 {
        v["ended_at"] = json!(r.ended_at);
    }
    put(&mut v, "error", c.cut(&r.error, 1000));
    let steps: Vec<Value> = r.steps.iter().take(40).map(|s| {
        let mut o = json!({"title": c.line(if s.title.is_empty() { &s.kind } else { &s.title }, 160), "status": s.status});
        if s.duration_ms > 0 {
            o["ms"] = json!(s.duration_ms);
        }
        put(&mut o, "error", c.cut(&s.error, 400));
        o
    }).collect();
    many(&mut v, "steps", &steps);
    if r.status == crate::captain_macros::WAITING {
        let head = format!("Run macro \"{}\"", r.name);
        if let Some(a) = now.approvals.iter().find(|a| a.member_id.is_empty() && (a.action == head || a.action.starts_with(&format!("{head}\n")))) {
            v["approval_id"] = json!(a.id);
        }
    }
    v
}

fn render(c: &Cleaner, items: Vec<Item>, runs: &[Run], after: &After, now: &Around, replies: Vec<String>, mut again: Option<String>) -> Vec<Message> {
    let plans = Plans::of(&items, runs, now);
    let work: HashMap<&str, Arc<MemberWork>> = plans.latest.iter().map(|&(n, _)| runs[n].id.as_str()).filter(|id| !id.is_empty()).take(SUMMARIZED).filter_map(|id| Some((id, (now.work)(id)?))).collect();
    let lead = c.line(now.captain, 80);
    let mut clock = now.created;
    let count = items.len();
    let mut out = Vec::with_capacity(count);
    for (n, item) in items.into_iter().enumerate() {
        clock = item.at.unwrap_or(clock);
        let mut m = Message { id: item.key, role: "captain".into(), author: lead.clone(), at: clock, ..Default::default() };
        let mut f = match item.kind {
            Kind::User { quote, images } => {
                m.role = "user".into();
                m.author = "You".into();
                m.text = c.cut(&item.text, TEXT_CHARS);
                m.images = images;
                let mut f = json!({"kind": "user"});
                if let Some((who, text)) = quote {
                    f["quote"] = json!({"who": c.line(&who, 80), "text": c.cut(&text, 400)});
                }
                f
            }
            Kind::Captain { ask, failed } => {
                let mut f = json!({"kind": "captain"});
                m.text = c.cut(&item.text, TEXT_CHARS);
                if let Some(a) = ask {
                    let picked: Vec<String> = a.picked.iter().map(|p| c.cut(p, 300)).collect();
                    f["ask"] = json!({"id": a.id, "open": a.open, "answered": a.answered, "picked": picked});
                } else if failed {
                    m.role = "system".into();
                    m.author = "TwanAgent".into();
                    m.text = c.cut(&item.text, 2000);
                    f["failed"] = json!(true);
                    if n + 1 == count {
                        put(&mut f, "retry", again.take().unwrap_or_default());
                    }
                }
                f
            }
            Kind::Handoff { id, name } => {
                m.role = "member".into();
                m.author = c.line(&name, 80);
                m.text = c.cut(&item.text, TEXT_CHARS);
                json!({"kind": "handoff", "id": id})
            }
            Kind::Brief { id, name } => {
                m.role = "system".into();
                m.author = c.line(&name, 80);
                m.text = c.cut(&item.text, TEXT_CHARS);
                json!({"kind": "brief", "id": id})
            }
            Kind::Note { detail, .. } => {
                m.role = "system".into();
                m.author = "TwanAgent".into();
                m.text = c.cut(&item.text, 2000);
                let mut f = json!({"kind": "note"});
                put(&mut f, "detail", c.cut(&detail, NOTE_CHARS));
                f
            }
            Kind::Steps(mut w) => {
                let cut = w.tools.len().saturating_sub(MOST_STEPS);
                let mut f = json!({"kind": "steps", "count": w.names.len()});
                let skip = w.notes.len().saturating_sub(20);
                let notes: Vec<Value> = w.notes.drain(skip..).map(|(at, text)| json!({"at": at.saturating_sub(cut), "text": text})).collect();
                many(&mut f, "notes", &notes);
                flag(&mut f, "trailing", item.last == usize::MAX);
                w.tools.drain(..cut);
                let extra = w.shots.len().saturating_sub(images::MOST);
                w.shots.drain(..extra);
                m.text = item.text;
                m.tools = w.tools;
                m.images = w.shots;
                f
            }
            Kind::Event(e) => {
                m.role = "system".into();
                m.author = "TwanAgent".into();
                m.text = item.text;
                e
            }
            Kind::Plan { plan, .. } => {
                let shown = map::plan_of(c, &plan);
                let f = plans.view(c, &plan, plans.current == Some(n), runs, now);
                m.card = Some(Card { kind: "plan".into(), title: shown.title.clone(), data: json!(shown) });
                f
            }
            Kind::Card(mut card) => {
                after.mark(&mut card, item.row, "", true);
                m.card = Some(card);
                json!({"kind": "card"})
            }
            Kind::Team(list) => {
                let mut views = Vec::new();
                let mut said = Vec::new();
                for &r in &list {
                    let (v, text) = run_view(c, &runs[r], work.get(runs[r].id.as_str()).map(Arc::as_ref), after, now);
                    views.push(v);
                    said.push((c.line(&runs[r].name, 80), text));
                }
                // Older phones read these two fields.
                m.role = "member".into();
                if let [(name, text)] = said.as_slice() {
                    m.author = name.clone();
                    m.text = if text.is_empty() { "Working on it.".into() } else { text.clone() };
                } else {
                    m.author = format!("{} members", said.len());
                    m.text = said.iter().map(|(name, text)| format!("**{name}**: {}", if text.is_empty() { "Working on it." } else { text })).collect::<Vec<_>>().join("\n\n");
                }
                json!({"kind": "team", "runs": views})
            }
            Kind::Child { id, name, task, summary } => {
                let known = if id.is_empty() { None } else { (now.child)(&id) };
                let (phase, kept) = known.unwrap_or_default();
                if let Some(foreign) = now.foreign.filter(|_| kept.trim().is_empty()) {
                    // Text cut from a follow-up can carry notes the user wrote.
                    foreign.borrow_mut().insert(m.id.clone());
                }
                let summary = if kept.trim().is_empty() { summary } else { kept };
                m.role = "member".into();
                m.author = c.line(&name, 80);
                m.text = c.cut(if summary.is_empty() { &task } else { &summary }, TASK_CHARS);
                let mut f = json!({"kind": "child", "id": id});
                put(&mut f, "task", c.cut(&task, TASK_CHARS));
                put(&mut f, "summary", c.cut(&summary, REPORT_CHARS));
                put(&mut f, "phase", phase);
                f
            }
            Kind::Macro { proposal, id, name } => {
                m.role = "system".into();
                m.author = "TwanAgent".into();
                m.text = format!("{}: {}", if proposal { "Proposed macro" } else { "Macro" }, c.line(&name, 120));
                macro_view(c, proposal, &id, &name, now)
            }
        };
        flag(&mut f, "untimed", item.at.is_none());
        m.feed = Some(f);
        out.push(m);
    }
    if let Some(last) = out.last_mut() {
        last.suggestions = replies;
    }
    out
}

#[cfg(test)]
#[path = "feed_tests.rs"]
mod tests;
