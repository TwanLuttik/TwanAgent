//! Step limits for work nobody is watching.
//!
//! Work the user asked for has no limit, like a normal chat; a member on it
//! only gets one reminder when it runs unusually long. Routines and
//! handoffs do: the run is warned near the end and then asked to report what
//! it finished, instead of failing.

use super::*;
use crate::captain_plan as plan;

const AUTO_ROUNDS: u32 = 120;
const MEMBER_ROUNDS: u32 = 300;
/// Chances to write the closing report before one is written for the run.
const CLOSING_TRIES: u32 = 2;

/// Rounds after which a member without a limit is reminded once.
fn long_run(role: &str) -> u32 {
    match role {
        "builder" => 150,
        "tester" => 80,
        _ => 60,
    }
}

#[derive(Default)]
pub(super) struct Budget {
    /// Zero means no limit.
    limit: u32,
    /// Round of the one soft reminder on a run without a limit. Zero means none.
    nudge: u32,
    used: u32,
    warned: bool,
    closing: u32,
}

pub(crate) enum Pace {
    Go,
    /// Tell the model this, then go on.
    Tell(String),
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
        if automatic(chain) && !asked {
            return Self::new(MEMBER_ROUNDS);
        }
        Mutex::new(Budget { nudge: long_run(&captain::teammate_role(child)), ..Budget::default() })
    }

    #[cfg(test)]
    pub(super) fn set(&mut self, limit: u32) {
        self.limit = limit;
    }

    #[cfg(test)]
    pub(super) fn nudge_at(&mut self, round: u32) {
        self.nudge = round;
    }
}

impl TurnScope {
    /// Count one model round.
    pub(crate) fn pace(&self) -> Pace {
        let mut b = lock(&self.budget);
        if b.limit == 0 {
            if b.nudge == 0 || b.warned {
                return Pace::Go;
            }
            b.used += 1;
            if b.used <= b.nudge {
                return Pace::Go;
            }
            b.warned = true;
            return Pace::Tell(format!(
                "[Automatic notice, not a message from the captain. This run has taken {} steps, which is unusually long.] Wrap up soon or report back with what is done and what is left. Keep going only if you are close to finishing.",
                b.nudge
            ));
        }
        b.used += 1;
        let reader = if self.member.is_empty() { "the user" } else { "the captain" };
        if b.used > b.limit {
            b.closing += 1;
            return Pace::Tell(format!(
                "[Automatic notice, not a message from {reader}. This run has used all {} of its steps. Tools are off now.] Write your report now: what you finished, what you found, and exactly what is left.",
                b.limit
            ));
        }
        let left = b.limit - b.used + 1;
        if !b.warned && left <= (b.limit / 5).max(1) {
            b.warned = true;
            return Pace::Tell(format!(
                "[Automatic notice, not a message from {reader}. This run has {left} steps left.] Wrap up: finish the piece in hand, save your work, and don't start anything large. Then report what is done and what is left."
            ));
        }
        Pace::Go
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
        for (role, at) in [("scout", 60), ("reviewer", 60), ("tester", 80), ("builder", 150)] {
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
}
