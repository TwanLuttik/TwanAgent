//! Step limits for work nobody is watching.
//!
//! Work the user asked for has no limit, like a normal chat. Routines and
//! handoffs do: the run is warned near the end and then asked to report what
//! it finished, instead of failing.

use super::*;
use crate::captain_plan as plan;

const AUTO_ROUNDS: u32 = 120;
const MEMBER_ROUNDS: u32 = 300;
/// Chances to write the closing report before one is written for the run.
const CLOSING_TRIES: u32 = 2;

#[derive(Default)]
pub(super) struct Budget {
    /// Zero means no limit.
    limit: u32,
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
        Self::new(if automatic(chain) && !asked { MEMBER_ROUNDS } else { 0 })
    }

    #[cfg(test)]
    pub(super) fn set(&mut self, limit: u32) {
        self.limit = limit;
    }
}

impl TurnScope {
    /// Count one model round.
    pub(crate) fn pace(&self) -> Pace {
        let mut b = lock(&self.budget);
        if b.limit == 0 {
            return Pace::Go;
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
