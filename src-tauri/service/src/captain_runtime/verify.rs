//! How thoroughly a member checks its work. The captain picks a level per
//! assignment, so only the last pass pays for the full suite.

use super::*;

/// The standing rule in every captain brief.
pub(super) const RULE: &str = "Spend few tokens on checking. Default to one builder pass with verify light. If a full check is needed, have that same builder run it. Reserve a separate tester and a review for large or risky work. \
Combine related work and reuse the builder with message_member. Set small on quick, simple tasks. Set verify on each pass and don't ask for more checking in the task text. In multi-pass work, keep passes light and save the full check for the end. Test before any review, since open review findings hold further building. \
Risky work (migrations, auth, payments, releases) may get a full check early; tell the user why. \
Have test failures caused by the work in progress fixed without asking. Report other failures instead, unless the user asked for fixes. After fixes, rerun only the affected checks (verify light), and don't order a second full review unless the user asks.";

/// What earlier "Feature lead" templates told captains. Keep `NEW_FLOW` in step with captain-settings.ts.
const OLD_FLOW: &str = "Scout the relevant area first, then have a builder implement it, then have a reviewer check it.";
pub(super) const NEW_FLOW: &str = "By default, have one builder implement it in a single pass with light checks, and let that builder run a final check if one is needed. Save scouting, a separate tester, and a review after testing for large or risky features.";

pub(super) fn job(job: String) -> String {
    job.replace(OLD_FLOW, NEW_FLOW)
}

/// Opens the line that changes the level of a member already at work.
const STEERED: &str = "\n\n(Check level: ";
const OVERRIDES: &str = "This outranks any skill, such as TDD or verification skills, that asks for more checking.";
const USER_WINS: &str = "An explicit request from the user overrides this level.";

pub(super) fn arg(description: &str) -> Value {
    json!({ "type": "string", "enum": captain::VERIFY_LEVELS, "description": description })
}

pub(super) const ASSIGN_HELP: &str = "How much a builder or tester checks. none: docs, copy, trivial edits. light: typecheck and targeted tests. full: full suite, build, end-to-end. Testers default to full.";
pub(super) const MESSAGE_HELP: &str = "Optional new check level for this pass. If omitted, the level stays, except that a tester whose last run finished normally uses light.";

/// The level a member works at. Testers exist for the full pass.
pub(super) fn level<'a>(role: &str, verify: &'a str) -> &'a str {
    if verify.is_empty() && role == "tester" { "full" } else { verify }
}

fn guidance(role: &str, verify: &str) -> String {
    match level(role, verify) {
        "none" => format!("Check level: none. Don't run tests, builds, or browser checks. {OVERRIDES}"),
        "light" => {
            let (code, extra) = if role == "builder" { ("the code you touched", " Focused unit tests for new logic are fine.") } else { ("the affected code", "") };
            format!("Check level: light. Run only the typecheck and the tests for {code}.{extra} You may also rerun the specific check that failed, even a build or end-to-end test, and do one visual check for UI work. Otherwise no full suite, production build, end-to-end, browser, or screenshot checks. {OVERRIDES}")
        }
        "full" => "Check level: full. Run the full test suite and the build, plus end-to-end or visual checks where they apply. After a fix, rerun only the affected tests.".into(),
        _ => format!("Scale checks to the change. Usually typecheck and test only the code you touched, plus one visual check for UI work. Save the full suite, builds, and end-to-end checks for broad or risky changes. {OVERRIDES}"),
    }
}

/// The line in a member's brief.
pub(super) fn brief(child: &Conversation) -> String {
    let role = captain::teammate_role(child);
    if !captain::runs_shell(&role) {
        return String::new();
    }
    format!("{} {USER_WINS}\n", guidance(&role, captain::teammate_verify(child)))
}

/// Set the level for a continued member. A tester coming back after a finished run only
/// rechecks, unless told otherwise. One that failed, stopped, or was lost keeps its level.
pub(super) fn reopen(child: &mut Conversation, verify: &str) {
    use crate::captain_plan::{outcome, Outcome};
    let finished = captain::closing(&child.messages).is_some_and(|report| outcome(report) == Outcome::Done);
    let verify = if verify.is_empty() && finished && captain::teammate_role(child) == "tester" { "light" } else { verify };
    captain::set_verify(child, verify);
}

/// A note for a member at work, whose brief was written before this level.
pub(super) fn steer(note: &str, role: &str, verify: &str) -> String {
    if verify.is_empty() || !captain::runs_shell(role) {
        return note.into();
    }
    format!("{note}{STEERED}{verify})")
}

/// The note and the level `steer` put behind it.
fn steered(row: &Value) -> Option<(&str, &str)> {
    if field(row, "author_kind") != captain::STEER {
        return None;
    }
    let (note, rest) = field(row, "content").rsplit_once(STEERED)?;
    let verify = rest.strip_suffix(')')?;
    captain::VERIFY_LEVELS.contains(&verify).then_some((note, verify))
}

/// A stored note without a level an earlier build left on it. The brief holds the current one.
pub(crate) fn unmark(row: &Value) -> &str {
    steered(row).map_or(field(row, "content"), |(note, _)| note)
}

/// Keep the level steered notes set, and take it off the notes. Returns a row
/// for this run's model only, so no later run reads a stale level.
pub(crate) fn adopt(child: &mut Conversation, notes: &mut [Value]) -> Option<Value> {
    let mut set = None;
    for row in notes {
        if let Some((note, verify)) = steered(row).map(|(note, verify)| (note.to_string(), verify.to_string())) {
            captain::set_verify(child, &verify);
            row["content"] = json!(note);
            set = Some(verify);
        }
    }
    let text = format!("{} {USER_WINS} This replaces the earlier check level.", guidance(&captain::teammate_role(child), &set?));
    Some(captain::steer_message("Captain", &text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_finished_tester_drops_to_light() {
        let after = |report: Option<&str>, stored: &str, asked: &str| {
            let mut rows = vec![json!({ "role": "user", "content": "Test", "author_kind": "captain" })];
            rows.extend(report.map(|text| json!({ "role": "assistant", "content": text })));
            let mut child: Conversation = serde_json::from_value(json!({ "id": "m", "title": "T", "created_at": "", "updated_at": "", "kind": "teammate", "instructions": "role:tester", "messages": rows })).unwrap();
            captain::set_verify(&mut child, stored);
            reopen(&mut child, asked);
            captain::teammate_verify(&child).to_string()
        };
        let failed = format!("{}boom", crate::turn::FAILURE_PREFIX);
        let cut = format!("{} (300 steps).\n\nHalf done.", crate::captain_plan::CUT_SHORT);
        for report in [Some(failed.as_str()), Some("Stopped."), Some(cut.as_str()), None] {
            assert_eq!(after(report, "full", ""), "full", "{report:?}");
            assert_eq!(after(report, "", ""), "", "{report:?}");
            assert_eq!(after(report, "full", "none"), "none");
        }
        assert_eq!(after(Some("2 tests failed."), "full", ""), "light");
        assert_eq!(after(Some("All passed."), "full", "full"), "full");
    }
}
