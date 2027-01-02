//! Keeps a captain aware of the work in progress, and honest about it.

use super::*;
use crate::captain_plan::{self as plan, Outcome, Plan, Worker};

/// What one turn remembers about progress.
#[derive(Default)]
pub(super) struct Watch {
    /// This turn is an automatic follow-up.
    followup: bool,
    /// Members given work during this turn.
    started: Vec<String>,
    /// Plans set during this turn, which may not be saved yet.
    latest: Vec<Plan>,
    /// Steps refused once. Insisting is allowed.
    refused: Vec<String>,
    /// The captain arranged to come back later.
    deferred: bool,
    nudged: bool,
}

impl Watch {
    pub(super) fn new(followup: bool) -> Mutex<Self> {
        Mutex::new(Watch { followup, ..Watch::default() })
    }
}

enum State {
    Working { status: String, minutes: i64 },
    Queued,
    Waiting,
    Ended(String),
    Lost,
}

struct Member {
    id: String,
    name: String,
    state: State,
    task: String,
    own: Option<Plan>,
    /// The status it declared, when that wasn't done.
    short: Option<declared::Declared>,
}

impl Member {
    fn live(&self) -> bool {
        matches!(self.state, State::Working { .. } | State::Queued | State::Waiting)
    }

    fn ended(&self) -> Option<Outcome> {
        match &self.state {
            State::Ended(report) => Some(plan::outcome(report)),
            _ => None,
        }
    }

    fn said(&self) -> String {
        match &self.state {
            State::Working { status, minutes } => {
                let now = if status.is_empty() { String::new() } else { format!(", now: {}", plan::lead(status, 80)) };
                format!("still working ({minutes} min{now})")
            }
            State::Queued => "queued, not started yet".into(),
            State::Waiting => "waiting for the user's approval".into(),
            State::Lost => "interrupted before finishing".into(),
            State::Ended(report) => match plan::outcome(report) {
                Outcome::Done => match self.short {
                    Some(declared::Declared::Blocked) => "ended blocked".into(),
                    Some(_) => "ended only partly done".into(),
                    None => "finished and reported".into(),
                },
                Outcome::Failed => format!("failed: {}", plan::failure(report)),
                Outcome::Stopped => "stopped before finishing".into(),
            },
        }
    }

    /// How far the member got on its own checklist.
    fn progress(&self) -> String {
        let Some(own) = &self.own else { return String::new() };
        let mut out = format!("{}/{} of its own steps done", own.done(), own.steps.len());
        if let Some(step) = own.steps.iter().find(|s| s.status == "active") {
            out.push_str(&format!(", on \"{}\"", step.text));
        }
        out
    }
}

fn is_live(parent: &str, id: &str) -> bool {
    captain::active_members(parent).iter().any(|m| m == id)
}

fn member(service: &ProjectService, parent: &str, id: &str, name: &str) -> Option<Member> {
    let child = service.get_conversation(id).ok()?;
    let dir = &service.data_dir;
    let run = captain::current_run(&child.messages);
    let state = if is_live(parent, id) {
        let row = db::members(dir, parent).into_iter().find(|m| m.id == id).unwrap_or_default();
        if captain::is_queued(parent, id) || row.status == team::QUEUED {
            State::Queued
        } else if db::approvals(dir).unwrap_or_default().iter().any(|a| a.member_id == id) {
            State::Waiting
        } else {
            let minutes = if row.started_at > 0 { (db::now_ms() - row.started_at).max(0) / 60_000 } else { 0 };
            State::Working { status: row.status, minutes }
        }
    } else {
        captain::closing(&child.messages).map_or(State::Lost, |report| State::Ended(report.into()))
    };
    // A continued member often carries on with the checklist it already had.
    let own = plan::plans(run).pop().or_else(|| plan::current(&child.messages));
    let short = declared::of(&child).filter(|d| *d != declared::Declared::Done && matches!(state, State::Ended(_)));
    Some(Member {
        short,
        id: id.into(),
        name: name.into(),
        state,
        task: run.first().map(|row| plan::lead(field(row, "content"), 200)).unwrap_or_default(),
        own,
    })
}

/// Recent members, newest first, plus any others the plan names.
fn crew(service: &ProjectService, parent: &str, open: Option<&Plan>) -> Vec<Member> {
    let all = captain::team(service, parent);
    let mut out: Vec<Member> = Vec::new();
    for (i, row) in all.iter().enumerate() {
        let named = open.is_some_and(|p| p.steps.iter().any(|s| s.open() && (s.member == row.id || plan::same(&s.member, &row.title))))
            && !out.iter().any(|m| plan::same(&m.name, &row.title));
        if i < 8 || named || is_live(parent, &row.id) {
            out.extend(member(service, parent, &row.id, &row.title));
        }
    }
    let runs = macro_crew(service, parent).into_iter().filter(|m| m.live() || open.is_some_and(|p| p.steps.iter().any(|s| s.open() && (s.member == m.id || plan::same(&s.member, &m.name)))));
    out.splice(0..0, runs.collect::<Vec<_>>());
    out
}

/// The latest run of each macro this captain ran in the last day, tracked like a member.
fn macro_crew(service: &ProjectService, parent: &str) -> Vec<Member> {
    use crate::captain_macros as engine;
    let live = engine::active_for(parent).map(|(id, _)| id).unwrap_or_default();
    let mut out: Vec<Member> = Vec::new();
    for run in db::macro_runs(&service.data_dir, "", parent, 10).unwrap_or_default() {
        if out.iter().any(|m| plan::same(&m.name, &run.name)) || (run.id != live && db::now_ms() - run.started_at > 24 * 3_600_000) {
            continue;
        }
        let at = run.next_step();
        let state = match run.status.as_str() {
            engine::WAITING if run.id == live => State::Waiting,
            engine::RUNNING if run.id == live => State::Working {
                status: format!("macro step {}/{} {}", (at + 1).min(run.steps.len()), run.steps.len(), run.steps.get(at).map_or("", |s| s.title.as_str())),
                minutes: (db::now_ms() - run.started_at).max(0) / 60_000,
            },
            engine::DONE => State::Ended("Done.".into()),
            engine::FAILED => State::Ended(format!("Failed: {}", run.error)),
            engine::STOPPED | engine::DECLINED => State::Ended("Stopped.".into()),
            _ => State::Lost,
        };
        out.push(Member { id: run.id, name: run.name, state, task: format!("macro run. {}", plan::lead(&run.goal, 160)), own: None, short: None });
    }
    out
}

fn named<'a>(crew: &'a [Member], name: &str) -> Option<&'a Member> {
    if name.is_empty() {
        return None;
    }
    crew.iter().find(|m| m.id == name).or_else(|| crew.iter().find(|m| m.live() && plan::same(&m.name, name))).or_else(|| crew.iter().find(|m| plan::same(&m.name, name)))
}

fn board(open: &Plan, crew: &[Member]) -> String {
    let mut out = open.head();
    for step in &open.steps {
        out.push('\n');
        out.push_str(&step.line());
        if !step.open() || step.member.is_empty() {
            continue;
        }
        match named(crew, &step.member) {
            Some(m) => {
                out.push_str(&format!(" -> {}", m.said()));
                let progress = m.progress();
                if !progress.is_empty() {
                    out.push_str(&format!("; {progress}"));
                }
            }
            None => out.push_str(" -> no member by that name"),
        }
    }
    out
}

/// The plan and team as they stand when a captain turn begins.
pub(super) fn brief(service: &ProjectService, id: &str, messages: &[Value], followup: bool, held: bool) -> String {
    let mut plans = plan::plans(messages);
    let open = plans.pop().filter(Plan::open);
    let crew = crew(service, id, open.as_ref());
    let mut out = String::new();
    if !crew.is_empty() {
        out.push_str("\n\nYour members, newest first:");
        for (i, m) in crew.iter().enumerate() {
            out.push_str(&format!("\n- {} ({}): {}", m.name, m.id, m.said()));
            if m.live() || (i < 4 && (m.ended() != Some(Outcome::Done) || m.short.is_some())) {
                let progress = m.progress();
                if !progress.is_empty() {
                    out.push_str(&format!("; {progress}"));
                }
                if !m.task.is_empty() {
                    out.push_str(&format!(". Task: {}", m.task));
                }
            }
        }
    }
    if let Some(open) = &open {
        out.push_str(&format!("\n\nYour open plan, which the user is watching: {}\n", board(open, &crew)));
        out.push_str(if held {
            "Mark the review step done now that its report is in. Leave the steps after it open while the user chooses which findings to fix."
        } else if followup && advanced(messages) {
            "The app already updated this plan, so don't call set_plan to repeat that. Start the next step that is ready and name it in step. Don't start a step whose earlier work is still running, and don't assign work a member is already doing."
        } else if followup {
            "Mark a step done only if its report says all of it was done; otherwise keep it open and have it finished. Start the next step that is ready and name it in step, or update the plan with set_plan under the same title. Don't start a step whose earlier work is still running, and don't assign work a member is already doing."
        } else {
            "If this message is about that work, carry on from where the plan stands and keep it current with set_plan under the same title. Don't assign work a member is already doing. If the user drops the work, mark its open steps skipped."
        });
    }
    let older: Vec<String> = plans.iter().rev().filter(|p| p.open()).take(3).map(Plan::head).collect();
    if !older.is_empty() {
        out.push_str(&format!("\n\nOlder unfinished plans, paused unless the user brings them up: {}.", older.join("; ")));
    }
    out
}

/// The plan a continued member left open.
pub(super) fn member_brief(child: &Conversation) -> String {
    plan::current(&child.messages).map_or(String::new(), |open| {
        format!("\n\nYour plan from before: {}\nIf this message continues that work, pick up there and keep the plan current.", open.render())
    })
}

/// What wakes the captain when a member ends.
pub(super) fn ended_text(service: &ProjectService, child: &str, name: &str, report: &str) -> String {
    let row = service.get_conversation(child).ok();
    let own = row.as_ref().and_then(|row| plan::plans(captain::current_run(&row.messages)).pop().or_else(|| plan::current(&row.messages)));
    let mut out = match plan::outcome(report) {
        Outcome::Done => {
            let note = row.as_ref().map(|row| bookkeeping::status_note(row, report)).filter(|n| !n.is_empty()).map_or(String::new(), |n| format!(" {n}"));
            format!("{name} has finished.{note}{}", row.as_ref().map_or("", review::uncarded))
        }
        Outcome::Failed => format!("{name} failed before finishing: {}", plan::failure(report)),
        Outcome::Stopped if report.trim().starts_with(plan::CUT_SHORT) => format!("{name} ran out of steps before finishing. Its report says what is left."),
        Outcome::Stopped => format!("{name} was stopped before finishing."),
    };
    if let Some(own) = own.filter(Plan::open) {
        out.push_str(&format!("\n{name}'s own checklist was left unfinished: {}", own.render()));
        if plan::outcome(report) == Outcome::Done {
            out.push_str("\nSee whether the report covers those steps.");
        }
    }
    if let Some(row) = &row {
        out.push_str(&cards_text(row, report));
    }
    out
}

/// The cards a member showed in the run that just ended, so its report needn't repeat them.
pub(super) fn cards_text(child: &Conversation, report: &str) -> String {
    if plan::outcome(report) != Outcome::Done && !report.trim().starts_with(plan::CUT_SHORT) {
        return String::new();
    }
    let cards = recall::cards(&child.messages);
    if cards.is_empty() { cards } else { format!("\nWhat {}'s cards show:\n{cards}", child.title) }
}

/// Closes the header note of a follow-up whose plan the app brought up to date.
pub(super) const ADVANCED: &str = "No other plan update is needed for these reports.";

fn advanced(messages: &[Value]) -> bool {
    let head = field(last_prompt(messages), "content").split("]\n\n").next().unwrap_or("");
    head.contains(ADVANCED)
}

/// Extra guidance in the header of a follow-up. Must not contain `]`.
#[cfg(test)]
pub(super) fn followup_head(service: &ProjectService, id: &str, messages: &[Value], held: bool) -> String {
    followup_after(service, id, messages, held, false)
}

/// `followup_head`, leaving the plan alone when the app already advanced it.
pub(super) fn followup_after(service: &ProjectService, id: &str, messages: &[Value], held: bool, advanced: bool) -> String {
    let live = captain::active_members(id);
    let mut out = String::new();
    if !live.is_empty() {
        let names: Vec<String> = db::members(&service.data_dir, id)
            .into_iter()
            .filter(|m| live.contains(&m.id))
            .map(|m| m.name.replace(['[', ']'], ""))
            .collect();
        out.push_str(&format!(" {} other member(s) are still working", live.len()));
        if !names.is_empty() {
            out.push_str(&format!(": {}", names.join(", ")));
        }
        out.push('.');
    }
    if let Some((_, name)) = crate::captain_macros::active_for(id) {
        out.push_str(&format!(" The macro {} is still running.", name.replace(['[', ']'], "")));
    }
    if !held && !advanced && plan::current(messages).is_some() {
        out.push_str(" Update your plan from the reports first. Don't skip steps or call unfinished work done.");
    }
    out
}

/// The open plan this chain of turns is working on.
pub(super) fn chain_plan(messages: &[Value]) -> Option<Plan> {
    let open = plan::current(messages)?;
    let from = plan::origin(messages).unwrap_or(0);
    if open.at >= from {
        return Some(open);
    }
    let team: Vec<Worker> = plan::workers(messages);
    let touched = open.steps.iter().any(|s| s.open() && plan::worker(&team, &s.member).is_some_and(|w| w.at >= from));
    touched.then_some(open)
}

impl TurnScope {
    pub(super) fn note_started(&self, child: &Conversation) {
        lock(&self.watch).started.push(child.id.clone());
    }

    pub(super) fn note_plan(&self, next: Plan) {
        let mut watch = lock(&self.watch);
        watch.latest.retain(|p| !plan::same(&p.title, &next.title));
        watch.latest.push(next);
    }

    pub(super) fn note_deferred(&self) {
        lock(&self.watch).deferred = true;
    }

    /// Reports members posted while this captain was thinking.
    pub(crate) fn late_posts(&self, messages: &[Value]) -> Vec<Value> {
        if !self.member.is_empty() {
            return Vec::new();
        }
        let Ok(disk) = self.service.get_conversation(&self.captain) else { return Vec::new() };
        let common = messages.iter().zip(&disk.messages).take_while(|(a, b)| captain::same_channel_row(a, b)).count();
        if common == 0 {
            return Vec::new();
        }
        disk.messages[common..]
            .iter()
            .filter(|row| crate::captain_context::is_report(row) && !messages[common..].iter().any(|have| captain::same_channel_row(have, row)))
            .cloned()
            .collect()
    }

    /// `set_plan` for a captain: refuses progress that plainly didn't happen.
    pub(super) fn set_plan(&self, arguments: &str, shown: String) -> String {
        if !shown.starts_with("Plan shown") {
            return shown;
        }
        let Some(next) = Plan::parse(arguments) else { return shown };
        let id = self.captain.as_str();
        let saved = self.service.get_conversation(id).map(|c| c.messages).unwrap_or_default();
        let crew = crew(&self.service, id, Some(&next));
        let mut watch = lock(&self.watch);
        let before = watch.latest.iter().rev().find(|p| plan::same(&p.title, &next.title)).cloned().or_else(|| plan::plans(&saved).into_iter().rev().find(|p| plan::same(&p.title, &next.title))).filter(Plan::open);

        let mut early = Vec::new();
        let mut notes = Vec::new();
        for step in &next.steps {
            let Some(m) = named(&crew, &step.member) else { continue };
            let was = before.as_ref().and_then(|b| b.steps.iter().find(|s| plan::same(&s.text, &step.text)));
            if step.status == "done" && was.is_none_or(plan::Step::open) {
                let moved_on = watch.started.contains(&m.id) || next.steps.iter().any(|s| s.status == "active" && plan::same(&s.member, &step.member));
                if m.live() && !moved_on {
                    let key = step.text.to_lowercase();
                    if watch.refused.contains(&key) {
                        notes.push(format!("\"{}\" is marked done although {} is {}.", step.text, m.name, m.said()));
                    } else {
                        early.push((key, format!("\"{}\" can't be done yet: {} is {}.", step.text, m.name, m.said())));
                    }
                } else if (matches!(m.ended(), Some(Outcome::Failed | Outcome::Stopped)) || m.short.is_some()) && was.is_some() {
                    notes.push(format!("You marked \"{}\" done, but {} {}. Make sure that work really got done.", step.text, m.name, m.said()));
                }
            }
        }
        if !early.is_empty() {
            let said: Vec<String> = early.iter().map(|(_, text)| text.clone()).collect();
            watch.refused.extend(early.into_iter().map(|(key, _)| key));
            return format!("Error: plan not updated. {} Keep it active until the report arrives. If the work truly is finished, send the same plan again.", said.join(" "));
        }
        if let Some(before) = &before {
            let gone: Vec<String> = before.steps.iter().filter(|s| s.open() && !next.steps.iter().any(|n| plan::same(&n.text, &s.text))).map(|s| format!("\"{}\"", s.text)).collect();
            if !gone.is_empty() {
                notes.push(format!("No longer in the plan: {}. If that work wasn't reworded or dropped on purpose, put it back.", gone.join(", ")));
            }
        }
        earn(&self.service.data_dir, id, before.as_ref(), &next);
        watch.latest.retain(|p| !plan::same(&p.title, &next.title));
        watch.latest.push(next);
        if notes.is_empty() {
            shown
        } else {
            format!("{shown}\n{}", notes.join("\n"))
        }
    }

    /// Asked once when a follow-up is about to end with the plan left hanging,
    /// or any turn is about to leave a child captain's job open.
    pub(crate) fn before_closing(&self, messages: &[Value]) -> Option<String> {
        // Stopping here is what review findings ask for.
        if (self.family.working || lock(&self.watch).followup) && self.awaits_pick() {
            return None;
        }
        let mut watch = lock(&self.watch);
        if self.family.working {
            if watch.nudged || self.closing() || !self.leaves_job_open() {
                return None;
            }
            watch.nudged = true;
            let (dir, id) = (&self.service.data_dir, self.captain.as_str());
            let advice = children::closing_advice(dir, id);
            return Some(match plan::current(messages) {
                Some(open) => {
                    let crew = crew(&self.service, id, Some(&open));
                    format!(
                        "[Automatic check, not a message from the user. Your reply above was held back because your plan still has open steps and nobody is working on them.]\n\n{}\n\nIf the next step can start, start it and update the plan. If those steps are already finished or no longer wanted, mark them done or skipped. {advice}",
                        board(&open, &crew)
                    )
                }
                None => format!("[Automatic check, not a message from the user. Your reply above was held back because you have not called finish_job and nothing is running or scheduled.]\n\n{advice}"),
            });
        }
        if !self.member.is_empty() || !self.background || !watch.followup || watch.nudged || watch.deferred || self.closing() {
            return None;
        }
        let (dir, id) = (&self.service.data_dir, self.captain.as_str());
        if !captain::active_members(id).is_empty() || macros::working(id) || db::has_followup(dir, id) || capped_out(dir, id) {
            return None;
        }
        let open = chain_plan(messages)?;
        watch.nudged = true;
        let crew = crew(&self.service, id, Some(&open));
        Some(format!(
            "[Automatic check, not a message from the user. Your reply above was held back because your plan still has open steps and nobody is working on them.]\n\n{}\n\nIf the next step can start, start it and update the plan. If those steps are already finished or no longer wanted, mark them done or skipped. Then write your reply again. If stopping here is right, for example because you need the user, answer with exactly {QUIET} and your held reply is sent as it was.",
            board(&open, &crew)
        ))
    }
}

/// Each newly finished step of work the user asked for earns one more follow-up.
pub(super) fn earn(dir: &Path, id: &str, before: Option<&Plan>, next: &Plan) {
    let finished = |p: &Plan| p.steps.iter().filter(|s| s.status == "done").count() as u32;
    let _guard = chain_lock();
    let mut chain = db::chain(dir, id);
    if automatic(&chain) {
        return;
    }
    let base = chain.marked.max(before.map_or(0, finished));
    let now = finished(next);
    if before.is_none() {
        chain.marked = now;
    } else if now > base {
        chain.credit = (chain.credit + now - base).min(db::MAX_CREDIT);
        chain.marked = now;
    } else {
        return;
    }
    let _ = db::set_chain(dir, id, &chain);
}
