//! What requests really cost: every round's whole prompt, cache reads, and
//! the part spent on waking captains.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::{history, Facts, UsageRow};
use crate::captain_events::{self as ev, Event};

/// Slack for usage stamped around the edges of a run read from a channel.
const SLACK: i64 = 1000;
/// Cache reads on a model whose price list has no cached rate, as a share of input.
const CACHE_RATE: f64 = 0.1;

/// One model request, counted in full.
#[derive(Debug, Clone, Default)]
pub(super) struct Round {
    pub at: i64,
    pub conversation: String,
    pub input: i64,
    pub output: i64,
    /// Input served from cache. None when nobody knows.
    pub cached: Option<i64>,
    pub usd: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Cost {
    /// Whole prompts of every request, resent context and cache reads included.
    pub input: i64,
    pub output: i64,
    pub requests: usize,
    /// List price of the requests that have one.
    pub usd: Option<f64>,
    /// Billed tokens of models without a list price.
    pub unpriced: i64,
    /// Input of requests whose cache usage is known, and the cached part of it.
    pub measured: i64,
    pub cached: i64,
    pub cache_rate: Option<f64>,
    /// Captain turns started by a follow-up.
    pub wakes: usize,
    /// Share of the cost spent in those turns.
    pub wake_share: Option<f64>,
    /// `wake_share` weighs list prices. Otherwise it weighs billed tokens.
    pub wake_priced: bool,
    pub wake_usd: Option<f64>,
    pub wake_tokens: i64,
    /// Work marked final that settled without the captain, and that needed it after all.
    pub final_hits: usize,
    pub final_misses: usize,
    pub final_rate: Option<f64>,
    pub rounds_per_run: Option<f64>,
    pub median_rounds: Option<i64>,
    pub rounds_per_turn: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rate {
    input: f64,
    output: f64,
    cached_input: Option<f64>,
    long_context_from: Option<i64>,
    long_input: Option<f64>,
    long_output: Option<f64>,
    long_cached_input: Option<f64>,
}

#[derive(Deserialize)]
struct Table {
    rates: HashMap<String, Rate>,
}

impl Rate {
    fn usd(&self, input: i64, cached: i64, output: i64) -> f64 {
        let long = self.long_context_from.is_some_and(|from| input >= from);
        let (fresh, out, hit) = if long {
            let fresh = self.long_input.unwrap_or(self.input);
            (fresh, self.long_output.unwrap_or(self.output), self.long_cached_input.or(self.cached_input).unwrap_or(fresh * CACHE_RATE))
        } else {
            (self.input, self.output, self.cached_input.unwrap_or(self.input * CACHE_RATE))
        };
        ((input - cached) as f64 * fresh + cached as f64 * hit + output as f64 * out) / 1_000_000.0
    }
}

/// Same lookup as `findModelRate` in src/lib/usage.ts.
fn rate(model: &str) -> Option<&'static Rate> {
    static TABLE: OnceLock<HashMap<String, Rate>> = OnceLock::new();
    let rates = TABLE.get_or_init(|| {
        serde_json::from_str::<Table>(include_str!("../../../../src/lib/model-rates.json")).map(|t| t.rates).unwrap_or_default()
    });
    let id = model.trim().to_lowercase();
    if id.is_empty() {
        return None;
    }
    if let Some(r) = rates.get(&id) {
        return Some(r);
    }
    let mut family = id.strip_suffix("-latest").unwrap_or(&id);
    if let Some((head, tail)) = family.rsplit_once('-') {
        if (4..=8).contains(&tail.len()) && tail.bytes().all(|b| b.is_ascii_digit()) {
            family = head;
        }
    }
    if let Some(r) = rates.get(family) {
        return Some(r);
    }
    rates
        .iter()
        .filter(|(k, _)| family.strip_prefix(k.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('-')))
        .max_by_key(|(k, _)| k.len())
        .map(|(_, r)| r)
}

/// Every local request from `from` on, for the conversations kept.
pub(super) fn rounds(rows: &[UsageRow], from: i64, keep: impl Fn(&str) -> bool) -> Vec<Round> {
    // Rows from before the log noted whether cache usage was reported. A model
    // that had cache hits was reporting them, so its zeros are misses.
    let mut first_hit: HashMap<&str, usize> = HashMap::new();
    let mut series: HashSet<(&str, &str)> = HashSet::new();
    for (i, row) in rows.iter().enumerate().filter(|(_, r)| r.cached > 0) {
        first_hit.entry(row.model.trim()).or_insert(i);
        series.insert((&row.conversation, row.model.trim()));
    }
    let mut prices: HashMap<&str, Option<&'static Rate>> = HashMap::new();
    let mut last: HashMap<(&str, &str), &UsageRow> = HashMap::new();
    let mut out = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        if !keep(&row.conversation) {
            continue;
        }
        let key = (row.conversation.as_str(), row.model.trim());
        let before = last.insert(key, row);
        if row.server {
            continue;
        }
        let Some(at) = history::millis(&row.at).filter(|at| *at >= from) else { continue };
        // The same double write the usage overview skips.
        if !row.cache_known && before.is_some_and(|b| (b.prompt, b.completion, b.total) == (row.prompt, row.completion, row.total)) {
            continue;
        }
        let (input, output) = (row.prompt.max(0), row.completion.max(0));
        if input + output == 0 {
            continue;
        }
        let known = row.cache_known || row.cached > 0 || series.contains(&key) || first_hit.get(key.1).is_some_and(|f| *f <= i);
        let cached = row.cached.clamp(0, input);
        let price = *prices.entry(key.1).or_insert_with(|| rate(key.1));
        out.push(Round {
            at,
            conversation: row.conversation.clone(),
            input,
            output,
            cached: known.then_some(cached),
            usd: price.map(|p| p.usd(input, cached, output)),
        });
    }
    out
}

fn ratio(part: f64, whole: f64) -> Option<f64> {
    (whole > 0.0).then(|| part / whole)
}

/// The span of each conversation's turns or runs that a request at `at` falls in.
fn span<'a>(list: &[&'a Event], at: i64, slack: i64) -> Option<&'a Event> {
    let next = list.partition_point(|e| e.at <= at);
    let e = *list.get(next.checked_sub(1)?)?;
    // A span cut off by a restart has no end. The next one bounds it.
    (e.ended_at == 0 || at <= e.ended_at + slack).then_some(e)
}

pub(super) fn build(facts: &Facts, scope: &HashSet<&str>, events: &[&Event], from: i64, now: i64) -> Cost {
    let mut cost = Cost::default();
    let mut spans: HashMap<&str, Vec<&Event>> = HashMap::new();
    for e in &facts.events {
        match e.kind.as_str() {
            ev::TURN => spans.entry(&e.captain_id).or_default().push(e),
            ev::RUN => spans.entry(&e.member_id).or_default().push(e),
            _ => {}
        }
    }
    let mut per: HashMap<*const Event, i64> = HashMap::new();
    let (mut usd, mut priced) = (0.0, false);
    let (mut tracked_usd, mut wake_usd, mut tracked) = (0.0, 0.0, 0i64);
    for r in facts.rounds.iter().filter(|r| r.at >= from && r.at <= now) {
        let hand = facts.hands.get(&r.conversation);
        if !scope.contains(hand.map_or(r.conversation.as_str(), |h| h.captain.as_str())) {
            continue;
        }
        let tokens = r.input + r.output;
        cost.requests += 1;
        cost.input += r.input;
        cost.output += r.output;
        match r.usd {
            Some(v) => {
                usd += v;
                priced = true;
            }
            None => cost.unpriced += tokens,
        }
        if let Some(cached) = r.cached {
            cost.measured += r.input;
            cost.cached += cached;
        }
        let list = spans.get(r.conversation.as_str()).map_or(&[][..], Vec::as_slice);
        let within = span(list, r.at, if hand.is_some() { SLACK } else { 0 });
        if let Some(e) = within {
            *per.entry(e as *const Event).or_default() += 1;
        }
        if r.at >= facts.since {
            tracked += tokens;
            tracked_usd += r.usd.unwrap_or(0.0);
            if within.is_some_and(|e| e.kind == ev::TURN && e.source == "wake") {
                cost.wake_tokens += tokens;
                wake_usd += r.usd.unwrap_or(0.0);
            }
        }
    }
    cost.usd = priced.then_some(usd);
    cost.cache_rate = ratio(cost.cached as f64, cost.measured as f64);

    let (mut turns, mut turn_rounds, mut turn_count) = (0usize, 0i64, 0i64);
    let mut runs: Vec<i64> = Vec::new();
    for e in events {
        let n = per.get(&(*e as *const Event)).copied().unwrap_or(0);
        let ended = e.outcome != ev::RUNNING && n > 0;
        match e.kind.as_str() {
            ev::TURN => {
                turns += 1;
                cost.wakes += usize::from(e.source == "wake");
                if ended {
                    turn_rounds += n;
                    turn_count += 1;
                }
            }
            ev::RUN if ended => runs.push(n),
            ev::FINAL if e.outcome == ev::DONE => cost.final_hits += 1,
            ev::FINAL if e.outcome == ev::FAILED => cost.final_misses += 1,
            _ => {}
        }
    }
    if turns > 0 {
        cost.wake_priced = tracked_usd > 0.0;
        if cost.wake_priced {
            cost.wake_share = ratio(wake_usd, tracked_usd);
            cost.wake_usd = Some(wake_usd);
        } else {
            cost.wake_share = ratio(cost.wake_tokens as f64, tracked as f64);
        }
    }
    cost.final_rate = ratio(cost.final_hits as f64, (cost.final_hits + cost.final_misses) as f64);
    cost.rounds_per_run = ratio(runs.iter().sum::<i64>() as f64, runs.len() as f64);
    cost.rounds_per_turn = ratio(turn_rounds as f64, turn_count as f64);
    runs.sort_unstable();
    cost.median_rounds = runs.get(((runs.len() as f64 - 1.0) * 0.5).round().max(0.0) as usize).copied();
    cost
}
