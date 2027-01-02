use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;

use super::{Facts, Owner, Request};
use crate::captain_events::{self as ev, Event};

const TOP_JOBS: usize = 5;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Report {
    pub generated_at: i64,
    /// When the runtime began recording. Earlier events were read from channels.
    pub tracking_since: i64,
    /// Local captains, active or not.
    pub known: usize,
    pub remote: usize,
    pub has_children: bool,
    /// All local usage in the range.
    pub all_tokens: i64,
    pub captain_tokens: i64,
    pub member_tokens: i64,
    /// The captain this report is about, when one was asked for and exists.
    pub focus: Option<CaptainRow>,
    pub buckets: Vec<Bucket>,
    /// Every captain in the overview, or the parts of the focused one.
    pub captains: Vec<CaptainRow>,
    pub team: Team,
    pub runs: Outcomes,
    pub turns: Outcomes,
    pub checks: Checks,
    pub routines: Routines,
    pub needs: Needs,
    pub cost: super::cost::Cost,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Bucket {
    pub at: i64,
    pub captain: i64,
    pub members: i64,
    /// Tokens per row of `captains`.
    pub by: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct CaptainRow {
    pub id: String,
    pub name: String,
    pub home: String,
    pub avatar: String,
    pub color: String,
    pub seed: i64,
    /// Name of the parent, on a child captain shown by itself.
    pub parent: String,
    pub children: usize,
    pub captain_tokens: i64,
    pub member_tokens: i64,
    pub members: usize,
    pub runs: Outcomes,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Outcomes {
    pub done: usize,
    pub failed: usize,
    pub stopped: usize,
    pub running: usize,
    pub median_ms: Option<i64>,
    pub p90_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Share {
    pub key: String,
    pub members: usize,
    pub runs: usize,
    pub tokens: i64,
    pub median_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Team {
    pub members: usize,
    pub runs: usize,
    pub roles: Vec<Share>,
    /// Jobs that used at least one member.
    pub jobs: usize,
    pub avg_passes: f64,
    /// Jobs with 1, 2, 3, and 4 or more passes.
    pub spread: [usize; 4],
    pub longest: Vec<Job>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Job {
    pub title: String,
    pub captain: String,
    pub origin: String,
    pub at: i64,
    pub passes: usize,
    pub members: usize,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Checks {
    /// Testers and reviewers.
    pub roles: Vec<Share>,
    pub tokens: i64,
    pub runs: usize,
    /// Checking tokens over member tokens, in the earlier and later half of the active stretch.
    pub earlier: Option<f64>,
    pub later: Option<f64>,
    pub levels: Vec<Share>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Routines {
    pub runs: usize,
    pub outcomes: BTreeMap<String, usize>,
    pub rows: Vec<RoutineRow>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct RoutineRow {
    pub id: String,
    pub title: String,
    pub captain: String,
    pub runs: usize,
    pub failed: usize,
    pub last_at: i64,
    pub last: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Needs {
    pub total: usize,
    pub reasons: BTreeMap<String, usize>,
    pub approvals: usize,
    pub allowed: usize,
    pub denied: usize,
    pub unanswered: usize,
    pub wait_ms: Option<i64>,
}

fn percentile(values: &mut [i64], p: f64) -> Option<i64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    let at = ((values.len() as f64 - 1.0) * p).round() as usize;
    values.get(at).copied()
}

fn outcomes<'a>(events: impl Iterator<Item = &'a Event>) -> Outcomes {
    let mut out = Outcomes::default();
    let mut times = Vec::new();
    for e in events {
        match e.outcome.as_str() {
            ev::DONE => {
                out.done += 1;
                times.extend(e.duration());
            }
            ev::FAILED => out.failed += 1,
            ev::RUNNING => out.running += 1,
            // Stopped by someone, out of steps, or cut off by a restart.
            _ => out.stopped += 1,
        }
    }
    out.median_ms = percentile(&mut times, 0.5);
    out.p90_ms = percentile(&mut times, 0.9);
    out
}

#[derive(Default)]
struct Tally {
    members: HashSet<String>,
    runs: usize,
    tokens: i64,
    times: Vec<i64>,
}

impl Tally {
    fn add(&mut self, e: &Event) {
        self.members.insert(e.member_id.clone());
        self.runs += 1;
        if e.outcome == ev::DONE {
            self.times.extend(e.duration());
        }
    }

    fn share(mut self, key: &str) -> Share {
        Share { key: key.into(), members: self.members.len(), runs: self.runs, tokens: self.tokens, median_ms: percentile(&mut self.times, 0.5) }
    }
}

fn checking(role: &str) -> bool {
    matches!(role, "tester" | "reviewer")
}

fn role_key(role: &str) -> &str {
    if role.is_empty() { "other" } else { role }
}

/// The captain a row belongs to.
fn root<'a>(owners: &HashMap<&str, &'a Owner>, id: &'a str, split: bool) -> &'a str {
    let mut at = id;
    if split {
        return at;
    }
    for _ in 0..8 {
        match owners.get(at) {
            Some(o) if !o.parent.is_empty() && owners.contains_key(o.parent.as_str()) => at = &o.parent,
            _ => break,
        }
    }
    at
}

fn within<'a>(owners: &HashMap<&str, &'a Owner>, id: &'a str, top: &str, split: bool) -> bool {
    let mut at = id;
    for _ in 0..8 {
        if at == top {
            return true;
        }
        match owners.get(at) {
            Some(o) if !split && !o.parent.is_empty() => at = &o.parent,
            _ => return false,
        }
    }
    false
}

pub(super) fn build(facts: &Facts, req: &Request, now: i64) -> Report {
    let from = req.buckets.first().copied().unwrap_or(0);
    let inside = |at: i64| at >= from && at <= now;
    let slot = |at: i64| req.buckets.partition_point(|b| *b <= at).saturating_sub(1);
    let owners: HashMap<&str, &Owner> = facts.owners.iter().map(|o| (o.id.as_str(), o)).collect();
    let focus = owners.get(req.captain.as_str()).copied();
    let scope: HashSet<&str> = owners
        .keys()
        .copied()
        .filter(|id| focus.map_or(true, |f| within(&owners, id, &f.id, req.split)))
        .collect();
    // Inside one captain, its children are shown apart.
    let group = |id: &str| -> String {
        let id = owners.get_key_value(id).map_or("", |(k, _)| *k);
        if focus.is_some() { id.into() } else { root(&owners, id, req.split).into() }
    };
    let name = |id: &str| owners.get(id).map(|o| o.name.clone()).unwrap_or_default();
    let blank = |o: &Owner, apart: bool| CaptainRow {
        id: o.id.clone(),
        name: o.name.clone(),
        home: o.home.clone(),
        avatar: o.avatar.clone(),
        color: o.color.clone(),
        seed: o.seed,
        parent: if apart { name(&o.parent) } else { String::new() },
        ..CaptainRow::default()
    };

    let mut report = Report {
        generated_at: now,
        tracking_since: facts.since,
        known: facts.owners.len(),
        remote: facts.remote,
        has_children: facts.owners.iter().any(|o| owners.contains_key(o.parent.as_str())),
        all_tokens: facts.all.iter().filter(|(at, _)| inside(*at)).map(|(_, t)| t).sum(),
        buckets: req.buckets.iter().map(|&at| Bucket { at, ..Bucket::default() }).collect(),
        ..Report::default()
    };

    let mut rows: BTreeMap<String, CaptainRow> = BTreeMap::new();
    for id in &scope {
        let g = group(id);
        if let Some(o) = owners.get(g.as_str()) {
            let row = rows.entry(g.clone()).or_insert_with(|| blank(o, req.split || focus.is_some()));
            if g != *id {
                row.children += 1;
            }
        }
    }

    let events: Vec<&Event> = facts.events.iter().filter(|e| inside(e.at) && scope.contains(e.captain_id.as_str())).collect();
    let of = |kind: &'static str| events.iter().copied().filter(move |e| e.kind == kind);
    let runs: Vec<&Event> = of(ev::RUN).collect();

    // Each member's passes in order, to hand tokens to the pass that spent them.
    let mut passes: HashMap<&str, Vec<&Event>> = HashMap::new();
    for e in facts.events.iter().filter(|e| e.kind == ev::RUN) {
        passes.entry(&e.member_id).or_default().push(e);
    }

    let mut roles: BTreeMap<String, Tally> = BTreeMap::new();
    let mut levels: BTreeMap<String, Tally> = BTreeMap::new();
    // Halves of the stretch that has member work, so a quiet start doesn't hide the trend.
    let first = facts.spend.iter().filter(|s| inside(s.at) && facts.hands.get(&s.conversation).is_some_and(|h| scope.contains(h.captain.as_str()))).map(|s| s.at).min().unwrap_or(from);
    let middle = first + (now - first) / 2;
    let mut halves = [(0i64, 0i64); 2];
    for s in facts.spend.iter().filter(|s| inside(s.at)) {
        let hand = facts.hands.get(&s.conversation);
        let owner = hand.map_or(s.conversation.as_str(), |h| h.captain.as_str());
        if !scope.contains(owner) {
            continue;
        }
        let g = group(owner);
        let bucket = &mut report.buckets[slot(s.at)];
        *bucket.by.entry(g.clone()).or_default() += s.tokens;
        let Some(row) = rows.get_mut(&g) else { continue };
        let Some(hand) = hand else {
            bucket.captain += s.tokens;
            row.captain_tokens += s.tokens;
            report.captain_tokens += s.tokens;
            continue;
        };
        bucket.members += s.tokens;
        row.member_tokens += s.tokens;
        report.member_tokens += s.tokens;
        let tally = roles.entry(role_key(&hand.role).into()).or_default();
        tally.tokens += s.tokens;
        tally.members.insert(s.conversation.clone());
        let half = &mut halves[usize::from(s.at >= middle)];
        half.1 += s.tokens;
        if checking(&hand.role) {
            half.0 += s.tokens;
            report.checks.tokens += s.tokens;
        }
        if crate::captain::runs_shell(&hand.role) {
            // Channel stamps drop fractions of a second.
            let level = passes
                .get(s.conversation.as_str())
                .and_then(|list| list.iter().rev().find(|e| e.at <= s.at + 1000).or(list.first()))
                .map(|e| e.verify.as_str())
                .filter(|v| !v.is_empty())
                .unwrap_or("unknown");
            levels.entry(level.into()).or_default().tokens += s.tokens;
        }
    }

    let mut jobs: BTreeMap<String, (Tally, &Event)> = BTreeMap::new();
    let mut everyone: HashSet<String> = HashSet::new();
    for e in &runs {
        everyone.insert(e.member_id.clone());
        roles.entry(role_key(&e.role).into()).or_default().add(e);
        if !e.verify.is_empty() {
            levels.entry(e.verify.clone()).or_default().add(e);
        }
        if checking(&e.role) {
            report.checks.runs += 1;
        }
        let key = if e.job.is_empty() { format!("none:{}", e.captain_id) } else { e.job.clone() };
        jobs.entry(key).or_insert_with(|| (Tally::default(), e)).0.add(e);
    }
    for tally in roles.values() {
        everyone.extend(tally.members.iter().cloned());
    }

    let mut crew: HashMap<String, HashSet<&str>> = HashMap::new();
    for id in &everyone {
        if let Some(h) = facts.hands.get(id) {
            crew.entry(group(&h.captain)).or_default().insert(id);
        }
    }
    for (g, row) in rows.iter_mut() {
        row.members = crew.get(g).map_or(0, HashSet::len);
        row.runs = outcomes(runs.iter().copied().filter(|e| group(&e.captain_id) == *g));
    }

    let heads: HashMap<&str, &Event> = facts.events.iter().filter(|e| e.kind == ev::JOB).map(|e| (e.key.as_str(), e)).collect();
    let mut team = Team { members: everyone.len(), runs: runs.len(), jobs: jobs.len(), ..Team::default() };
    if !jobs.is_empty() {
        team.avg_passes = runs.len() as f64 / jobs.len() as f64;
    }
    for (key, (tally, first)) in &jobs {
        team.spread[tally.runs.clamp(1, 4) - 1] += 1;
        let head = heads.get(key.as_str());
        team.longest.push(Job {
            title: head.map(|h| h.label.clone()).unwrap_or_default(),
            captain: name(&first.captain_id),
            origin: head.map(|h| h.source.clone()).unwrap_or_default(),
            at: head.map_or(first.at, |h| h.at),
            passes: tally.runs,
            members: tally.members.len(),
        });
    }
    team.longest.sort_by(|a, b| b.passes.cmp(&a.passes).then(b.at.cmp(&a.at)));
    team.longest.truncate(TOP_JOBS);
    team.roles = roles.into_iter().map(|(k, t)| t.share(&k)).collect();
    team.roles.sort_by(|a, b| b.tokens.cmp(&a.tokens).then(b.runs.cmp(&a.runs)));
    report.checks.roles = team.roles.iter().filter(|r| checking(&r.key)).cloned().collect();
    report.team = team;

    let ratio = |(part, whole): (i64, i64)| (whole > 0).then(|| part as f64 / whole as f64);
    report.checks.earlier = ratio(halves[0]);
    report.checks.later = ratio(halves[1]);
    if !levels.is_empty() {
        for level in ["none", "light", "full", "unset", "unknown"] {
            let tally = levels.remove(level);
            if tally.is_some() || matches!(level, "none" | "light" | "full") {
                report.checks.levels.push(tally.unwrap_or_default().share(level));
            }
        }
    }

    report.runs = outcomes(runs.iter().copied());
    report.turns = outcomes(of(ev::TURN));

    let mut by_routine: BTreeMap<(&str, &str), RoutineRow> = BTreeMap::new();
    for e in of(ev::ROUTINE) {
        report.routines.runs += 1;
        *report.routines.outcomes.entry(e.outcome.clone()).or_default() += 1;
        let row = by_routine.entry((&e.captain_id, &e.source)).or_insert_with(|| RoutineRow {
            id: format!("{}:{}", e.captain_id, e.source),
            captain: name(&e.captain_id),
            ..RoutineRow::default()
        });
        row.title = e.label.clone();
        row.runs += 1;
        row.failed += usize::from(e.outcome == ev::FAILED);
        row.last_at = e.at;
        row.last = e.outcome.clone();
    }
    report.routines.rows = by_routine.into_values().collect();
    report.routines.rows.sort_by(|a, b| b.runs.cmp(&a.runs).then(b.last_at.cmp(&a.last_at)));

    let needs = &mut report.needs;
    for e in of(ev::NEEDS) {
        needs.total += 1;
        *needs.reasons.entry(e.source.clone()).or_default() += 1;
    }
    let mut waits = Vec::new();
    for e in of(ev::APPROVAL) {
        needs.total += 1;
        needs.approvals += 1;
        match e.outcome.as_str() {
            "allowed" => {
                needs.allowed += 1;
                waits.extend(e.duration());
            }
            "denied" => {
                needs.denied += 1;
                waits.extend(e.duration());
            }
            _ => needs.unanswered += 1,
        }
    }
    needs.wait_ms = percentile(&mut waits, 0.5);
    report.cost = super::cost::build(facts, &scope, &events, from, now);

    let busy: HashSet<String> = events.iter().filter(|e| e.kind != ev::JOB).map(|e| group(&e.captain_id)).collect();
    let mut list: Vec<CaptainRow> = rows
        .into_values()
        .filter(|r| r.captain_tokens + r.member_tokens > 0 || busy.contains(&r.id))
        .collect();
    list.sort_by(|a, b| (b.captain_tokens + b.member_tokens).cmp(&(a.captain_tokens + a.member_tokens)).then(a.name.cmp(&b.name)));
    if let Some(f) = focus {
        report.focus = Some(CaptainRow {
            children: scope.len().saturating_sub(1),
            captain_tokens: report.captain_tokens,
            member_tokens: report.member_tokens,
            members: report.team.members,
            runs: report.runs.clone(),
            ..blank(f, true)
        });
    }
    report.captains = list;
    report
}
