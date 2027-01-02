//! What the app settles itself when work ends: plan steps that follow their
//! member, and final work whose clean result goes straight to the user.

use super::*;
use crate::captain_context as channel;
use crate::captain_macros::{self as engine, MacroRun};
use crate::captain_plan::{self as plan, Outcome};

pub(super) const ARG: &str = "final";
pub(super) const HELP: &str = "Optional. True when this is the last piece of work and a clean result needs nothing more from you. That result then goes straight to the user without waking you. Failures, findings, and anything unclear still wake you.";
pub(super) const MARK: &str = "final";
/// Opens the record of work that ended without a captain turn. Holds no `]`.
pub(super) const HEAD: &str = "[Recorded by the app. This work finished cleanly and its result went straight to the user, without a turn from you.";

const CLEAN: &str = "clean:";
const FINAL: &str = "final:";
const MACRO: &str = "macro:";
/// Unclean work that carries the clean results before it.
pub(super) const LED: &str = "led:";

/// Whether work marked final in this turn may skip its wake-up.
pub(super) fn may_finish(scope: &TurnScope, args: &Value) -> bool {
    extras::flag(args, ARG) && scope.background && !scope.family.working && db::chain(&scope.service.data_dir, &scope.captain).origin != "handoff"
}

/// `queue_followup` for work that ended cleanly.
pub(super) fn queue(dir: &Path, id: &str, label: &str, prompt: &str, work: &str, last: bool) -> bool {
    let cap = format!("{}{work}", if last { FINAL } else { CLEAN });
    enqueue(dir, id, label, prompt, cap, last)
}

pub(super) fn queue_held(dir: &Path, id: &str, label: &str, prompt: &str, cap: String) -> bool {
    enqueue(dir, id, label, prompt, cap, false)
}

fn enqueue(dir: &Path, id: &str, label: &str, prompt: &str, cap: String, last: bool) -> bool {
    let Ok(Some(owner)) = db::get(dir, id) else { return false };
    let mut chain = db::chain(dir, id);
    chain.failed = None;
    if !db::has_followup(dir, id) {
        // Final work costs no follow-up. `deliver` charges one if it wakes after all.
        if !last && chain.wakeups >= owner.budget(&chain) {
            return false;
        }
        if owner.followups() == 0 {
            return false;
        }
        if !last {
            chain.wakeups += 1;
            let _ = db::set_chain(dir, id, &chain);
        }
    }
    let _ = db::enqueue(dir, &Wake { captain_id: id.into(), kind: "wake".into(), label: label.into(), prompt: prompt.into(), cap, ..Wake::default() });
    nudge();
    true
}

pub(super) fn queue_macro(dir: &Path, run: &MacroRun, prompt: &str, last: bool) -> bool {
    let clean = run.status == engine::DONE && run.steps.iter().all(|s| s.error.is_empty()) && run.steps.iter().any(|s| s.status == engine::DONE);
    if last {
        events::final_ended(dir, &run.captain_id, &format!("{MACRO}{}", run.id), clean);
    }
    if clean {
        queue(dir, &run.captain_id, &run.name, prompt, &format!("{MACRO}{}", run.id), last)
    } else {
        queue_followup(dir, &run.captain_id, &run.name, prompt, false)
    }
}

fn work(wake: &Wake) -> Option<(&str, bool)> {
    if wake.hops > 0 {
        return None;
    }
    wake.cap.strip_prefix(FINAL).map(|w| (w, true)).or_else(|| wake.cap.strip_prefix(CLEAN).map(|w| (w, false))).or_else(|| flow::held(&wake.cap).map(|(.., w)| (w, false)))
}

/// Note for analytics whether final work in this batch spared the captain a turn.
pub(super) fn tally(dir: &Path, id: &str, batch: &[Wake], hit: bool) {
    for (work, _) in batch.iter().filter_map(work).filter(|(_, last)| *last) {
        events::final_settled(dir, id, work, hit);
    }
}

/// Clean work whose results this wake carries from earlier in a chain.
fn led(service: &ProjectService, wake: &Wake) -> Vec<(String, String)> {
    let Some(id) = work(wake).map(|(w, _)| w).or_else(|| wake.cap.strip_prefix(LED)) else { return Vec::new() };
    if id.starts_with(MACRO) || wake.hops > 0 {
        return Vec::new();
    }
    let Ok(child) = service.get_conversation(id) else { return Vec::new() };
    flow::led(&child).into_iter().filter_map(|id| service.get_conversation(&id).ok().map(|c| (id, c.title))).collect()
}

/// (id, name) a plan step may use for this work.
fn named(service: &ProjectService, wake: &Wake, work: &str) -> (String, String) {
    match work.strip_prefix(MACRO) {
        Some(run) => (run.into(), db::macro_run(&service.data_dir, run).ok().flatten().map_or(wake.label.clone(), |r| r.name)),
        None => (work.into(), wake.label.clone()),
    }
}

/// Mark the steps of finished work done. Returns what changed, and whether
/// that covers every result in the batch.
fn advance(service: &ProjectService, id: &str, rows: &mut Vec<Value>, batch: &[Wake]) -> (Vec<String>, bool) {
    let (mut out, mut every) = (Vec::new(), true);
    for wake in batch {
        let mut done = led(service, wake);
        let own = work(wake).map(|(work, _)| named(service, wake, work));
        every &= own.is_some();
        done.extend(own);
        for (who, name) in done {
            let before_all = out.len();
            if captain::active_members(id).contains(&who) {
                every = false;
                continue;
            }
            if let Some((before, next, why)) = bookkeeping::finished_step(rows, &who, &name) {
                let added = bookkeeping::plan_rows(&next, &why);
                if !added.is_empty() {
                    progress::earn(&service.data_dir, id, Some(&before), &next);
                    rows.extend(added);
                    out.push(why);
                }
            }
            every &= out.len() > before_all;
        }
    }
    (out, every)
}

/// The call that started this work, and its row.
fn starter<'a>(rows: &'a [Value], work: &str) -> Option<(usize, &'a str)> {
    let run = work.strip_prefix(MACRO);
    plan::answered(rows).into_iter().rev().find_map(|(at, name, args, result)| {
        let hit = match run {
            Some(run) => name == macros::RUN && result.starts_with(macros::STARTED) && result.rsplit_once("Macro run id: ").is_some_and(|(_, id)| id.trim() == run),
            None => matches!(name, "assign" | "message_member") && plan::started_id(result) == work && !result.contains(" will read this before their next step."),
        };
        hit.then_some((at, args))
    })
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !channel::is_report(row) && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

/// Whether nothing since this work began calls for the captain.
fn settled(service: &ProjectService, owner: &Captain, rows: &[Value], batch: &[Wake]) -> bool {
    let (dir, id) = (&service.data_dir, owner.id.as_str());
    let chain = db::chain(dir, id);
    if chain.origin == "handoff" || children::working(dir, owner, &chain) || owner.needs_you || !chain.macro_failures.is_empty() {
        return false;
    }
    if !captain::active_members(id).is_empty() || macros::working(id) || progress::chain_plan(rows).is_some() || !review::waiting(service, rows).is_empty() {
        return false;
    }
    if db::wakes(dir).unwrap_or_default().iter().any(|w| w.captain_id == id && w.kind != "wake") {
        return false;
    }
    let mut from = rows.len();
    let mut mine = Vec::new();
    for wake in batch {
        let Some((work, true)) = work(wake) else { return false };
        let Some((at, args)) = starter(rows, work) else { return false };
        if !extras::flag(&serde_json::from_str(args).unwrap_or_default(), ARG) {
            return false;
        }
        if work.strip_prefix(MACRO).is_none() {
            let Ok(child) = service.get_conversation(work) else { return false };
            // Instructions changed mid-run, so the captain should see how it went.
            let steered = review::last_stretch(&child.messages).iter().skip(1).any(channel::is_steer);
            if steered || captain::teammate_is_running(&child) || !captain::marked(&child, MARK) {
                return false;
            }
        }
        from = from.min(at);
        mine.push(work.to_string());
        for (before, _) in led(service, wake) {
            if let Some((at, _)) = starter(rows, &before) {
                from = from.min(at);
            }
            mine.push(before);
        }
    }
    // The turn that started this work ended normally, and nobody wrote since.
    let Some(end) = rows.iter().rposition(closes).filter(|&end| end > from) else { return false };
    let said = field(&rows[end], "content");
    if said.starts_with(crate::turn::FAILURE_PREFIX) || said.starts_with(plan::CUT_SHORT) || field(&rows[end], "author_kind") == "captain" {
        return false;
    }
    if rows[from..].iter().any(|row| field(row, "role") == "user") {
        return false;
    }
    // Other work of the same request that went wrong, or ended unheard.
    let began = plan::origin(rows).unwrap_or(0);
    let heard = rows[..end].iter().rposition(|row| field(row, "role") == "user").unwrap_or(0);
    !plan::workers(rows).iter().any(|w| {
        w.at >= began && !mine.contains(&w.id) && (w.report.is_empty() || plan::outcome(&w.report) != Outcome::Done || w.at > heard)
    })
}

/// What the notification says.
fn notice(service: &ProjectService, batch: &[Wake]) -> String {
    batch
        .iter()
        .filter_map(work)
        .filter_map(|(work, _)| match work.strip_prefix(MACRO) {
            Some(run) => db::macro_run(&service.data_dir, run).ok().flatten().map(|r| format!("{} finished.", r.name)),
            None => {
                let child = service.get_conversation(work).ok()?;
                Some(format!("{}: {}", child.title, plan::lead(captain::closing(&child.messages)?, 280)))
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) enum Verdict {
    /// Settled without the captain.
    Done,
    /// Not now. Another delivery follows.
    Later,
    /// Wake the captain. The text says what the app already did.
    Wake(String),
}

/// Decide about follow-ups that are ready. `rows` gains any plan updates.
pub(super) fn decide(host: &dyn Host, service: &ProjectService, owner: &Captain, conversation: &mut Conversation, batch: &[Wake]) -> Result<Verdict> {
    let (dir, id) = (&service.data_dir, owner.id.as_str());
    if batch.iter().all(|w| work(w).is_none() && !w.cap.starts_with(LED)) {
        return Ok(Verdict::Wake(String::new()));
    }
    let last = batch.iter().all(|w| matches!(work(w), Some((_, true))));
    // Work marked final waits for the rest, so one decision covers all of it.
    if last && (!captain::active_members(id).is_empty() || macros::working(id)) {
        return Ok(Verdict::Later);
    }
    // A batch wakes once. Anything that needs the captain releases it early.
    let caps: Vec<&str> = batch.iter().map(|w| w.cap.as_str()).collect();
    let holds = batch.iter().all(|w| w.hops == 0 && (flow::held(&w.cap).is_some() || matches!(work(w), Some((_, true)))));
    if holds && flow::waits(service, id, &caps) {
        return Ok(Verdict::Later);
    }
    if host.busy(id) {
        return Ok(Verdict::Later);
    }
    let (moved, every) = advance(service, id, &mut conversation.messages, batch);
    if last && settled(service, owner, &conversation.messages, batch) {
        if host.busy(id) {
            return Ok(Verdict::Later);
        }
        let mut taken = false;
        for item in batch {
            taken |= db::take_wake(dir, item.id)?;
        }
        if !taken {
            return Ok(Verdict::Done);
        }
        tally(dir, id, batch, true);
        let body = batch.iter().map(|w| w.prompt.as_str()).collect::<Vec<_>>().join("\n\n");
        let label = batch.iter().map(|w| w.label.as_str()).collect::<Vec<_>>().join(", ");
        conversation.messages.push(json!({ "role": "user", "content": format!("{HEAD}]\n\n{body}"), "author_kind": "wake", "author_name": label, "author_id": "", "finishedAt": stamp() }));
        conversation.messages.push(json!({ "role": "assistant", "content": QUIET, "finishedAt": stamp() }));
        conversation.updated_at = stamp();
        service.save_conversation(conversation)?;
        events::planned(dir, id, &conversation.messages);
        {
            let _guard = chain_lock();
            let chain = db::chain(dir, id);
            status(dir, &chain, "Reported");
            upkeep::ended(dir, id, &chain, None);
            let _ = db::log(dir, id, "update", &notice(service, batch), true);
            if !db::has_followup(dir, id) && captain::active_members(id).is_empty() {
                let _ = db::set_chain(dir, id, &Chain::default());
            }
        }
        host.recorded(conversation);
        host.changed(id);
        nudge();
        return Ok(Verdict::Done);
    }
    let mut note = flow::lost(service, id, &conversation.messages, &caps);
    let lost = !note.is_empty();
    if batch.iter().any(|w| matches!(work(w), Some((_, true)))) {
        let _guard = chain_lock();
        let mut chain = db::chain(dir, id);
        // The first item of a batch pays for it, unless it was final.
        if batch.first().and_then(work).is_some_and(|(_, last)| last) {
            if chain.wakeups >= owner.budget(&chain) && batch.iter().all(|w| w.hops == 0) {
                drop(_guard);
                return give_up(host, service, owner, conversation, batch);
            }
            chain.wakeups += 1;
            let _ = db::set_chain(dir, id, &chain);
        }
        note.push_str(" You marked work here as final, but something still needs your judgment.");
    }
    if !moved.is_empty() {
        note.push_str(&format!(" The app already updated your plan: {} Reopen a step if its report doesn't cover it.", moved.join(" ").replace(['[', ']'], "")));
        if !lost && every {
            note.push(' ');
            note.push_str(progress::ADVANCED);
        }
    }
    Ok(Verdict::Wake(note))
}

/// Final work needs the captain after all, with no follow-ups left.
fn give_up(host: &dyn Host, service: &ProjectService, owner: &Captain, conversation: &Conversation, batch: &[Wake]) -> Result<Verdict> {
    let (dir, id) = (&service.data_dir, owner.id.as_str());
    for item in batch {
        db::take_wake(dir, item.id)?;
    }
    tally(dir, id, batch, false);
    service.save_conversation(conversation)?;
    let said = notice(service, batch);
    let _guard = chain_lock();
    let chain = db::chain(dir, id);
    events::needed(dir, id, "limit");
    if let Some((work, _)) = batch.iter().find_map(work) {
        let _ = captain::post_channel(service, id, &batch[0].label, work.trim_start_matches(MACRO), &format!("{} Message the captain to continue.", plan::LIMIT_NOTE));
    }
    let _ = db::log(dir, id, "update", &said, true);
    abandon(dir, owner, &chain, "Paused", &said);
    drop(_guard);
    if let Ok(row) = service.get_conversation(id) {
        host.recorded(&row);
    }
    host.changed(id);
    Ok(Verdict::Done)
}

/// Cards of reports that reached the channel without a follow-up, so the next
/// turn still learns what they show.
pub(super) fn missed(service: &ProjectService, rows: &[Value], stored: bool) -> String {
    let now = if stored { rows.iter().rposition(|row| field(row, "role") == "user").unwrap_or(rows.len()) } else { rows.len() };
    let before = rows[..now].iter().rposition(|row| field(row, "role") == "user").unwrap_or(0);
    let mut out = String::new();
    let mut seen: Vec<&str> = Vec::new();
    for row in rows[before..now].iter().rev() {
        let (who, post) = (field(row, "author_id"), field(row, "content"));
        if !channel::is_report(row) || who.is_empty() || post.is_empty() || plan::lifecycle(post) || seen.contains(&who) {
            continue;
        }
        seen.push(who);
        let Ok(child) = service.get_conversation(who) else { continue };
        let cards = progress::cards_text(&child, post);
        // A turn that waited for the member got the cards in the tool result.
        let head = cards.lines().nth(1).unwrap_or("");
        if cards.is_empty() || rows[before..].iter().any(|r| field(r, "content").contains(head)) {
            continue;
        }
        out.push_str(&cards);
        if out.len() > 8_000 {
            break;
        }
    }
    if out.is_empty() { out } else { format!("Cards from reports you haven't seen:{out}") }
}
