//! Bookkeeping the app does so the captain saves a model round: a reply carried
//! by a tool call, and plan steps that follow the member doing them.

use super::*;
use crate::captain_context as channel;
use super::declared::{self, Declared};
use super::verdict::{declared_success, plain_success};
use crate::captain_plan::{self as plan, Plan};
use crate::model::ToolCall;

pub(super) const REPLY: &str = "reply";
pub(super) const REPLY_HELP: &str = "Optional. A short message for the user. Once this call succeeds it is sent as your reply and your turn ends. Leave out if you have more to do after seeing the result.";
pub(super) const STEP: &str = "step";
pub(super) const STEP_HELP: &str = "Optional. Exact text of the step in your plan this work covers. The app marks it active now and done when the work succeeds.";
const REPLY_CHARS: usize = 1_500;

fn args_of(arguments: &str) -> Value {
    serde_json::from_str(arguments).unwrap_or_default()
}

/// Whether a call plainly did what it was asked. Only known successes count,
/// because not every failure opens with `Error`. A tool missing here returns
/// something the captain hasn't read yet.
pub(super) fn went_well(name: &str, result: &str) -> bool {
    let result = result.trim();
    let opens = |head: &str| result.starts_with(head);
    match name {
        "assign" | "message_member" => {
            let lines: Vec<&str> = result.lines().collect();
            matches!(lines.as_slice(), [head, id] if id.starts_with("Member id:") && !plan::started_id(id).is_empty()
                && !head.starts_with("Error")
                && [" started. ", " is queued and starts when a slot frees up.", flow::QUEUED, " will read this before their next step."].iter().any(|said| head.contains(said)))
        }
        macros::RUN => opens(macros::STARTED),
        // A warning under the plan deserves a look.
        "set_plan" => opens("Plan shown") && !result.contains('\n'),
        "show_card" => opens("Card shown"),
        "suggest_replies" => opens("They will appear under your reply."),
        "remember" => opens("Saved memory "),
        "forget" => result == "Forgotten.",
        "follow_up" => opens("Follow-up ") && result.contains(" is set: "),
        "stop_member" => opens("Stopping "),
        "handoff" => opens("Handed to "),
        children::TOOL => opens("Started child captain "),
        children::FINISH => opens("Job marked finished."),
        _ => false,
    }
}

/// A call the app makes on the captain's behalf. The chat reads it like any
/// other; the model reads `note` instead.
pub(super) fn app_call(name: &str, arguments: &str, result: &str, note: &str) -> Vec<Value> {
    let id = format!("{}{}", channel::APP_CALL, uuid::Uuid::new_v4().simple());
    vec![
        json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": id, "name": name, "arguments": arguments }] }),
        json!({ "role": "tool", "tool_call_id": id, "content": if note.is_empty() { result.to_string() } else { format!("{result}\n{note}") } }),
    ]
}

/// Rows that record `next` as an update the app made.
pub(super) fn plan_rows(next: &Plan, why: &str) -> Vec<Value> {
    let steps: Vec<Value> = next.steps.iter().map(|s| {
        let mut row = json!({ "text": s.text, "status": s.status });
        if !s.member.is_empty() {
            row["member"] = json!(s.member);
        }
        row
    }).collect();
    let args = json!({ "title": next.title, "steps": steps }).to_string();
    let shown = cards::check("set_plan", &args).unwrap_or_default();
    if !shown.starts_with("Plan shown") {
        return Vec::new();
    }
    app_call("set_plan", &args, &shown, why)
}

pub(super) fn tied(step: &plan::Step, id: &str, name: &str) -> bool {
    !step.member.is_empty() && (step.member == id || plan::same(&step.member, name))
}

/// The one open step this member's run covers. None when that is unclear.
fn covered(open: &Plan, id: &str, name: &str) -> Option<usize> {
    let mine: Vec<usize> = (0..open.steps.len()).filter(|&i| open.steps[i].open() && tied(&open.steps[i], id, name)).collect();
    let active: Vec<usize> = mine.iter().copied().filter(|&i| open.steps[i].status == "active").collect();
    match (mine.as_slice(), active.as_slice()) {
        ([only], _) | (_, [only]) => Some(*only),
        _ => None,
    }
}

/// The plan with this member's step done, and what changed.
pub(super) fn finished_step(rows: &[Value], id: &str, name: &str) -> Option<(Plan, Plan, String)> {
    let before = progress::chain_plan(rows)?;
    let at = covered(&before, id, name)?;
    let mut next = before.clone();
    next.steps[at].status = "done".into();
    let why = format!("Marked \"{}\" done because {name} finished.", next.steps[at].text);
    Some((before, next, why))
}

/// The plan with the step of work that waited for other work now active.
pub(super) fn started_step(rows: &[Value], id: &str, name: &str) -> Option<(Plan, Plan, String)> {
    let before = progress::chain_plan(rows)?;
    let at = covered(&before, id, name).filter(|&i| before.steps[i].status == "todo")?;
    let mut next = before.clone();
    next.steps[at].status = "active".into();
    let why = format!("Marked \"{}\" active because {name} started.", next.steps[at].text);
    Some((before, next, why))
}

/// Whether the run a member just ended needs nothing from the captain.
pub(super) fn clean(child: &Conversation, report: &str) -> bool {
    against(child, report, false).is_none()
}

/// What speaks against the run a member just ended. None when it succeeded.
/// `chained` judges work another member waits for: a scout's findings are then
/// what that member was queued to act on.
pub(super) fn against(child: &Conversation, report: &str, chained: bool) -> Option<String> {
    let role = captain::teammate_role(child);
    let run = review::last_stretch(&child.messages);
    let errored = run.iter().rev().find(|r| field(r, "role") == "assistant").is_some_and(|r| r["error"].as_bool() == Some(true));
    if captain::closing(&child.messages).is_none() || errored || plan::outcome(report) != plan::Outcome::Done {
        return Some("it did not finish".into());
    }
    let declared = declared::of(child);
    match declared {
        Some(Declared::Partial) => return Some("it reported the work as only partly done".into()),
        Some(Declared::Blocked) => return Some("it reported being blocked".into()),
        _ => {}
    }
    let failed = crate::captain_summary::failed_checks(run);
    if !failed.is_empty() {
        return Some(format!("its checks failed ({})", failed.join(", ")));
    }
    let sound = if declared.is_some() { declared_success(&role, report) } else { plain_success(&role, report) };
    if !sound {
        return Some(if declared.is_some() { "its report contradicts the done status" } else { "its report doesn't clearly say it succeeded" }.into());
    }
    if plan::plans(run).pop().or_else(|| plan::current(&child.messages)).is_some_and(|p| p.open()) {
        return Some("its own checklist is unfinished".into());
    }
    for (_, name, arguments, result) in plan::answered(run) {
        if result.starts_with("User skipped") || result.starts_with("The user declined:") || result.starts_with("Error: the user blocked") {
            return Some("the user declined part of it".into());
        }
        if name != "show_card" || !result.starts_with("Card shown") {
            continue;
        }
        let card = args_of(arguments);
        let rows = |key: &str| card[key].as_array().cloned().unwrap_or_default();
        let scouted = chained && role == "scout" && declared.is_some();
        match field(&card, "kind") {
            // Findings ask the user to choose, which the captain should know about.
            "findings" if !scouted && (role == "reviewer" || rows("findings").iter().any(|f| field(f, "severity") != "info")) => {
                return Some("it reported findings".into());
            }
            "stats" if !scouted && rows("stats").iter().any(|s| field(s, "tone") == "bad") => return Some("it reported a bad measurement".into()),
            _ => {}
        }
    }
    None
}

/// A line for the captain about a declared status that needs attention.
pub(super) fn status_note(child: &Conversation, report: &str) -> String {
    if plan::outcome(report) != plan::Outcome::Done {
        return String::new();
    }
    match declared::of(child) {
        Some(Declared::Partial) => "It marked this work as only partly done.".into(),
        Some(Declared::Blocked) => "It marked this work as blocked.".into(),
        Some(Declared::Done) => {
            let failed = crate::captain_summary::failed_checks(review::last_stretch(&child.messages));
            if !failed.is_empty() {
                format!("It marked this work done, but its checks failed ({}).", failed.join(", "))
            } else if !declared_success(&captain::teammate_role(child), report) {
                "It marked this work done, but its report doesn't back that up.".into()
            } else {
                String::new()
            }
        }
        None => String::new(),
    }
}

/// What follows a round of tool calls.
#[derive(Default)]
pub(crate) struct After {
    /// Rows the app adds behind the results.
    pub rows: Vec<Value>,
    /// The reply that ends the turn.
    pub reply: Option<String>,
}

impl TurnScope {
    /// After a captain's tool round. `messages` holds the results.
    pub(crate) fn after_round(&self, calls: &[ToolCall], results: &mut [String], messages: &[Value]) -> After {
        let mut after = After::default();
        if !self.member.is_empty() {
            return after;
        }
        let mut carrier = None;
        let mut reply: Option<String> = None;
        let mut sound = true;
        let mut open = progress::chain_plan(messages);
        let mut moved: Vec<String> = Vec::new();
        for (i, (call, result)) in calls.iter().zip(results.iter()).enumerate() {
            let result = result.trim();
            if !went_well(&call.name, result) {
                sound = false;
                continue;
            }
            let args = args_of(&call.arguments);
            let (id, name) = match call.name.as_str() {
                "suggest_replies" => {
                    let said = field(&args, REPLY);
                    if !said.is_empty() {
                        reply = Some(said.into());
                        carrier = Some(i);
                    }
                    continue;
                }
                children::FINISH => (String::new(), String::new()),
                "assign" | "message_member" => {
                    let id = plan::started_id(result);
                    let name = self.service.get_conversation(id).map(|c| c.title).unwrap_or_default();
                    (id.to_string(), name)
                }
                macros::RUN => {
                    let id = result.rsplit_once("Macro run id: ").map_or("", |(_, id)| id.trim());
                    let name = db::macro_run(&self.service.data_dir, id).ok().flatten().map(|r| r.name).unwrap_or_default();
                    (id.to_string(), name)
                }
                _ => continue,
            };
            let said = field(&args, REPLY);
            if !said.is_empty() {
                carrier = Some(i);
                if said.chars().count() > REPLY_CHARS {
                    sound = false;
                } else {
                    reply = Some(said.into());
                }
            }
            let wanted = field(&args, STEP);
            let Some(open) = open.as_mut().filter(|_| !name.is_empty()) else {
                sound &= wanted.is_empty();
                continue;
            };
            let at = if wanted.is_empty() {
                // Only a step already tied to this member, and only the first.
                open.steps.iter().position(|s| s.open() && tied(s, &id, &name)).filter(|&i| open.steps[i].status == "todo")
            } else {
                let found = open.steps.iter().position(|s| s.open() && plan::same(&s.text, wanted));
                sound &= found.is_some();
                found
            };
            let Some(at) = at else { continue };
            let step = &mut open.steps[at];
            let waits = captain::parked(&self.captain, &id).is_some();
            if (step.status == "active" || waits) && tied(step, &id, &name) {
                continue;
            }
            if !tied(step, &id, &name) {
                step.member = name.clone();
            }
            if waits {
                moved.push(format!("Tied \"{}\" to {name}, who starts later.", step.text));
                continue;
            }
            step.status = "active".into();
            moved.push(format!("Marked \"{}\" active for {name}.", step.text));
        }
        if let Some(open) = open.filter(|_| !moved.is_empty()) {
            after.rows = plan_rows(&open, &moved.join(" "));
            self.note_plan(open);
        }
        if sound && !self.closing() {
            after.reply = reply;
        } else if let Some(i) = carrier {
            // In front of the id line, which stays last.
            let note = "Your reply was not sent: read these results, then reply yourself.";
            results[i] = match results[i].split_once('\n') {
                Some((head, rest)) => format!("{head} {note}\n{rest}"),
                None => format!("{} {note}", results[i]),
            };
        }
        after
    }
}
