//! Step and token budgets for member work.
//!
//! Work the user asked for has no limit, like a normal chat; a member on it
//! only gets two reminders when it grows expensive or runs unusually long.
//! Routines and handoffs get the same reminders, and a limit: the run is
//! warned near the end and then asked to report what it finished, instead of failing.

use super::*;
use crate::captain_plan as plan;

const AUTO_ROUNDS: u32 = 120;
const MEMBER_ROUNDS: u32 = 300;
/// Chances to write the closing report before one is written for the run.
const CLOSING_TRIES: u32 = 2;

/// A review gets the diff up front and should stay focused.
const REVIEW_NUDGE: u32 = 20;
const REVIEW_LAST: u32 = 35;
const REVIEW_ROUNDS: u32 = 40;
/// Prompt size at which a reviewer is told to wrap up.
const REVIEW_TOKENS: u64 = 100_000;

/// Tokens a run processes, summed over its rounds, before the first reminder.
/// The second comes at twice that. Cached tokens count: they are most of a long run.
fn token_budget(role: &str) -> u64 {
    match role {
        "builder" => 5_000_000,
        "tester" => 3_000_000,
        "reviewer" => 1_000_000,
        _ => 2_000_000,
    }
}

/// A continued member may start with a large context. It gets this many rounds first.
const MIN_ROUNDS: u32 = 8;
/// Rounds between the two reminders at least.
const GAP: u32 = 5;

/// Percent of the role's budget this pass gets.
fn scale(role: &str, verify: &str, small: bool) -> u64 {
    let level = match verify::level(role, verify) {
        "none" if captain::runs_shell(role) => 75,
        "full" if captain::runs_shell(role) => 150,
        _ => 100,
    };
    if small { level / 2 } else { level }
}

/// Rounds after which a member without a limit is reminded.
fn long_run(role: &str) -> u32 {
    match role {
        "builder" => 150,
        "tester" => 80,
        "reviewer" => REVIEW_NUDGE,
        _ => 60,
    }
}

#[derive(Default)]
pub(super) struct Budget {
    /// Zero means no limit.
    limit: u32,
    /// Round of the first soft reminder on a run without a limit. Zero means none.
    nudge: u32,
    used: u32,
    warned: bool,
    closing: u32,
    review: bool,
    /// Largest prompt seen.
    tokens: u64,
    /// Tokens this run processed so far.
    spent: u64,
    /// Tokens at which the first reminder comes. Zero means none.
    allowance: u64,
    /// Reminders given, and the round of the latest.
    stage: u8,
    told_at: u32,
    /// Fold this member's context early.
    fold: bool,
}

pub(crate) enum Pace {
    Go,
    /// Tell the model this, then go on.
    Tell(String),
}

fn say(why: String, what: &str) -> Pace {
    Pace::Tell(format!("[Automatic notice, not a message from the captain. {why}] {what}"))
}

fn amount(tokens: u64) -> String {
    if tokens < 1_000_000 { format!("{}k", tokens / 1000) } else { format!("{:.1}M", tokens as f64 / 1e6) }
}

/// Let a member fold its context early.
pub(super) fn folding(budget: Mutex<Budget>, on: bool) -> Mutex<Budget> {
    lock(&budget).fold = on;
    budget
}

impl Budget {
    fn new(limit: u32) -> Mutex<Self> {
        Mutex::new(Budget { limit, ..Budget::default() })
    }

    pub(super) fn captain(chain: &Chain, auto: bool) -> Mutex<Self> {
        Self::new(if auto && automatic(chain) { AUTO_ROUNDS } else { 0 })
    }

    pub(super) fn member(chain: &Chain, child: &Conversation) -> Mutex<Self> {
        let asked = captain::current_run(&child.messages).first().is_some_and(|row| field(row, "author_kind") == captain::STEER_USER);
        let role = captain::teammate_role(child);
        let review = role == "reviewer";
        let mut b = if automatic(chain) && !asked {
            Budget { limit: if review { REVIEW_ROUNDS } else { MEMBER_ROUNDS }, review, ..Budget::default() }
        } else {
            Budget { nudge: long_run(&role), review, ..Budget::default() }
        };
        b.size(child);
        Mutex::new(b)
    }

    fn size(&mut self, child: &Conversation) {
        let role = captain::teammate_role(child);
        self.allowance = token_budget(&role) * scale(&role, captain::teammate_verify(child), captain::marked(child, choice::SMALL)) / 100;
    }

    #[cfg(test)]
    pub(super) fn set(&mut self, limit: u32) {
        self.limit = limit;
    }

    #[cfg(test)]
    pub(super) fn nudge_at(&mut self, round: u32) {
        self.nudge = round;
    }

    /// Whether the tokens spent call for reminder `stage` (1 or 2).
    fn costly(&self, done: u32, stage: u64) -> bool {
        self.allowance > 0 && done >= MIN_ROUNDS && self.spent >= self.allowance * stage
    }

    fn told(&mut self, stage: u8, done: u32) {
        self.stage = stage;
        self.told_at = done;
    }

    /// Reviewers hear twice, and early when their context grows.
    fn review_pace(&mut self) -> Pace {
        self.used += 1;
        let done = self.used - 1;
        let last = self.nudge + (REVIEW_LAST - REVIEW_NUDGE);
        let late = self.stage == 1 && done >= self.told_at + GAP && self.costly(done, 2);
        if (done == last && self.stage < 2) || late {
            self.warned = true;
            self.told(2, done);
            let why = if done == last { format!("This review has taken {done} steps.") } else { format!("This review has used about {} tokens.", amount(self.spent)) };
            return say(why, "Stop reading now. Put the problems you found in your findings card and write your report, naming anything you didn't check.");
        }
        if self.warned {
            return Pace::Go;
        }
        let why = if done >= self.nudge {
            format!("This review has taken {done} steps; most need fewer than {}.", self.nudge)
        } else if self.tokens >= REVIEW_TOKENS || self.costly(done, 1) {
            "This review has read a lot of code.".to_string()
        } else {
            return Pace::Go;
        };
        self.warned = true;
        self.told(1, done);
        say(why, "Check only what is left that matters most, then wrap up with your findings card and report.")
    }

    /// Two soft reminders for every other member. Neither stops the run.
    fn member_pace(&mut self) -> Pace {
        let done = self.used - 1;
        let rounds = |n: u32| self.nudge > 0 && done >= self.nudge * n;
        let why = |b: &Budget, stage: u32| {
            if b.nudge > 0 && done >= b.nudge * stage {
                format!("This run has taken {done} steps, which is unusually long.")
            } else {
                format!("This run has used about {} tokens over {done} steps, which is a lot for this kind of task.", amount(b.spent))
            }
        };
        match self.stage {
            0 if rounds(1) || self.costly(done, 1) => {
                self.told(1, done);
                say(why(self, 1), "Finish what matters most and skip optional exploration and extra checks. Wrap up soon, or report back with what is done and what is left.")
            }
            1 if done >= self.told_at + GAP && (rounds(2) || self.costly(done, 2)) => {
                self.told(2, done);
                say(why(self, 2), "Bring the work to a safe stopping point and report what is done and what is left. Keep going only if you are close to finishing or the user asked for this scope.")
            }
            _ => Pace::Go,
        }
    }

    fn pace(&mut self, reader: &str) -> Pace {
        if self.review && self.limit == 0 && self.nudge > 0 {
            return self.review_pace();
        }
        if self.review && self.limit > 0 && !self.warned && (self.tokens >= REVIEW_TOKENS || self.costly(self.used, 1)) && self.used < self.limit {
            self.warned = true;
            self.used += 1;
            return say("This review has read a lot of code.".into(), "Wrap up soon with your findings card and report.");
        }
        if self.limit == 0 {
            if self.nudge == 0 || self.stage >= 2 {
                return Pace::Go;
            }
            self.used += 1;
            return self.member_pace();
        }
        self.used += 1;
        if self.used > self.limit {
            self.closing += 1;
            return Pace::Tell(format!(
                "[Automatic notice, not a message from {reader}. This run has used all {} of its steps. Tools are off now.] Write your report now: what you finished, what you found, and exactly what is left.",
                self.limit
            ));
        }
        let left = self.limit - self.used + 1;
        if !self.warned && left <= (self.limit / 5).max(1) {
            self.warned = true;
            return Pace::Tell(format!(
                "[Automatic notice, not a message from {reader}. This run has {left} steps left.] Wrap up: finish the piece in hand, save your work, and don't start anything large. Then report what is done and what is left."
            ));
        }
        if !self.review && !self.warned && self.allowance > 0 {
            return self.member_pace();
        }
        Pace::Go
    }
}

impl TurnScope {
    /// One round's prompt size and the output it added.
    pub(crate) fn measured(&self, tokens: u64, output: u64) {
        let mut b = lock(&self.budget);
        b.tokens = b.tokens.max(tokens);
        b.spent = b.spent.saturating_add(tokens).saturating_add(output);
    }

    pub(super) fn resize(&self, child: &Conversation) {
        let mut b = lock(&self.budget);
        if b.allowance > 0 {
            b.size(child);
        }
    }

    /// Whether this member's context folds early.
    pub(crate) fn folds_early(&self) -> bool {
        lock(&self.budget).fold
    }

    /// Count one model round.
    pub(crate) fn pace(&self) -> Pace {
        lock(&self.budget).pace(if self.member.is_empty() { "the user" } else { "the captain" })
    }

    /// The limit is spent and only a report is accepted.
    pub(crate) fn closing(&self) -> bool {
        lock(&self.budget).closing > 0
    }

    /// Whether a refused attempt to keep working gets another try.
    pub(crate) fn may_retry_closing(&self) -> bool {
        lock(&self.budget).closing < CLOSING_TRIES
    }

    /// The report that ends a run cut short by its limit.
    pub(crate) fn cut_short(&self, report: &str, messages: &[Value]) -> String {
        let limit = lock(&self.budget).limit;
        let mut body = report.trim().to_string();
        if body.is_empty() || is_quiet(&body) {
            let rows = if self.member.is_empty() { messages } else { captain::current_run(messages) };
            body = match plan::plans(rows).pop().or_else(|| plan::current(messages)) {
                Some(p) => format!("No report was written. Progress so far: {}", p.render().replacen('\n', "\n\n", 1)),
                None => "No report was written before the run ended.".into(),
            };
        }
        format!("{} ({limit} steps).\n\n{body}", plan::CUT_SHORT)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unlimited_member_runs_get_a_nudge() {
        let member = |role: &str, author: &str| -> Conversation {
            serde_json::from_value(json!({ "id": "m", "title": "M", "created_at": "", "updated_at": "", "kind": "teammate",
                "instructions": format!("role:{role}\nverify:light"), "messages": [{ "role": "user", "content": "go", "author_kind": author }] })).unwrap()
        };
        let read = |b: Mutex<Budget>| {
            let b = lock(&b);
            (b.limit, b.nudge)
        };
        let user = Chain { origin: "user".into(), ..Chain::default() };
        for (role, at) in [("scout", 60), ("reviewer", 20), ("tester", 80), ("builder", 150)] {
            assert_eq!(read(Budget::member(&user, &member(role, "captain"))), (0, at));
        }
        for origin in ["routine", "handoff"] {
            let auto = Chain { origin: origin.into(), ..Chain::default() };
            assert_eq!(read(Budget::member(&auto, &member("builder", "captain"))), (MEMBER_ROUNDS, 0));
            assert_eq!(read(Budget::member(&auto, &member("builder", captain::STEER_USER))), (0, 150));
            assert_eq!(read(Budget::captain(&auto, true)), (AUTO_ROUNDS, 0));
        }
        assert_eq!(read(Budget::captain(&user, false)), (0, 0));
    }

    #[test]
    fn token_budgets_scale_and_nudge_twice() {
        let member = |marks: &str| -> Conversation {
            serde_json::from_value(json!({ "id": "m", "title": "M", "created_at": "", "updated_at": "", "kind": "teammate",
                "instructions": marks, "messages": [{ "role": "user", "content": "go", "author_kind": "captain" }] })).unwrap()
        };
        let user = Chain { origin: "user".into(), ..Chain::default() };
        let of = |marks: &str| Budget::member(&user, &member(marks)).into_inner().unwrap();
        assert_eq!(of("role:builder\nverify:light").allowance, 5_000_000);
        assert_eq!(of("role:builder\nverify:full").allowance, 7_500_000);
        assert_eq!(of("role:builder\nverify:none").allowance, 3_750_000);
        assert_eq!(of("role:scout\nsmall").allowance, 1_000_000);
        let run = |mut b: Budget, rounds: u32, each: u64| -> Vec<(u32, String)> {
            (0..rounds)
                .filter_map(|i| {
                    let out = b.pace("the captain");
                    b.spent += each;
                    assert_eq!(b.closing, 0);
                    match out {
                        Pace::Tell(t) => Some((i, t)),
                        Pace::Go => None,
                    }
                })
                .collect()
        };
        let at = |told: &[(u32, String)]| told.iter().map(|t| t.0).collect::<Vec<_>>();
        let told = run(of("role:builder"), 140, 100_000);
        assert_eq!(at(&told), [50, 100]);
        assert!(told[0].1.contains("5.0M tokens"), "{}", told[0].1);
        assert_eq!(at(&run(of("role:scout\nsmall"), 200, 400_000)), [MIN_ROUNDS, MIN_ROUNDS + GAP]);
        assert_eq!(run(of("role:scout"), 200, 0).len(), 2);
        assert_eq!(run(of("role:reviewer"), 60, 150_000).len(), 2);
        let auto = Chain { origin: "routine".into(), ..Chain::default() };
        let told = run(Budget::member(&auto, &member("role:builder")).into_inner().unwrap(), MEMBER_ROUNDS, 100_000);
        assert_eq!(told.len(), 3);
        assert!(told[2].1.contains("steps left"));
        assert!(run(Budget::captain(&user, false).into_inner().unwrap(), 400, 100_000).is_empty());
    }
}
