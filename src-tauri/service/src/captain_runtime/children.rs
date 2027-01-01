//! Child captains: a captain another captain started for one job, in its own chat.
//!
//! A child is an ordinary captain conversation. Only `captain_children` links it
//! to its parent, so nothing mistakes it for a team member. The phase of its job
//! lives there too, because every message from the user starts a new chain.

use super::*;
use crate::captain_plan as plan;
use db::{Child, CHILD_ACTIVE as ACTIVE, CHILD_CLOSED as CLOSED, CHILD_DONE as DONE, CHILD_PAUSED as PAUSED};

#[cfg(test)]
mod tests;

pub(super) const TOOL: &str = "create_child_captain";
pub(super) const FINISH: &str = "finish_job";
/// Wake kind and author kind of a child's first turn.
pub(super) const START: &str = "child_start";
/// Children of one parent that are not closed.
const MAX_OPEN: usize = 8;
const TASK_CHARS: usize = 20_000;
const JOB_CHARS: usize = 2000;
const SUMMARY_CHARS: usize = 1500;

pub(super) fn tool_def() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    tool(TOOL, "Start a child captain: a separate captain in its own chat, with its own team, for one job. Only when the user asks for a child captain or a separate chat for some work. It sends you one short summary when the job is done.",
        json!({ "name": s("Short readable name for this child captain."), "task": s("The job, opening with its purpose, followed by all the context needed. The child can't see this chat."), "goal": s(crate::captain_summary::GOAL_HELP) }), &["name", "task"])
}

pub(super) fn finish_def() -> Value {
    tool(FINISH, "Declare your job as a child captain finished. Call it once the work is done and no member is working, just before your final reply. Your parent captain gets this summary once, when this turn ends. Without it the job is only paused.",
        json!({ "summary": { "type": "string", "description": "A few plain sentences on the outcome and anything left. The parent can't see this chat." } }), &["summary"])
}

fn phase(owner: &Captain) -> &str {
    owner.child.as_ref().map_or("", |child| child.phase.as_str())
}

fn is_active(dir: &Path, id: &str) -> bool {
    db::get(dir, id).ok().flatten().is_some_and(|owner| phase(&owner) == ACTIVE)
}

/// Why this turn may not start a child.
fn refusal(owner: &Captain, chain: &Chain, permission: &str, asked: bool) -> Option<&'static str> {
    if owner.child.is_some() {
        Some("a child captain can't start child captains of its own")
    } else if !asked || chain.origin != "user" {
        Some("a child captain can only be started in a turn the user started")
    } else if permission == "read-only" {
        Some("child captains can't be started in read-only mode")
    } else {
        None
    }
}

/// Tools this captain leaves out. The list must not depend on who started the
/// turn, or every follow-up would miss the prompt cache. `create` and
/// `finish_job` refuse a call that comes at the wrong time.
pub(super) fn hidden(owner: &Captain) -> Vec<&'static str> {
    match &owner.child {
        None => vec![FINISH],
        Some(child) if over(child) => vec![TOOL, FINISH, "handoff"],
        Some(_) => vec![TOOL, "handoff"],
    }
}

fn over(child: &Child) -> bool {
    child.phase == DONE || !child.summary.is_empty()
}

impl TurnScope {

    pub(super) fn create_child(&self, arguments: &str) -> String {
        let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
        create(&self.service, &self.captain, &self.permission, self.family.asked, self.family.window, &args)
            .unwrap_or_else(|error| format!("Error: {error}"))
    }

    pub(super) fn finish_job(&self, arguments: &str) -> String {
        let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
        let (dir, id) = (&self.service.data_dir, self.captain.as_str());
        let result = (|| -> Result<String> {
            let owner = self.owner().ok_or_else(|| err("this captain was removed"))?;
            if !self.family.working || phase(&owner) != ACTIVE {
                return Err(err("there is no active child captain job to finish"));
            }
            let summary = plan::cut(field(&args, "summary"), SUMMARY_CHARS);
            if summary.is_empty() || is_quiet(&summary) {
                return Err(err("summary is required"));
            }
            if !captain::active_members(id).is_empty() {
                return Err(err("members are still working. Wait for their reports, or stop them, before finishing the job."));
            }
            if macros::working(id) {
                return Err(err("a macro is still running. Wait for its outcome before finishing the job."));
            }
            if let Some(row) = scheduled(dir, id).first() {
                return Err(err(format!("follow-up {} \"{}\" is still scheduled. Finish the job when it runs, or remove it with remove_routine first.", row.id, row.title)));
            }
            if waiting(dir, id) {
                return Err(err("a new report is waiting for you. End this turn to read it, then finish the job."));
            }
            *lock(&self.family.finished) = Some(summary);
            Ok("Job marked finished. Your parent captain gets this summary when this turn ends. Now write your final reply.".into())
        })();
        result.unwrap_or_else(|error| format!("Error: {error}"))
    }

    /// The summary this turn recorded with `finish_job`.
    pub(super) fn finished(&self) -> Option<String> {
        lock(&self.family.finished).clone()
    }

    /// This turn would leave an active job hanging.
    pub(super) fn leaves_job_open(&self) -> bool {
        let (dir, id) = (&self.service.data_dir, self.captain.as_str());
        self.family.working && self.finished().is_none() && captain::active_members(id).is_empty() && !macros::working(id) && is_active(dir, id) && !waiting(dir, id)
    }
}

/// What to do about an active job before ending a turn.
pub(super) fn closing_advice(dir: &Path, id: &str) -> String {
    let go_on = if capped_out(dir, id) {
        "This chain of automatic steps is at its limit, so you can't start more now."
    } else {
        "If work remains and can go on, continue it now."
    };
    format!("If your job is finished, call finish_job with a short summary for your parent captain, then write your reply again. {go_on} If stopping here is right, for example because you need the user, answer with exactly {QUIET}: your held reply is sent as it was and the job is paused until the user writes to you.")
}

/// What one turn knows about child captains.
#[derive(Default)]
pub(super) struct Family {
    /// The user typed this turn's prompt.
    pub asked: bool,
    /// This turn works on the child's active job.
    pub working: bool,
    pub finished: Mutex<Option<String>>,
    /// Context window of this turn, which may not be saved yet.
    pub window: Option<u64>,
}

fn create(service: &ProjectService, parent: &str, permission: &str, asked: bool, window: Option<u64>, args: &Value) -> Result<String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let dir = &service.data_dir;
    let owner = db::get(dir, parent)?.ok_or_else(|| err("this captain was removed"))?;
    if let Some(why) = refusal(&owner, &db::chain(dir, parent), permission, asked) {
        return Err(err(why));
    }
    if owner.home.is_empty() || owner.home.starts_with("twanagent://") {
        return Err(err("a child captain needs a project"));
    }
    let name = clip(&field(args, "name").split_whitespace().collect::<Vec<_>>().join(" "), 80).trim().to_string();
    let task = clip(field(args, "task"), TASK_CHARS);
    if name.is_empty() || task.is_empty() {
        return Err(err("name and task are required"));
    }
    let _guard = lock(&LOCK);
    let open: Vec<Captain> = db::children(dir, parent)?.into_iter().filter(|c| phase(c) != CLOSED).collect();
    if open.iter().any(|c| plan::same(&c.name, &name)) {
        return Err(err(format!("you already have an open child captain named {name}")));
    }
    if open.len() >= MAX_OPEN {
        return Err(err(format!("you already have {MAX_OPEN} open child captains. The user has to close one first.")));
    }

    let from = service.get_conversation(parent)?;
    let model = model_for(&owner, from.model.as_deref().unwrap_or(""));
    let effort = effort_for(&owner, &from);
    let id = uuid::Uuid::new_v4().to_string();
    let now = stamp();
    let some = |value: &str| Some(value.to_string()).filter(|v| !v.is_empty());
    let row = Conversation {
        id: id.clone(),
        title: name.clone(),
        created_at: now.clone(),
        updated_at: now,
        kind: "captain".into(),
        messages: Vec::new(),
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: some(&effort),
        model: some(&model),
        models_used: Vec::new(),
        context_window: window.filter(|v| *v > 0).or(from.context_window),
        permission: Some(permission.into()),
        archived: false,
        instructions: String::new(),
        // A parent id would make this a team member.
        parent_id: None,
        provider_account: from.provider_account.clone(),
    };
    let mut settings = owner.settings.clone();
    settings.job = plan::cut(&task, JOB_CHARS);
    settings.last_model = model;
    settings.last_effort = effort;
    settings.last_permission = permission.into();
    let child = Captain {
        id: id.clone(),
        name: name.clone(),
        home: owner.home.clone(),
        avatar: owner.avatar.clone(),
        color: owner.color.clone(),
        seed: 1 + (uuid::Uuid::new_v4().as_u128() % 1_000_000) as i64,
        settings,
        ..Captain::default()
    };
    let saved = (|| -> Result<()> {
        service.save_conversation(&row)?;
        db::save(dir, &child)?;
        db::put_child(dir, &id, &Child { parent_captain_id: parent.into(), phase: ACTIVE.into(), summary: String::new() })?;
        // The wake goes last, so nothing starts before the rest is stored.
        db::enqueue(dir, &Wake {
            captain_id: id.clone(),
            kind: START.into(),
            label: owner.name.clone(),
            source: parent.into(),
            prompt: task.clone(),
            cap: permission.into(),
            ..Wake::default()
        })?;
        Ok(())
    })();
    if let Err(error) = saved {
        let _ = db::remove(dir, &id);
        let _ = service.delete_conversation(&id);
        return Err(error);
    }
    if let Some(host) = HOST.get().filter(|host| host.data_dir() == *dir) {
        host.created(&child);
    }
    changed(&id);
    changed(parent);
    nudge();
    Ok(format!("Started child captain {name}.\nChild id: {id}"))
}

// ---------- First turn ----------

fn plain(name: &str) -> String {
    name.replace(['[', ']'], "")
}

pub(super) fn head(parent: &str) -> String {
    let parent = plain(parent);
    format!("[Child captain started by {parent}, not a new message from the user. The user asked {parent} to give you this job in your own chat. Work on it now. When the job is finished, call finish_job with a short summary for {parent}.]")
}

pub(super) fn retry_head(parent: &str) -> String {
    let parent = plain(parent);
    format!("This reruns the job {parent} started you with as its child captain. When the job is finished, call finish_job with a short summary for {parent}.")
}

/// The chain of a child's job. It has the reach of work the user asked for,
/// held to the permission the parent had.
pub(super) fn chain(parent: &str, cap: &str) -> Chain {
    Chain { origin: "user".into(), source: parent.into(), cap: cap.into(), ..Chain::default() }
}

/// The chain a retried first turn runs in.
pub(super) fn again(dir: &Path, id: &str, parent: &str, kept: Chain) -> Chain {
    if kept.origin == "user" && kept.source == parent && !kept.cap.is_empty() {
        return kept;
    }
    let cap = db::get(dir, id).ok().flatten().map(|owner| owner.settings.last_permission).unwrap_or_default();
    chain(parent, if cap.is_empty() { "ask" } else { &cap })
}

/// This chain is the one the parent started, before the user wrote to the child.
pub(super) fn started(owner: &Captain, chain: &Chain) -> bool {
    owner.child.as_ref().is_some_and(|child| chain.origin == "user" && chain.source == child.parent_captain_id)
}

/// Whether needs and errors of this turn should reach a user who is likely elsewhere.
pub(super) fn unwatched(owner: &Captain, chain: &Chain) -> bool {
    // A one-time follow-up carries the cap of the work that scheduled it.
    phase(owner) == ACTIVE && (started(owner, chain) || (chain.origin == "routine" && !chain.cap.is_empty()))
}

/// The cap a routine's chain starts with.
pub(super) fn carried_cap(dir: &Path, owner: &Captain, old: &Chain, wake: &Wake) -> String {
    if wake.kind == "routine" && unwatched(owner, old) && once(dir, &wake.source) {
        old.cap.clone()
    } else {
        wake.cap.clone()
    }
}

/// The chain to keep while a job the parent started waits for a scheduled follow-up.
pub(super) fn kept(dir: &Path, owner: &Captain, chain: &Chain) -> Option<Chain> {
    (unwatched(owner, chain) && is_active(dir, &owner.id) && waiting(dir, &owner.id))
        .then(|| Chain { wakeups: 0, ..chain.clone() })
}

/// Whether a turn in this chain works on the child's job. A recurring routine does not.
pub(super) fn working(dir: &Path, owner: &Captain, chain: &Chain) -> bool {
    phase(owner) == ACTIVE && !(chain.origin == "routine" && !once(dir, &chain.source))
}

/// Bring a child's job in line with a turn that begins. The caller holds the chain lock.
pub(super) fn begin(dir: &Path, owner: &mut Captain, chain: &mut Chain, conversation: &Conversation, auto: bool) -> Result<()> {
    if owner.child.is_none() {
        return Ok(());
    }
    if !auto {
        resume(dir, &owner.id)?;
        if let Some(now) = db::get(dir, &owner.id)? {
            owner.child = now.child;
        }
        return Ok(());
    }
    let row = last_prompt(&conversation.messages);
    if field(row, "author_kind") == START {
        let next = again(dir, &owner.id, field(row, "author_id"), chain.clone());
        if next != *chain {
            *chain = next;
            db::set_chain(dir, &owner.id, chain)?;
        }
    }
    Ok(())
}

// ---------- Lifecycle ----------

pub(super) fn pause(dir: &Path, id: &str) {
    let _ = db::move_child(dir, id, ACTIVE, PAUSED);
}

/// The job stalled on its own. True when this told the user.
pub(super) fn stall(dir: &Path, owner: &Captain, chain: &Chain, why: &str, said: &str) -> bool {
    if !db::move_child(dir, &owner.id, ACTIVE, PAUSED).unwrap_or(false) || !unwatched(owner, chain) {
        return false;
    }
    // The follow-up limit is recorded where it is hit.
    if why != plan::LIMIT_NOTE {
        events::needed(dir, &owner.id, "stalled");
    }
    let said = if is_quiet(said) { "" } else { said.trim() };
    let text = format!("Paused: {why} Message me to continue.\n\n{said}");
    db::log(dir, &owner.id, "update", text.trim(), true).is_ok()
}

/// A member ended and the captain can't be woken for it.
pub(super) fn out_of_followups(dir: &Path, owner: &Captain, chain: &Chain, said: &str) -> bool {
    working(dir, owner, chain) && stall(dir, owner, chain, plan::LIMIT_NOTE, said)
}

fn reopened(child: &Child) -> &'static str {
    if child.summary.is_empty() { PAUSED } else { DONE }
}

/// The user carries on with this child. A closed one is reopened first.
/// The caller holds the chain lock.
pub(super) fn resume(dir: &Path, id: &str) -> Result<()> {
    let Some(child) = db::get(dir, id)?.and_then(|owner| owner.child) else {
        return Ok(());
    };
    if child.phase == CLOSED {
        db::move_child(dir, id, CLOSED, reopened(&child))?;
    }
    db::move_child(dir, id, PAUSED, ACTIVE)?;
    Ok(())
}

fn drop_wakes(dir: &Path, id: &str, which: impl Fn(&Wake) -> bool) {
    for wake in db::wakes(dir).unwrap_or_default() {
        if wake.captain_id == id && which(&wake) {
            let _ = db::take_wake(dir, wake.id);
        }
    }
}

fn once(dir: &Path, routine: &str) -> bool {
    db::routine(dir, routine).ok().flatten().is_some_and(|row| routines::is_once(&row.trigger))
}

fn scheduled(dir: &Path, id: &str) -> Vec<Routine> {
    db::routines(dir, id).unwrap_or_default().into_iter().filter(|row| row.enabled && routines::is_once(&row.trigger)).collect()
}

/// Something queued or scheduled will carry this job on.
fn waiting(dir: &Path, id: &str) -> bool {
    db::wakes(dir).unwrap_or_default().iter().any(|wake| wake.captain_id == id && (wake.kind != "routine" || once(dir, &wake.source)))
        || !scheduled(dir, id).is_empty()
}

/// The user stopped this child.
pub(super) fn stopped(dir: &Path, id: &str) {
    drop_wakes(dir, id, |wake| wake.kind == START || (wake.kind == retry::RETRY && is_active(dir, id)));
    pause(dir, id);
}

/// A turn for this child could not start.
pub(super) fn failed_start(dir: &Path, owner: &Captain, item: &Wake, why: &str) {
    if phase(owner) != ACTIVE || (item.kind == "routine" && !once(dir, &item.source)) {
        return;
    }
    let _guard = chain_lock();
    if db::move_child(dir, &owner.id, ACTIVE, PAUSED).unwrap_or(false) {
        let _ = db::log(dir, &owner.id, "error", &format!("Could not start: {why}"), true);
    }
}

/// A background turn ended without reaching its own end. Pauses a child's job.
pub fn lost_turn(dir: &Path, id: &str) {
    {
        let _guard = chain_lock();
        let Ok(Some(owner)) = db::get(dir, id) else {
            return;
        };
        if !owner.busy || phase(&owner) != ACTIVE {
            return;
        }
        pause(dir, id);
        let _ = db::log(dir, id, "error", "This child captain's turn ended unexpectedly.", true);
    }
    changed(id);
}

/// Pause an active job that nothing will carry on.
pub(super) fn strand(dir: &Path, id: &str) {
    let _guard = chain_lock();
    let Ok(Some(owner)) = db::get(dir, id) else {
        return;
    };
    // Members another process runs are only in the database.
    if phase(&owner) == ACTIVE && !owner.busy && !owner.needs_you && captain::active_members(id).is_empty() && !macros::working(id) && db::members(dir, id).is_empty() && !waiting(dir, id) {
        pause(dir, id);
    }
}

/// After a restart, turns and members are gone. Queued work and open questions survive.
pub(super) fn recover(dir: &Path) {
    for owner in db::list(dir).unwrap_or_default() {
        if !owner.remote && phase(&owner) == ACTIVE {
            strand(dir, &owner.id);
        }
    }
}

/// The question a turn stopped on, for an alert.
pub(super) fn question(messages: &[Value]) -> String {
    let open = captain::pending_ask_id(messages).unwrap_or_default();
    messages
        .iter()
        .rev()
        .flat_map(|row| row["tool_calls"].as_array().into_iter().flatten())
        .find(|call| field(call, "id") == open)
        .and_then(|call| captain::parse_ask_user(field(call, "arguments")).ok())
        .map_or_else(|| "Has a question for you.".into(), |ask| ask.question)
}

/// A child's turn ended with nobody working and no follow-up queued. Only a
/// `finished` summary completes the job. True when this told the user it stalled.
/// The caller holds the chain lock.
pub(super) fn settle(dir: &Path, owner: &Captain, chain: &Chain, messages: &[Value], reply: &str, failed: bool, finished: Option<&str>, picking: bool) -> bool {
    let id = owner.id.as_str();
    let Some(child) = owner.child.as_ref().filter(|_| working(dir, owner, chain)) else {
        return false;
    };
    if failed {
        pause(dir, id);
        return false;
    }
    if waiting(dir, id) {
        return false;
    }
    let Some(summary) = finished else {
        let why = if picking {
            "review findings are waiting for you to pick which ones to fix.".to_string()
        } else if capped_out(dir, id) {
            plan::LIMIT_NOTE.to_string()
        } else if let Some(open) = plan::current(messages) {
            format!("the plan {} is unfinished.", open.head())
        } else {
            "I stopped before finishing the job.".to_string()
        };
        return stall(dir, owner, chain, &why, reply);
    };
    let to = child.parent_captain_id.as_str();
    let report = db::get(dir, to).ok().flatten().filter(|parent| !parent.remote).map(|_| {
        let mut next = db::chain(dir, to);
        next.failed = None;
        if !db::has_followup(dir, to) {
            next.wakeups += 1;
        }
        let wake = Wake {
            captain_id: to.into(),
            kind: "wake".into(),
            label: owner.name.clone(),
            prompt: format!("{} finished as your child captain ({id}): {summary}", owner.name),
            // Kept, like a handoff report: this row is its only copy.
            hops: 1,
            ..Wake::default()
        };
        (wake, next)
    });
    match db::finish_child(dir, id, summary, report.as_ref().map(|(wake, next)| (wake, next))) {
        Ok(true) => {
            changed(to);
            nudge();
        }
        Ok(false) => {}
        Err(error) => {
            eprintln!("captain {id}: {error}");
            return stall(dir, owner, chain, "the result could not be saved.", reply);
        }
    }
    false
}

/// Guidance for the header of a follow-up. Must not contain `]`.
pub(super) fn followup_head(dir: &Path, owner: &Captain) -> &'static str {
    if working(dir, owner, &db::chain(dir, &owner.id)) {
        " When your job is finished, call finish_job with a short summary for your parent captain before you reply."
    } else {
        ""
    }
}

// ---------- Brief ----------

/// The standing part, for the system prompt.
pub(super) fn brief(dir: &Path, owner: &Captain) -> String {
    let mut out = String::new();
    if let Some(child) = &owner.child {
        let parent = db::get(dir, &child.parent_captain_id).ok().flatten().map_or_else(|| "another captain".to_string(), |p| p.name);
        out.push_str(&format!("\n\nYou are a child captain of {parent}, started to work on this job."));
        if !over(child) {
            out.push_str(&format!(" When the job is finished and no member is working, call finish_job with a short summary: a few plain sentences on the outcome and anything left. It is sent once to {parent}, which can't see this chat. If you use a plan, close its steps first. Ending a turn without finish_job and with nothing running or scheduled pauses the job. Messages from the user here continue the same job; answering a side question does not finish it."));
        } else {
            out.push_str(&format!(" That job is finished and was reported to {parent}. This is now an ordinary chat with the user."));
        }
        return out;
    }
    out.push_str("\n\nUse create_child_captain only when the user asks for a child captain or a separate chat for some work, and only in the turn they asked. Otherwise use assign. Give the child complete context, since it can't see this chat. Then briefly tell the user and leave that work to the child.");
    out
}

/// What changes between turns.
pub(super) fn status(dir: &Path, owner: &Captain, working: bool) -> String {
    let mut out = String::new();
    if let Some(child) = &owner.child {
        if !working && !over(child) {
            out.push_str("This turn is not part of your job as a child captain: don't call finish_job.");
        }
        return out;
    }
    let kids = db::children(dir, &owner.id).unwrap_or_default();
    if !kids.is_empty() {
        out.push_str("\n\nYour child captains, each in its own chat. Their work is theirs; don't redo it:");
        for kid in kids.iter().rev().take(20).rev() {
            let Some(child) = &kid.child else { continue };
            out.push_str(&format!("\n- {} ({}): {}", kid.name, kid.id, child.phase));
            if !child.summary.is_empty() {
                out.push_str(&format!(". {}", plan::lead(&child.summary, 200)));
            }
        }
    }
    out
}

// ---------- Control ----------

fn linked(owner: &Captain) -> Result<&Child> {
    owner.child.as_ref().ok_or_else(|| err("this is not a child captain"))
}

pub(super) fn close(dir: &Path, owner: &Captain) -> Result<Value> {
    linked(owner)?;
    let id = owner.id.as_str();
    {
        let _guard = chain_lock();
        // Read again under the lock, so a summary stored meanwhile stays.
        let now = db::get(dir, id)?.ok_or_else(|| Error::NotFound("captain not found".into()))?;
        db::put_child(dir, id, &Child { phase: CLOSED.into(), ..linked(&now)?.clone() })?;
        drop_wakes(dir, id, |_| true);
        for row in scheduled(dir, id) {
            db::retire_routine(dir, &row.id)?;
            db::routine_status(dir, &row.id, "Closed", None)?;
        }
    }
    request_stop(dir, id, "");
    Ok(json!({ "ok": true }))
}

pub(super) fn reopen(dir: &Path, owner: &Captain) -> Result<Value> {
    let child = linked(owner)?;
    let _guard = chain_lock();
    db::move_child(dir, &owner.id, CLOSED, reopened(child))?;
    Ok(json!({ "ok": true }))
}

/// Keep the link of a child that moved here. Nothing it was running came along.
pub(super) fn adopt(dir: &Path, id: &str, child: Option<Child>) -> Result<()> {
    let Some(mut child) = child else {
        return Ok(());
    };
    if child.phase == ACTIVE {
        child.phase = PAUSED.into();
    }
    db::put_child(dir, id, &child)
}
