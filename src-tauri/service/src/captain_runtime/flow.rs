//! Work that runs on without the captain: `wait_all` wakes it once for a whole
//! batch, and `after` starts a member by itself once the work before it succeeded.
//!
//! A waiting member is parked among the live ones, so stopping and the checks
//! for running work see it, and stored in `captain_waiting` to outlive a restart.

use super::*;
use crate::captain_plan as plan;
use serde::{Deserialize, Serialize};

pub(super) const WAIT: &str = "wait_all";
pub(super) const WAIT_HELP: &str = "Optional. True on each member of a parallel batch: you are woken once when all of them finish. A failure or unclear result wakes you at once.";
pub(super) const AFTER: &str = "after";
pub(super) const AFTER_HELP: &str = "Optional. Name or id of a member (or several, comma-separated) that must succeed first. The app then starts this one with their results, without waking you. If they don't succeed, this one is dropped and you are woken.";
pub(super) const RULE: &str = "Save wake-ups: set wait_all on each member of a parallel batch, and use after to queue work that plainly follows another member's success.";
/// In the result of an `assign` that queued dependent work.
pub(super) const QUEUED: &str = " is queued and starts when ";

const BATCH: &str = "batch:";
const LED: &str = "led:";
/// Longest a batch or a dependent member waits.
const PATIENCE_MS: i64 = 3 * 60 * 60 * 1000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Dep {
    id: String,
    name: String,
    done: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Waiting {
    id: String,
    name: String,
    deps: Vec<Dep>,
    since: i64,
    /// Members whose clean end was not told to the captain yet.
    led: Vec<String>,
    /// The user stopped everything, so nobody is woken.
    hushed: bool,
}

// ---------- Marks ----------

fn values(child: &Conversation, mark: &str) -> Vec<String> {
    child.instructions.lines().skip(1).filter_map(|l| l.strip_prefix(mark)).map(|l| l.trim().to_string()).collect()
}

fn replace(child: &mut Conversation, mark: &str, next: &[String]) -> bool {
    let old = values(child, mark);
    if old == next {
        return false;
    }
    for v in old {
        captain::mark(child, &format!("{mark}{v}"), false);
    }
    for v in next {
        captain::mark(child, &format!("{mark}{v}"), true);
    }
    true
}

fn batch_of(child: &Conversation) -> String {
    values(child, BATCH).pop().unwrap_or_default()
}

/// Every batch that waits for this member: its own and those of the work it follows.
fn batches_of(child: &Conversation) -> Vec<String> {
    values(child, BATCH)
}

fn shares(child: &Conversation, batches: &[String]) -> bool {
    batches_of(child).iter().any(|b| batches.contains(b))
}

/// The batches of these held wakes, with the others their members belong to.
fn held_batches<'a>(service: &ProjectService, caps: impl Iterator<Item = (&'a str, i64, &'a str)>) -> Vec<String> {
    let mut out = Vec::new();
    for (batch, _, work) in caps {
        merge(&mut out, [batch.to_string()]);
        if let Ok(c) = service.get_conversation(work) {
            let mine = batches_of(&c);
            if mine.iter().any(|b| b == batch) {
                merge(&mut out, mine);
            }
        }
    }
    out
}

/// Members whose clean results this one's wake-up carries.
pub(super) fn led(child: &Conversation) -> Vec<String> {
    values(child, LED)
}

/// Forget what an earlier pass was part of.
pub(super) fn clear(child: &mut Conversation) {
    replace(child, BATCH, &[]);
    replace(child, LED, &[]);
}

// ---------- Members between their start and the handling of their end ----------

fn running() -> MutexGuard<'static, Vec<String>> {
    static RUNNING: Mutex<Vec<String>> = Mutex::new(Vec::new());
    lock(&RUNNING)
}

pub(super) struct Running(String);

impl Running {
    pub(super) fn new(id: &str) -> Self {
        running().push(id.into());
        Running(id.into())
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        running().retain(|id| *id != self.0);
        hushed().retain(|id| *id != self.0);
    }
}

fn hushed() -> MutexGuard<'static, Vec<String>> {
    static HUSHED: Mutex<Vec<String>> = Mutex::new(Vec::new());
    lock(&HUSHED)
}

fn underway(parent: &str, id: &str) -> bool {
    captain::member_held(parent, id) || running().iter().any(|r| r == id)
}

// ---------- Batches ----------

/// The cap of a wake held for a batch.
pub(super) fn hold(child: &Conversation) -> Option<String> {
    let batch = batch_of(child);
    (!batch.is_empty()).then(|| format!("{BATCH}{batch}:{}:{}", db::now_ms(), child.id))
}

/// (batch, since, work) of a held wake.
pub(super) fn held(cap: &str) -> Option<(&str, i64, &str)> {
    let mut bits = cap.strip_prefix(BATCH)?.splitn(3, ':');
    Some((bits.next()?, bits.next()?.parse().ok()?, bits.next()?))
}

/// Whether held wakes should keep waiting.
pub(super) fn waits(service: &ProjectService, parent: &str, caps: &[&str]) -> bool {
    let now = db::now_ms();
    let batches = held_batches(service, caps.iter().filter_map(|c| held(c)).filter(|(_, since, _)| now - since < PATIENCE_MS));
    if batches.is_empty() {
        return false;
    }
    let live: Vec<String> = captain::active_members(parent);
    let ending: Vec<String> = running().iter().filter(|id| !live.contains(id)).cloned().collect();
    live.iter().chain(&ending).any(|id| {
        service.get_conversation(id).is_ok_and(|c| c.parent_id.as_deref() == Some(parent) && shares(&c, &batches))
    })
}

/// Members of a released batch that never reported, such as after a restart.
pub(super) fn lost(service: &ProjectService, parent: &str, rows: &[Value], caps: &[&str]) -> String {
    let batches = held_batches(service, caps.iter().filter_map(|c| held(c)));
    if batches.is_empty() {
        return String::new();
    }
    let names: Vec<String> = plan::workers(rows)
        .into_iter()
        .filter(|w| w.report.is_empty() && !underway(parent, &w.id))
        .filter(|w| service.get_conversation(&w.id).is_ok_and(|c| shares(&c, &batches)))
        .map(|w| w.name.replace(['[', ']'], ""))
        .collect();
    if names.is_empty() { String::new() } else { format!(" {} of this batch stopped without reporting.", names.join(", ")) }
}

// ---------- Storage ----------

fn all(dir: &Path, parent: &str) -> Vec<Waiting> {
    db::waiting(dir, parent).into_iter().filter_map(|(_, id, body)| Some(Waiting { id, ..serde_json::from_str(&body).ok()? })).collect()
}

fn save(dir: &Path, parent: &str, w: &Waiting) -> Result<()> {
    db::put_waiting(dir, parent, &w.id, &serde_json::to_string(w)?)
}

fn join(names: &[String]) -> String {
    names.join(" and ")
}

fn merge(into: &mut Vec<String>, more: impl IntoIterator<Item = String>) {
    for id in more {
        if !into.contains(&id) {
            into.push(id);
        }
    }
}

/// What `led` members' ends would have told the captain.
pub(super) fn told(service: &ProjectService, led: &[String]) -> String {
    led.iter()
        .filter_map(|id| {
            let row = service.get_conversation(id).ok()?;
            let report = captain::closing(&row.messages)?;
            Some(format!("{}\n\n", progress::ended_text(service, id, &row.title, report)))
        })
        .collect()
}

// ---------- Assigning ----------

/// Why work that ended can't be followed. None when it succeeded.
fn unfit(service: &ProjectService, dep: &Conversation) -> Option<String> {
    let Some(report) = captain::closing(&dep.messages) else { return Some("it was interrupted".into()) };
    if !team::user_notes(service, &dep.id).is_empty() {
        return Some("the user wrote to it directly".into());
    }
    bookkeeping::against(dep, report, true)
}

impl TurnScope {
    fn batch(&self, args: &Value) -> Vec<String> {
        if !self.background || !extras::flag(args, WAIT) {
            return Vec::new();
        }
        vec![self.extras.batch.get_or_init(|| uuid::Uuid::new_v4().simple().to_string()).clone()]
    }

    /// Marks for a member's next pass. True when they changed.
    pub(super) fn flow_marks(&self, child: &mut Conversation, args: &Value) -> bool {
        replace(child, LED, &[]) | replace(child, BATCH, &self.batch(args))
    }

    /// Checks the references of an `assign` and queues work that has to wait.
    pub(super) fn before_assign(&self, arguments: &str) -> Option<String> {
        let asked = captain::parse_assign(arguments).ok()?;
        let args: Value = serde_json::from_str(arguments).ok()?;
        let (service, parent) = (&self.service, self.captain.as_str());
        let fail = |why: String| Some(format!("Error: {why}"));
        if let Err(why) = refs::asked(service, parent, &asked.role, &args) {
            return fail(why);
        }
        let deps = match refs::resolve(service, parent, &args, AFTER) {
            Ok(deps) if deps.is_empty() => return None,
            Ok(deps) => deps,
            Err(why) => return fail(why),
        };
        let mut list = Vec::new();
        for dep in &deps {
            let busy = underway(parent, &dep.id);
            if busy && !captain::active_members(parent).contains(&dep.id) && captain::member_held(parent, &dep.id) {
                return fail(format!("{} is being stopped.", dep.title));
            }
            if !busy {
                if let Some(why) = unfit(service, dep) {
                    return fail(format!("not started. {} already ended and {why}. Decide yourself what comes next.", dep.title));
                }
            }
            list.push(Dep { id: dep.id.clone(), name: dep.title.clone(), done: !busy });
        }
        if list.iter().all(|d| d.done) {
            // Nothing to wait for. `assigned` passes the results along.
            return None;
        }
        if !self.background {
            return fail("after isn't available here. Assign this work once the other has finished.".into());
        }
        let mut child = match captain::start_teammate_checked(service, parent, &asked) {
            Ok(captain::Started::Conversation(child)) => child,
            Ok(captain::Started::Busy) => return Some("busy".into()),
            Err(error) => return fail(error.to_string()),
        };
        let queued = (|| -> Result<()> {
            self.assigned(&mut child, &args)?;
            // The batches of the work before it wait for this member too.
            // Its own batch stays last, as the one `hold` uses.
            let own = batches_of(&child);
            let mut batches = Vec::new();
            for dep in deps.iter().zip(&list).filter(|(_, d)| !d.done).map(|(dep, _)| dep) {
                merge(&mut batches, batches_of(dep));
            }
            batches.retain(|b| !own.contains(b));
            batches.extend(own);
            if replace(&mut child, BATCH, &batches) {
                service.save_conversation(&child)?;
            }
            let _guard = chain_lock();
            let w = Waiting { id: child.id.clone(), name: child.title.clone(), deps: list.clone(), since: db::now_ms(), ..Waiting::default() };
            save(&service.data_dir, parent, &w)?;
            park(&service.data_dir, parent, &w, &asked.role);
            Ok(())
        })();
        if let Err(error) = queued {
            let _ = service.delete_conversation(&child.id);
            return fail(error.to_string());
        }
        self.note_started(&child);
        changed(parent);
        nudge();
        let names: Vec<String> = list.iter().filter(|d| !d.done).map(|d| d.name.clone()).collect();
        Some(format!("{}{QUEUED}{} succeeds. You will be woken when the chain ends, or sooner if something goes wrong.\nMember id: {}", child.title, join(&names), child.id))
    }
}

/// Hand a dependent member the results of the work before it.
pub(super) fn inherit(child: &mut Conversation, deps: &[Conversation]) -> bool {
    if deps.is_empty() {
        return false;
    }
    if captain::teammate_role(child) == "reviewer" {
        let (builders, others): (Vec<&Conversation>, Vec<&Conversation>) = deps.iter().partition(|d| captain::teammate_role(d) == "builder");
        let mut marked = false;
        if !builders.is_empty() && changes::named(child).is_empty() {
            let ids: Vec<&str> = builders.iter().map(|d| d.id.as_str()).collect();
            marked = changes::mark(child, &json!({ changes::ARG: ids }));
        }
        let mut ids: Vec<String> = others.iter().map(|d| d.id.clone()).collect();
        merge(&mut ids, refs::of(child));
        return refs::set(child, &ids) || marked;
    }
    let mut ids: Vec<String> = deps.iter().map(|d| d.id.clone()).collect();
    merge(&mut ids, refs::of(child));
    refs::set(child, &ids)
}

fn park(dir: &Path, parent: &str, w: &Waiting, role: &str) {
    captain::park_member(parent, &w.id, &w.name);
    let _ = db::put_member(dir, &LiveMember { id: w.id.clone(), captain_id: parent.into(), name: w.name.clone(), role: role.into(), status: team::QUEUED.into(), started_at: w.since });
}

// ---------- Ends ----------

/// Close a member that will never start.
fn close(service: &ProjectService, parent: &str, w: &Waiting) {
    db::drop_waiting(&service.data_dir, &w.id);
    let _ = captain::close_teammate(service, &w.id, "Stopped.");
    let _ = captain::post_channel(service, parent, &w.name, &w.id, "Stopped.");
    db::take_inbox(&service.data_dir, &w.id);
    captain::forget_member(parent, &w.id);
    db::drop_member(&service.data_dir, &w.id);
}

/// Drop `gone` and everything waiting behind them. Returns their names and
/// the results nobody was told about.
fn cancel(service: &ProjectService, parent: &str, gone: Vec<Waiting>) -> (Vec<String>, Vec<String>) {
    let mut rest = all(&service.data_dir, parent);
    let (mut names, mut led) = (Vec::new(), Vec::new());
    let mut next = gone;
    while !next.is_empty() {
        let mut ids = Vec::new();
        for w in next.drain(..) {
            rest.retain(|r| r.id != w.id);
            close(service, parent, &w);
            merge(&mut led, w.led);
            names.push(w.name);
            ids.push(w.id);
        }
        next = rest.iter().filter(|r| r.deps.iter().any(|d| ids.contains(&d.id))).cloned().collect();
    }
    (names, led)
}

fn behind(dir: &Path, parent: &str, id: &str) -> Vec<Waiting> {
    all(dir, parent).into_iter().filter(|w| w.deps.iter().any(|d| d.id == id)).collect()
}

fn dropped(names: &[String], why: &str) -> String {
    format!("{} did not start because {why}. That queued work was dropped; assign it again if it is still wanted.", join(names))
}

pub(super) enum Next {
    /// The work behind it carries on. The captain isn't woken.
    Carried,
    /// Wake the captain with this added.
    Wake(String),
}

/// A member ended. The caller holds the chain lock.
pub(super) fn ended(service: &ProjectService, parent: &str, id: &str, name: &str) -> Next {
    let dir = &service.data_dir;
    let mut heirs = behind(dir, parent, id);
    if heirs.is_empty() {
        return Next::Wake(String::new());
    }
    let row = service.get_conversation(id).ok();
    let why = match &row {
        Some(row) => unfit(service, row),
        None => Some("it is gone".into()),
    };
    let mut carried = row.as_ref().map(led).unwrap_or_default();
    if let Some(why) = why {
        let (names, mut led) = cancel(service, parent, heirs);
        led.retain(|l| !carried.contains(l));
        return Next::Wake(format!("\n{}\n\n{}", dropped(&names, &format!("{name} didn't succeed: {why}")), told(service, &led)).trim_end().to_string());
    }
    merge(&mut carried, [id.to_string()]);
    for (i, w) in heirs.iter_mut().enumerate() {
        for d in w.deps.iter_mut().filter(|d| d.id == id) {
            d.done = true;
        }
        if i == 0 {
            merge(&mut w.led, carried.clone());
        }
        if save(dir, parent, w).is_err() {
            let (names, mut led) = cancel(service, parent, behind(dir, parent, id));
            led.retain(|l| !carried.contains(l));
            return Next::Wake(format!("\n{}\n\n{}", dropped(&names, "it couldn't be saved"), told(service, &led)).trim_end().to_string());
        }
    }
    nudge();
    Next::Carried
}

/// Wake the captain about work that won't happen. The caller holds the chain lock.
fn alarm(service: &ProjectService, parent: &str, label: &str, id: &str, text: &str) {
    let dir = &service.data_dir;
    if queue_followup(dir, parent, label, text, false) {
        return;
    }
    let Ok(Some(owner)) = db::get(dir, parent) else { return };
    if owner.followups() > 0 {
        events::needed(dir, parent, "limit");
        let _ = captain::post_channel(service, parent, label, id, &format!("{} Message the captain to continue.", plan::LIMIT_NOTE));
    }
    let chain = db::chain(dir, parent);
    let last = captain::active_members(parent).is_empty() && !macros::working(parent) && !owner.busy;
    if !(last && children::out_of_followups(dir, &owner, &chain, text)) {
        let _ = db::log(dir, parent, "update", text, true);
    }
    if last {
        abandon(dir, &owner, &chain, "Paused", text);
    }
}

fn with_told(service: &ProjectService, led: &[String], text: String) -> String {
    format!("{}{text}", told(service, led))
}

/// One member was stopped. What waited for it is dropped and the captain hears of it.
pub(super) fn stopped(service: &ProjectService, parent: &str, child: &Conversation) {
    let dir = &service.data_dir;
    let _guard = chain_lock();
    {
        let mut quiet = hushed();
        if let Some(at) = quiet.iter().position(|id| *id == child.id) {
            quiet.remove(at);
            return;
        }
    }
    let row = service.get_conversation(&child.id).unwrap_or_else(|_| child.clone());
    let mut carried = led(&row);
    let heirs: Vec<Waiting> = behind(dir, parent, &row.id).into_iter().filter(|w| !w.hushed).collect();
    let head = format!("{} was stopped before finishing.", row.title);
    if !heirs.is_empty() {
        let (names, more) = cancel(service, parent, heirs);
        merge(&mut carried, more);
        let text = format!("{head}\n{}", dropped(&names, &format!("{} was stopped", row.title)));
        alarm(service, parent, &row.title, &row.id, &with_told(service, &carried, text));
        return;
    }
    let batches = batches_of(&row);
    let holding = !batches.is_empty()
        && (db::wakes(dir).unwrap_or_default().iter().any(|w| w.captain_id == parent && held_batches(service, held(&w.cap).into_iter()).iter().any(|b| batches.contains(b)))
            || captain::active_members(parent).iter().any(|id| service.get_conversation(id).is_ok_and(|c| shares(&c, &batches))));
    if holding || !carried.is_empty() {
        alarm(service, parent, &row.title, &row.id, &with_told(service, &carried, head));
    }
}

/// The user stopped everything. The next sweep closes what waited, quietly.
/// The caller holds the chain lock.
pub(super) fn hush(dir: &Path, parent: &str) {
    let mut quiet = hushed();
    merge(&mut quiet, captain::active_members(parent));
    merge(&mut quiet, db::members(dir, parent).into_iter().map(|m| m.id));
    drop(quiet);
    for mut w in all(dir, parent) {
        w.hushed = true;
        let _ = save(dir, parent, &w);
    }
    nudge();
}

/// After a restart. The first sweep judges what these members waited for.
pub(super) fn recover(dir: &Path) {
    for (parent, id, body) in db::waiting(dir, "") {
        match serde_json::from_str::<Waiting>(&body) {
            Ok(w) => park(dir, &parent, &Waiting { id, ..w }, ""),
            Err(_) => {
                db::drop_waiting(dir, &id);
            }
        }
    }
}

// ---------- Starting ----------

enum Step {
    Wait,
    Drop(String),
    Go,
}

fn judge(service: &ProjectService, parent: &str, w: &mut Waiting) -> Step {
    let mut open = false;
    for d in w.deps.iter_mut().filter(|d| !d.done) {
        if underway(parent, &d.id) {
            open = true;
            continue;
        }
        // It ended without passing through `ended`, as across a restart.
        let why = match service.get_conversation(&d.id) {
            Ok(row) => unfit(service, &row),
            Err(_) => Some("it is gone".into()),
        };
        if let Some(why) = why {
            return Step::Drop(format!("{} didn't succeed: {why}", d.name));
        }
        d.done = true;
    }
    if db::now_ms() - w.since > PATIENCE_MS {
        return Step::Drop("it waited too long".into());
    }
    if open { Step::Wait } else { Step::Go }
}

fn give_up(service: &ProjectService, parent: &str, w: Waiting, why: &str) {
    let (label, id) = (w.name.clone(), w.id.clone());
    let (names, led) = cancel(service, parent, vec![w]);
    alarm(service, parent, &label, &id, &with_told(service, &led, dropped(&names, why)));
}

/// Start what is ready and drop what can't be.
pub(super) fn sweep(host: &dyn Host, dir: &Path) {
    let mut parents: Vec<String> = Vec::new();
    for (parent, ..) in db::waiting(dir, "") {
        merge(&mut parents, [parent]);
    }
    for parent in parents {
        sweep_one(host, dir, &parent);
    }
}

fn sweep_one(host: &dyn Host, dir: &Path, parent: &str) {
    let forget = || {
        for w in all(dir, parent) {
            db::drop_waiting(dir, &w.id);
            captain::forget_member(parent, &w.id);
            db::drop_member(dir, &w.id);
        }
    };
    let Ok(owner) = db::get(dir, parent) else { return };
    let Some(owner) = owner.filter(|o| !o.remote) else { return forget() };
    let Some(service) = host.open(&owner) else { return forget() };
    let mut moved = false;
    for w in all(dir, parent) {
        let guard = chain_lock();
        // An earlier drop in this loop may have taken it.
        let Some(mut w) = all(dir, parent).into_iter().find(|now| now.id == w.id) else { continue };
        match captain::parked(parent, &w.id) {
            _ if w.hushed => {
                close(&service, parent, &w);
                moved = true;
                continue;
            }
            Some(true) => {
                // Stopped by name. Whoever did that knows; what waited behind it is news.
                close(&service, parent, &w);
                let (names, more) = cancel(&service, parent, behind(dir, parent, &w.id));
                let mut carried = w.led.clone();
                merge(&mut carried, more);
                if !names.is_empty() || !carried.is_empty() {
                    let mut text = format!("{} was stopped before finishing.", w.name);
                    if !names.is_empty() {
                        text.push_str(&format!("\n{}", dropped(&names, &format!("{} was stopped", w.name))));
                    }
                    alarm(&service, parent, &w.name, &w.id, &with_told(&service, &carried, text));
                }
                moved = true;
                drop(guard);
                children::strand(dir, parent);
                continue;
            }
            Some(false) => {}
            None => park(dir, parent, &w, ""),
        }
        let before = w.deps.iter().filter(|d| d.done).count();
        match judge(&service, parent, &mut w) {
            Step::Wait => {
                if w.deps.iter().filter(|d| d.done).count() != before {
                    let _ = save(dir, parent, &w);
                }
                continue;
            }
            Step::Drop(why) => {
                give_up(&service, parent, w, &why);
                moved = true;
                continue;
            }
            Step::Go => {}
        }
        let (Ok(mut rows), Ok(mut child)) = (service.get_conversation(parent), service.get_conversation(&w.id)) else {
            give_up(&service, parent, w, "its conversation is missing");
            moved = true;
            continue;
        };
        // A question for the person outranks background work.
        if captain::pending_ask_id(&rows.messages).is_some() {
            continue;
        }
        if captain::teammate_role(&child) == "builder" && !review::waiting(&service, &rows.messages).is_empty() {
            give_up(&service, parent, w, "review findings wait for the user's choice");
            moved = true;
            continue;
        }
        let deps: Vec<Conversation> = w.deps.iter().filter_map(|d| service.get_conversation(&d.id).ok()).collect();
        inherit(&mut child, &deps);
        replace(&mut child, LED, &w.led);
        let chain = db::chain(dir, parent);
        let own = child.permission.clone().unwrap_or_else(|| "ask".into());
        child.permission = Some(capped(&own, &chain.cap));
        if let Err(error) = service.save_conversation(&child) {
            give_up(&service, parent, w, &format!("it couldn't be saved ({error})"));
            moved = true;
            continue;
        }
        db::drop_waiting(dir, &w.id);
        moved = true;
        let (child, stop) = match reserve(&service, parent, &w.id) {
            Ok(ready) => ready,
            Err(error) => {
                give_up(&service, parent, w, &error.to_string());
                continue;
            }
        };
        drop(guard);
        if !host.busy(parent) && !scoped(parent) {
            if let Some((before, next, why)) = bookkeeping::started_step(&rows.messages, &child.id, &child.title) {
                let added = bookkeeping::plan_rows(&next, &why);
                if !added.is_empty() {
                    progress::earn(dir, parent, Some(&before), &next);
                    rows.messages.extend(added);
                    let _ = service.save_conversation(&rows);
                }
            }
        }
        if let Err(error) = host.start_member(&owner, &rows, service.clone(), child, stop) {
            let _guard = chain_lock();
            give_up(&service, parent, w, &format!("it couldn't start ({error})"));
        }
    }
    if moved {
        if let Ok(row) = service.get_conversation(parent) {
            host.recorded(&row);
        }
        host.changed(parent);
        nudge();
    }
}
