//! Captain analytics: tokens, team activity, outcomes, checking effort,
//! routines, and how often a captain needed its user.
//!
//! Tokens come from the usage log. Everything else comes from `captain_events`,
//! and for the time before that record began, from each captain's channel.
//! Deleted captains and captains on servers are left out.

mod cost;
mod history;
mod report;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::Deserialize;

pub use report::Report;

use crate::captain_db as db;
use crate::captain_events::{self as ev, Event};
use crate::error::{Error, Result};

const FRESH: Duration = Duration::from_secs(60);
const KEPT: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Request {
    /// Start of each bar in the chart, oldest first. The first one starts the range.
    pub buckets: Vec<i64>,
    /// One captain to look at. Empty covers all.
    pub captain: String,
    /// Give child captains rows of their own.
    pub split: bool,
    pub refresh: bool,
}

/// A captain or member known to the sidebar index.
#[derive(Debug, Clone, Default)]
pub struct Known {
    pub home: String,
    pub id: String,
    pub title: String,
    pub kind: String,
    pub parent: String,
    pub instructions: String,
    pub remote: bool,
}

/// One row of the usage log.
#[derive(Debug, Clone, Default)]
pub struct UsageRow {
    pub at: String,
    pub conversation: String,
    pub model: String,
    pub prompt: i64,
    pub completion: i64,
    pub total: i64,
    pub server: bool,
    /// Prompt tokens served from cache.
    pub cached: i64,
    /// The provider reported cache usage. False for older rows.
    pub cache_known: bool,
}

#[derive(Debug, Clone, Default)]
struct Owner {
    id: String,
    name: String,
    home: String,
    avatar: String,
    color: String,
    seed: i64,
    parent: String,
}

#[derive(Debug, Clone, Default)]
struct Hand {
    captain: String,
    role: String,
}

#[derive(Debug, Clone, Default)]
struct Spend {
    at: i64,
    conversation: String,
    tokens: i64,
}

/// Everything a report is built from.
#[derive(Debug, Clone, Default)]
struct Facts {
    since: i64,
    owners: Vec<Owner>,
    hands: HashMap<String, Hand>,
    spend: Vec<Spend>,
    rounds: Vec<cost::Round>,
    /// New tokens of all local usage, per row time.
    all: Vec<(i64, i64)>,
    events: Vec<Event>,
    remote: usize,
}

fn stored_member(instructions: &str) -> history::Stored {
    history::Stored {
        role: instructions.strip_prefix("role:").unwrap_or("").lines().next().unwrap_or("").trim().into(),
        verify: instructions.lines().skip(1).find_map(|l| l.strip_prefix("verify:")).unwrap_or("").trim().into(),
    }
}

/// New tokens of each row, counted the way the usage overview counts them
/// (`usageDelta` in src/lib/usage.ts): a growing prompt adds only its growth.
fn deltas(rows: &[UsageRow], from: i64, keep: impl Fn(&str) -> bool) -> (Vec<Spend>, Vec<(i64, i64)>) {
    let mut last: HashMap<(&str, &str), &UsageRow> = HashMap::new();
    let (mut spend, mut all) = (Vec::new(), Vec::new());
    for row in rows {
        let Some(at) = history::millis(&row.at) else { continue };
        let before = if row.conversation.is_empty() { None } else { last.insert((&row.conversation, row.model.trim()), row) };
        if at < from || row.server {
            continue;
        }
        let tokens = match before {
            Some(b) if (b.prompt, b.completion, b.total) == (row.prompt, row.completion, row.total) => 0,
            Some(b) if row.prompt > b.prompt => (row.prompt - b.prompt - b.completion).max(0) + row.completion.max(0),
            Some(b) if row.prompt == b.prompt => row.completion.max(0),
            _ => row.total.max(0),
        };
        if tokens == 0 {
            continue;
        }
        all.push((at, tokens));
        if keep(&row.conversation) {
            spend.push(Spend { at, conversation: row.conversation.clone(), tokens });
        }
    }
    (spend, all)
}

/// Derived events before recording began, recorded ones after.
fn merge(derived: Vec<Event>, recorded: Vec<Event>, since: i64) -> Vec<Event> {
    let mut out: Vec<Event> = derived.into_iter().filter(|e| e.at < since).collect();
    let mut carried: HashMap<String, String> = HashMap::new();
    for e in out.iter().filter(|e| e.kind == ev::JOB) {
        carried.insert(e.captain_id.clone(), e.key.clone());
    }
    out.extend(recorded.into_iter().map(|mut e| {
        // Work that began before recording did.
        if e.job.is_empty() {
            e.job = carried.get(&e.captain_id).cloned().unwrap_or_default();
        }
        e
    }));
    out.sort_by_key(|e| e.at);
    join_jobs(&mut out);
    out
}

/// A later message that carries on the plan the previous job left open belongs to that job.
fn join_jobs(events: &mut [Event]) {
    let mut last: HashMap<String, usize> = HashMap::new();
    let mut moved: HashMap<String, String> = HashMap::new();
    for i in 0..events.len() {
        if events[i].kind != ev::JOB {
            continue;
        }
        let (captain, key) = (events[i].captain_id.clone(), events[i].key.clone());
        match last.get(&captain).copied() {
            Some(j)
                if events[j].plan_open
                    && events[i].source == "user"
                    && !events[i].plan.is_empty()
                    && crate::captain_plan::same(&events[i].plan, &events[j].plan) =>
            {
                events[j].plan_open = events[i].plan_open;
                moved.insert(key, events[j].key.clone());
            }
            _ => {
                last.insert(captain, i);
            }
        }
    }
    for e in events.iter_mut().filter(|e| e.kind != ev::JOB) {
        if let Some(to) = moved.get(&e.job) {
            e.job = to.clone();
        }
    }
}

fn members_in(conn: &Connection, captain: &str) -> Result<Vec<(String, history::Stored)>> {
    let mut stmt = conn.prepare("SELECT id, COALESCE(instructions, '') FROM conversations WHERE kind = 'teammate' AND parent_id = ?1")?;
    let rows = stmt.query_map([captain], |row| Ok((row.get::<_, String>(0)?, stored_member(&row.get::<_, String>(1)?))))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn gather(
    dir: &Path,
    from: i64,
    known: &[Known],
    usage: &[UsageRow],
    store_of: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Facts> {
    ev::flush(dir);
    let stored = db::list(dir)?;
    let mut remote: HashSet<String> = stored.iter().filter(|c| c.remote).map(|c| c.id.clone()).collect();
    let mut owners: Vec<Owner> = stored
        .into_iter()
        .filter(|c| !c.remote)
        .map(|c| Owner {
            parent: c.child.map(|link| link.parent_captain_id).unwrap_or_default(),
            id: c.id,
            name: c.name,
            home: c.home,
            avatar: c.avatar,
            color: c.color,
            seed: c.seed,
        })
        .collect();
    let mut seen: HashSet<String> = owners.iter().map(|o| o.id.clone()).collect();
    for row in known.iter().filter(|k| k.kind == "captain") {
        if row.remote {
            if !seen.contains(&row.id) {
                remote.insert(row.id.clone());
            }
        } else if !remote.contains(&row.id) && seen.insert(row.id.clone()) {
            // A captain from before profiles were stored.
            owners.push(Owner { id: row.id.clone(), name: row.title.clone(), home: row.home.clone(), ..Owner::default() });
        }
    }
    owners.retain(|o| {
        let local = o.home.is_empty() || store_of(&o.home).is_some();
        if !local {
            remote.insert(o.id.clone());
        }
        local
    });

    let (since, recorded) = db::with(dir, |conn| Ok((ev::since(conn)?, ev::load(conn, from)?)))?;
    let mut hands: HashMap<String, Hand> = HashMap::new();
    let mut derived = Vec::new();
    for owner in &owners {
        let mut roles: HashMap<String, history::Stored> = known
            .iter()
            .filter(|k| k.kind == "teammate" && k.parent == owner.id)
            .map(|k| (k.id.clone(), stored_member(&k.instructions)))
            .collect();
        if let Some(store) = store_of(&owner.home).filter(|s| crate::store::db_path(s).is_file()) {
            if let Ok(found) = crate::store::with_conn(&store, |conn| members_in(conn, &owner.id)) {
                roles.extend(found);
            }
            let orphan = recorded.iter().any(|e| e.job.is_empty() && e.captain_id == owner.id);
            if from < since || orphan {
                derived.extend(history::cached(dir, &store, &owner.id, &roles, since).unwrap_or_default());
            }
        }
        hands.extend(roles.into_iter().map(|(id, s)| (id, Hand { captain: owner.id.clone(), role: s.role })));
    }
    let ids: HashSet<&str> = owners.iter().map(|o| o.id.as_str()).collect();
    let events: Vec<Event> = merge(derived, recorded, since).into_iter().filter(|e| ids.contains(e.captain_id.as_str())).collect();
    // Members whose conversation is gone still count for their captain.
    for e in events.iter().filter(|e| e.kind == ev::RUN && !e.member_id.is_empty()) {
        let hand = hands.entry(e.member_id.clone()).or_insert_with(|| Hand { captain: e.captain_id.clone(), role: e.role.clone() });
        if hand.role.is_empty() {
            hand.role = e.role.clone();
        }
    }
    let (spend, all) = deltas(usage, from, |id| ids.contains(id) || hands.contains_key(id));
    let rounds = cost::rounds(usage, from, |id| ids.contains(id) || hands.contains_key(id));
    Ok(Facts { since, owners, hands, spend, rounds, all, events, remote: remote.len() })
}

struct Kept {
    dir: PathBuf,
    from: i64,
    made: Instant,
    facts: Arc<Facts>,
    reports: Vec<(Request, Report)>,
}

static CACHE: Mutex<Vec<Kept>> = Mutex::new(Vec::new());

/// The report for one range. Facts gathered for a range are reused for a minute,
/// so drilling into a captain or splitting children costs no disk reads.
/// `store_of` finds a project's conversation store, or None for a project on a server.
pub fn report(
    dir: &Path,
    request: &Request,
    load: impl FnOnce() -> Result<(Vec<Known>, Vec<UsageRow>)>,
    store_of: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Report> {
    let Some(&from) = request.buckets.first() else {
        return Err(Error::Other("a report needs a time range".into()));
    };
    if request.buckets.len() > 400 || request.buckets.windows(2).any(|w| w[1] <= w[0]) {
        return Err(Error::Other("that time range is not valid".into()));
    }
    let key = Request { refresh: false, ..request.clone() };
    let lock = || CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let mut facts = None;
    {
        let mut cache = lock();
        cache.retain(|k| k.made.elapsed() < FRESH && !(request.refresh && k.dir == dir));
        if let Some(kept) = cache.iter().find(|k| k.dir == dir && k.from == from) {
            if let Some((_, hit)) = kept.reports.iter().find(|(k, _)| *k == key) {
                return Ok(hit.clone());
            }
            facts = Some(kept.facts.clone());
        }
    }
    let facts = match facts {
        Some(facts) => facts,
        None => {
            let (known, usage) = load()?;
            let facts = Arc::new(gather(dir, from, &known, &usage, store_of)?);
            let mut cache = lock();
            cache.retain(|k| !(k.dir == dir && k.from == from));
            if cache.len() >= KEPT {
                cache.remove(0);
            }
            cache.push(Kept { dir: dir.into(), from, made: Instant::now(), facts: facts.clone(), reports: Vec::new() });
            facts
        }
    };
    let built = report::build(&facts, &key, db::now_ms());
    if let Some(kept) = lock().iter_mut().find(|k| Arc::ptr_eq(&k.facts, &facts)) {
        if kept.reports.len() < KEPT * 2 {
            kept.reports.push((key, built.clone()));
        }
    }
    Ok(built)
}
