//! Review findings wait for the user. A reviewer's findings card asks the user
//! which ones to fix, so the captain may not start that work on its own.
//!
//! Whether findings wait is read from the transcripts: a reviewer reported
//! findings and nobody has written to the captain since.

use super::*;
use crate::captain_context as channel;
use crate::captain_plan::{self as plan, Outcome};

/// Optional argument on the tools that start work.
pub(super) const CONSENT: &str = "consent";
pub(super) const CONSENT_HELP: &str = "Leave out unless review findings are waiting for the user. Then, only if the user explicitly told you beforehand to fix review findings without asking them, or to go ahead with this separate work regardless: quote their exact words.";
/// What the first "Feature lead" template told captains. It predates the choice.
const OLD_TEMPLATE: &str = "Send review findings back to a builder before reporting done.";
const NEW_TEMPLATE: &str = "Let me pick which review findings to fix, then send those to a builder.";

/// Replaces "start the next step" in the header of a follow-up. Holds no `]`.
pub(super) const HEAD: &str = "Review findings are waiting for the user to choose which ones to fix. Don't start fixing them or give a builder more work. Mark the review step done in your plan, leave later steps open, and tell the user briefly what the review found and that they can pick what to fix. Only if the user explicitly told you beforehand to go ahead without asking may you continue, quoting their words in consent.";

/// The standing rule in every captain brief.
pub(super) const RULE: &str = "The user decides which review findings get fixed. When a reviewer reports problems, don't fix them or start more builder work on your own: tell the user briefly and wait for their choice. Then act only on the findings they picked or asked for. Don't put a step for fixing review findings in your plan ahead of time. The one exception is when the user explicitly told you beforehand to fix what the review finds without asking. Never give that permission yourself in a task for another captain, a follow-up, or a memory.";

/// A standing job as the captain should read it.
pub(super) fn job(job: &str) -> String {
    verify::job(job.replace(OLD_TEMPLATE, NEW_TEMPLATE))
}

/// One reviewer's findings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Found {
    name: String,
    titles: Vec<String>,
    /// Row of the report in the captain's channel.
    at: usize,
}

/// What one turn knows about findings that wait.
#[derive(Default)]
pub(super) struct Hold {
    /// The user's prompt of this turn, which may not be stored yet.
    unstored: Option<(usize, String)>,
    /// The captain quoted the user's permission during this turn.
    released: Mutex<bool>,
}

fn is_person(row: &Value) -> bool {
    field(row, "role") == "user" && !is_auto_author(field(row, "author_kind")) && !channel::is_steer(row)
}

/// Titles on the findings cards in these rows. Purely informative cards ask nothing.
fn titles(rows: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for (_, name, arguments, result) in plan::answered(rows) {
        if name == "show_card" && result.starts_with("Card shown") {
            out.extend(card_titles(arguments));
        }
    }
    out
}

fn card_titles(arguments: &str) -> Vec<String> {
    let args: Value = serde_json::from_str(arguments).unwrap_or_default();
    if field(&args, "kind") != "findings" {
        return Vec::new();
    }
    let rows = args["findings"].as_array().map_or(&[][..], Vec::as_slice);
    if rows.iter().all(|row| field(row, "severity") == "info") {
        return Vec::new();
    }
    rows.iter().map(|row| field(row, "title")).filter(|t| !t.is_empty()).map(str::to_string).collect()
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

/// Stretches of a member's work, split where the chat splits them.
fn stretches(rows: &[Value]) -> Vec<&[Value]> {
    let mut out = Vec::new();
    let (mut from, mut closed) = (0, false);
    for (at, row) in rows.iter().enumerate() {
        if channel::is_steer(row) && closed {
            out.push(&rows[from..at]);
            from = at;
            closed = false;
        } else if field(row, "role") == "assistant" {
            closed = closes(row);
        }
    }
    out.push(&rows[from..]);
    out
}

pub(super) fn last_stretch(rows: &[Value]) -> &[Value] {
    stretches(rows).pop().unwrap_or(rows)
}

/// Findings reviewers reported in `rows[from..to]`.
fn found(service: &ProjectService, rows: &[Value], from: usize, to: usize) -> Vec<Found> {
    // (member, row, report) for every report from `from` on.
    let reports: Vec<(&str, usize, &str)> = rows
        .iter()
        .enumerate()
        .skip(from)
        .filter(|(_, row)| channel::is_report(row))
        .map(|(at, row)| (field(row, "author_id"), at, field(row, "content")))
        .filter(|(id, _, post)| !id.is_empty() && !post.is_empty() && !plan::lifecycle(post))
        .collect();
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for &(id, _, _) in reports.iter().filter(|(_, at, _)| *at < to) {
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        let Ok(child) = service.get_conversation(id) else { continue };
        if captain::teammate_role(&child) != "reviewer" {
            continue;
        }
        let mut runs = stretches(&child.messages);
        if !runs.last().is_some_and(|run| run.iter().any(closes)) {
            runs.pop();
        }
        let mine: Vec<&(&str, usize, &str)> = reports.iter().filter(|(who, _, _)| *who == id).collect();
        let mut entry = Found { name: child.title.clone(), titles: Vec::new(), at: 0 };
        for ((_, at, post), run) in mine.iter().rev().zip(runs.iter().rev()) {
            // A run cut short at its step limit still shows its cards.
            let shown = plan::outcome(post) == Outcome::Done || post.starts_with(plan::CUT_SHORT);
            if *at < to && shown {
                entry.titles.extend(titles(run));
                entry.at = entry.at.max(*at);
            }
        }
        if !entry.titles.is_empty() {
            out.push(entry);
        }
    }
    out
}

/// Only builders are held. A tester changes nothing.
pub(super) fn builds(arguments: &str) -> bool {
    captain::parse_assign(arguments).is_ok_and(|args| args.role == "builder")
}

fn consents(arguments: &str) -> String {
    let args: Value = serde_json::from_str(arguments).unwrap_or_default();
    field(&args, CONSENT).to_string()
}

/// Findings nobody has answered yet.
pub(super) fn waiting(service: &ProjectService, rows: &[Value]) -> Vec<Found> {
    let from = plan::origin(rows).map_or(0, |at| at + 1);
    let mut found = found(service, rows, from, rows.len());
    if found.is_empty() {
        return found;
    }
    // Work started on the user's quoted permission settles what came before it.
    let settled = plan::answered(&rows[from..])
        .into_iter()
        .filter(|(_, name, arguments, result)| {
            matches!(*name, "assign" | "message_member" | "handoff" | macros::RUN) && (*name != "assign" || builds(arguments)) && !consents(arguments).is_empty() && (!plan::started_id(result).is_empty() || result.starts_with("Handed to ") || result.starts_with("Assigned ") || result.starts_with(macros::STARTED))
        })
        .map(|(at, ..)| from + at)
        .max();
    if let Some(settled) = settled {
        found.retain(|f| f.at > settled);
    }
    found
}

/// Titles of findings that wait for the user: reviewers' and the captain's own cards.
pub(crate) fn open_titles(service: &ProjectService, rows: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = waiting(service, rows).into_iter().flat_map(|f| f.titles).collect();
    let from = rows.iter().rposition(is_person).map_or(0, |at| at + 1);
    out.extend(titles(&rows[from..]));
    out
}

fn listed(found: &[Found]) -> String {
    let mut out = String::new();
    for f in found {
        out.push_str(&format!("\n{} found:", f.name));
        for title in f.titles.iter().take(20) {
            out.push_str(&format!("\n- {}", plan::lead(title, 160)));
        }
    }
    out
}

fn names(found: &[Found]) -> String {
    found.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(" and ")
}

/// Guidance for the captain's brief. `held` is what waits as this turn begins.
pub(super) fn brief(service: &ProjectService, rows: &[Value], held: &[Found], child: bool) -> String {
    if !held.is_empty() {
        let job = if child { " If the work you were given is delivered, you may call finish_job and say in the summary that review findings wait for the user's choice in your chat. If it can't be called done without them, end your turn and the job pauses until the user writes." } else { "" };
        return format!("\n\nThese review findings wait for the user, who picks on the reviewer's card which ones to fix:{}\nDon't fix any of them and don't start builder work, handoffs, or follow-ups for them. Don't add fix steps to your plan and don't repeat the card or ask the same thing with ask_user. Say briefly what the review means and that the user can pick what to fix.{job} Only explicit permission the user gave beforehand, to fix review findings without asking or to go ahead with separate work regardless, lets you continue: quote it in the consent argument.", listed(held));
    }
    let Some(now) = plan::origin(rows).filter(|&at| is_person(&rows[at])) else {
        return String::new();
    };
    let before = plan::origin(&rows[..now]).map_or(0, |at| at + 1);
    let answered = found(service, rows, before, now);
    if answered.is_empty() {
        return String::new();
    }
    format!("\n\nThese review findings were waiting for the user before their latest message:{}\nAct only on the ones the user picked or clearly asked for. Leave the rest alone, and don't start fixing any if their message is about something else.", listed(&answered))
}

/// The channel as this turn reads it, with the user's prompt in place.
pub(super) fn with_prompt(rows: &[Value], prompt: &str, auto: bool) -> (Vec<Value>, Hold) {
    let mut rows = rows.to_vec();
    let mut hold = Hold::default();
    let last = last_prompt(&rows);
    if !auto && !(is_person(last) && field(last, "content") == prompt.trim()) {
        hold.unstored = Some((rows.len(), prompt.to_string()));
        rows.push(json!({ "role": "user", "content": prompt, "author_kind": "user" }));
    }
    (rows, hold)
}

fn words(text: &str) -> Vec<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

/// Whether `quote` is taken from `source`, give or take punctuation and small slips.
fn quotes(quote: &str, source: &str) -> bool {
    let (want, have) = (words(quote), words(source));
    if want.is_empty() || have.is_empty() {
        return false;
    }
    let (a, b) = (format!(" {} ", want.join(" ")), format!(" {} ", have.join(" ")));
    if a == b {
        return true;
    }
    if want.len() < 3 && a.chars().count() < 14 {
        return false;
    }
    if b.contains(&a) {
        return true;
    }
    want.len() >= 5 && want.iter().filter(|w| have.contains(w)).count() * 10 >= want.len() * 9
}

/// What the user asked for in the work under way.
fn requests(rows: &[Value]) -> Vec<String> {
    let Some(now) = plan::origin(rows) else { return Vec::new() };
    let mut from = now;
    if let Some(latest) = plan::plans(rows).pop() {
        let began = plan::origin(&rows[..latest.since.min(rows.len())]).unwrap_or(0);
        // Only a plan this work touched reaches back.
        if latest.at >= now || latest.open() {
            from = from.min(began);
        }
    }
    // The go-ahead often follows the message that described the work.
    let mut earlier = 0;
    let mut at = from;
    while at > 0 && earlier < 3 && is_person(&rows[from]) {
        at -= 1;
        if field(&rows[at], "role") != "user" || channel::is_followup(&rows[at]) {
            continue;
        }
        if !is_person(&rows[at]) {
            break;
        }
        from = at;
        earlier += 1;
    }
    rows[from..]
        .iter()
        .filter(|row| field(row, "role") == "user" && !channel::is_followup(row))
        .map(|row| plan::body(row).split("\n\nWhat triggered it").next().unwrap_or("").to_string())
        .collect()
}

impl TurnScope {
    pub(super) fn channel(&self) -> Vec<Value> {
        let mut rows = self.service.get_conversation(&self.captain).map(|c| c.messages).unwrap_or_default();
        if let Some((at, prompt)) = &self.hold.unstored {
            let at = (*at).min(rows.len());
            if !rows[at..].iter().any(is_person) {
                rows.insert(at, json!({ "role": "user", "content": prompt, "author_kind": "user" }));
            }
        }
        rows
    }

    fn held(&self, rows: &[Value]) -> Vec<Found> {
        if !self.member.is_empty() || *lock(&self.hold.released) {
            return Vec::new();
        }
        waiting(&self.service, rows)
    }

    pub(super) fn awaits_pick(&self) -> bool {
        self.member.is_empty() && !*lock(&self.hold.released) && !self.held(&self.channel()).is_empty()
    }

    fn permitted(&self, rows: &[Value], quote: &str) -> bool {
        let dir = &self.service.data_dir;
        let mut sources = requests(rows);
        sources.extend(self.owner().map(|owner| job(&owner.settings.job)));
        sources.extend(db::memories(dir, &self.captain).unwrap_or_default().into_iter().map(|m| m.text));
        sources.iter().any(|source| quotes(quote, source))
    }

    /// Why new hands-on work has to wait. None when it may start.
    pub(super) fn hold_back(&self, arguments: &str) -> Option<String> {
        if !self.member.is_empty() || *lock(&self.hold.released) {
            return None;
        }
        let rows = self.channel();
        let held = self.held(&rows);
        if held.is_empty() {
            return None;
        }
        let quote = consents(arguments);
        if !quote.is_empty() && self.permitted(&rows, &quote) {
            *lock(&self.hold.released) = true;
            return None;
        }
        let why = if quote.is_empty() {
            "Only if the user explicitly told you beforehand to go ahead without asking, call again with their exact words in consent."
        } else {
            "That consent doesn't match what the user said about this work."
        };
        Some(format!("Error: not started. The findings from {} wait for the user to choose which ones to fix. Tell the user briefly and end your turn. {why}", names(&held)))
    }
}

/// Added to the result of a findings card the captain shows itself.
pub(super) fn own_card(arguments: &str, shown: String) -> String {
    if !shown.starts_with("Card shown") || card_titles(arguments).is_empty() {
        return shown;
    }
    format!("{shown} The user can now pick which of these to act on. Don't act on them yourself; wait for their choice.")
}

/// Test failures go straight to a builder, so they get no card to pick from.
pub(super) fn tester_card(arguments: &str, shown: String) -> String {
    let args: Value = serde_json::from_str(arguments).unwrap_or_default();
    if field(&args, "kind") == "findings" {
        return "Error: testers don't use findings cards. Put the failures in your report.".into();
    }
    shown
}

/// A line for the wake of a reviewer that showed no findings card.
pub(super) fn uncarded(child: &Conversation) -> &'static str {
    if captain::teammate_role(child) != "reviewer" {
        return "";
    }
    let runs = stretches(&child.messages);
    if runs.last().is_some_and(|run| !titles(run).is_empty()) {
        return "";
    }
    "\nThis was a review. If it reports problems, the user decides which to fix, so don't start fixing them unasked."
}

#[cfg(test)]
mod tests {
    use super::*;
    use plan::tests::call;

    struct Bench {
        _root: tempfile::TempDir,
        service: ProjectService,
        id: String,
        started: Mutex<Vec<String>>,
    }

    impl Host for Bench {
        fn data_dir(&self) -> PathBuf {
            self.service.data_dir.clone()
        }
        fn open(&self, _: &Captain) -> Option<ProjectService> {
            Some(self.service.clone())
        }
        fn busy(&self, _: &str) -> bool {
            false
        }
        fn cancel(&self, _: &str) {}
        fn start(&self, _: &Captain, _: &Conversation, prompt: &str, _: &str) -> Result<()> {
            lock(&self.started).push(prompt.into());
            Ok(())
        }
    }

    fn card(severity: &str) -> String {
        json!({ "kind": "findings", "title": "Review", "findings": [{ "title": "Leaks memory", "severity": severity }] }).to_string()
    }

    fn build(consent: &str) -> String {
        json!({ "role": "builder", "task": "Fix it", "name": "Fixer", "consent": consent }).to_string()
    }

    fn round(text: &str, call: Option<(&str, &str)>) -> crate::model::Round {
        crate::model::Round {
            text: text.into(),
            tool_calls: call.map(|(name, args)| crate::model::ToolCall { id: "c1".into(), name: name.into(), arguments: args.into() }).into_iter().collect(),
            error: None, usage: None, reasoning: String::new(), reasoning_items: Vec::new(), thinking: Vec::new(), content_blocks: Vec::new(),
        }
    }

    fn bench(id: &str) -> Bench {
        let root = tempfile::tempdir().unwrap();
        let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
        let row: Conversation = serde_json::from_value(json!({ "id": id, "title": "Ada", "created_at": "", "updated_at": "", "kind": "captain" })).unwrap();
        service.save_conversation(&row).unwrap();
        Bench { _root: root, service, id: id.into(), started: Mutex::default() }
    }

    impl Bench {
        fn rows(&self) -> Vec<Value> {
            self.service.get_conversation(&self.id).unwrap().messages
        }
        fn push(&self, rows: Vec<Value>) {
            let mut row = self.service.get_conversation(&self.id).unwrap();
            row.messages.extend(rows);
            self.service.save_conversation(&row).unwrap();
        }
        fn begin(&self, prompt: &str) -> Turn {
            let row = self.service.get_conversation(&self.id).unwrap();
            let mut req: TurnRequest = serde_json::from_value(json!({ "conversation_id": self.id, "prompt": prompt, "model": "m", "effort": "",
                "permission": "approve-all", "already_prompted": true })).unwrap();
            begin(&self.service, &row, &self.service.project.to_string_lossy(), &mut req, true, Arc::default()).unwrap()
        }
        fn say(&self, prompt: &str) -> Turn {
            self.push(vec![json!({ "role": "user", "content": prompt })]);
            self.begin(prompt)
        }
        fn end(&self, turn: Turn) {
            self.push(vec![json!({ "role": "assistant", "content": "Ok." })]);
            turn.finish(false, None);
        }
        fn next(&self) -> (String, Turn) {
            deliver_all(self);
            let prompt = lock(&self.started).pop().expect("nothing started");
            let turn = self.begin(&prompt);
            (prompt, turn)
        }
        fn run(&self, turn: &Turn, member: &str, shown: Option<&str>) {
            let (child, cancel) = turn.reserve(member).unwrap();
            let ws = crate::tools::LocalWorkspace { root: self.service.project.clone() };
            let mut shown = shown;
            run_member(&self.service, &ws, &child, cancel, None, |_, run| {
                let _ = run(&mut |_, _| Ok(match shown.take() {
                    Some(args) => round("", Some(("show_card", args))),
                    None => round("Reported.", None),
                }));
            });
        }
        fn member(&self, turn: &Turn, role: &str, name: &str, shown: Option<&str>) -> String {
            let captain::Started::Conversation(child) = captain::start_teammate(&self.service, &self.id, role, "go", name).unwrap() else { panic!("busy") };
            self.run(turn, &child.id, shown);
            child.id
        }
        /// The follow-up after a builder and then a reviewer finished.
        fn reviewed(&self, prompt: &str) -> (String, Turn) {
            let turn = self.say(prompt);
            self.member(&turn, "builder", "Bo", None);
            self.member(&turn, "reviewer", "Rev", Some(&card("high")));
            self.end(turn);
            self.next()
        }
    }

    fn refused(turn: &Turn, consent: &str) -> bool {
        turn.scope.call("assign", &build(consent)).is_some_and(|t| t.starts_with("Error: not started"))
    }

    #[test]
    fn findings_wait_for_the_users_pick() {
        let b = bench("rv-wait");
        b.push(vec![json!({ "role": "user", "content": "plan it" })]);
        b.push(plan::tests::plan("p1", &[("Review", "active", "Rev"), ("Ship", "todo", "")]));
        let (wake, turn) = b.reviewed("Build the login page");
        assert!(wake.contains(review::HEAD) && !wake.contains(GO_ON), "{wake}");
        assert!(turn.tail().contains("Rev found:\n- Leaks memory"), "{}", turn.tail());
        assert!(!turn.tail().contains("start the next step that is ready"));
        assert!(turn.scope.before_closing(&b.rows()).is_none());

        assert!(refused(&turn, ""));
        assert!(refused(&turn, "fix everything the review finds"));
        let again = turn.scope.message_member(r#"{"name":"Bo","message":"Fix the leak"}"#);
        assert!(matches!(again, captain::Early::Text(ref t) if t.starts_with("Error: not started")));
        assert!(turn.scope.check("handoff", r#"{"captain":"x","message":"Fix"}"#).is_err());
        assert!(turn.scope.call("assign", r#"{"role":"scout","task":"Look"}"#).is_none());

        // Asking the reviewer more doesn't lift the hold.
        let captain::Early::Assigned(rev) = turn.scope.message_member(r#"{"name":"Rev","message":"Sure?"}"#) else { panic!("not continued") };
        assert!(refused(&turn, ""));
        b.run(&turn, &rev.id, None);
        b.end(turn);
        let (wake, turn) = b.next();
        assert!(wake.contains(review::HEAD), "{wake}");
        b.end(turn);

        // A prompt that isn't stored yet counts too.
        let turn = b.begin("Fix the leak");
        assert!(!refused(&turn, ""));
        drop(turn);

        let turn = b.say("Fix this from \"Review\" (Rev):\n- Leaks memory");
        assert!(turn.tail().contains("Act only on the ones the user picked"), "{}", turn.tail());
        assert!(!refused(&turn, ""));
        assert!(matches!(turn.scope.message_member(r#"{"name":"Bo","message":"Fix the leak"}"#), captain::Early::Assigned(_)));
        b.end(turn);
    }

    #[test]
    fn permission_given_beforehand_lets_the_captain_go_on() {
        let b = bench("rv-consent");
        let (_, turn) = b.reviewed("Build it, review it, and fix whatever the review finds.");
        assert!(!refused(&turn, "\"Fix whatever the review finds\""));
        assert!(!refused(&turn, ""));
        b.push(call("a1", "assign", serde_json::from_str(&build("fix whatever the review finds")).unwrap(), "Fixer started.\nMember id: m9"));
        b.end(turn);
        assert!(waiting(&b.service, &b.rows()).is_empty());
    }

    #[test]
    fn the_old_template_is_no_permission() {
        let b = bench("rv-old");
        let mut owner = db::ensure(&b.service.data_dir, &b.id, "Ada", &b.service.project.to_string_lossy()).unwrap();
        let flow = "Scout the relevant area first, then have a builder implement it, then have a reviewer check it.";
        owner.settings.job = format!("You own features. {flow} {OLD_TEMPLATE}");
        db::save(&b.service.data_dir, &owner).unwrap();
        let (_, turn) = b.reviewed("Build it");
        assert!(turn.brief().contains(NEW_TEMPLATE) && !turn.brief().contains(OLD_TEMPLATE));
        assert!(turn.brief().contains(verify::NEW_FLOW) && !turn.brief().contains(flow));
        assert_eq!(job(&format!("{flow} {NEW_TEMPLATE}")), format!("{} {NEW_TEMPLATE}", verify::NEW_FLOW));
        assert!(refused(&turn, OLD_TEMPLATE));
        b.end(turn);
    }

    #[test]
    fn test_failures_hold_nothing() {
        let b = bench("rv-tester");
        let turn = b.say("Build it");
        b.member(&turn, "builder", "Bo", None);
        // Even a findings card already in a tester's transcript holds nothing.
        let captain::Started::Conversation(mut tester) = captain::start_teammate(&b.service, &b.id, "tester", "go", "Tess").unwrap() else { panic!("busy") };
        tester.messages.extend(call("t1", "show_card", serde_json::from_str(&card("high")).unwrap(), "Card shown."));
        tester.messages.push(json!({ "role": "assistant", "content": "2 tests failed." }));
        b.service.save_conversation(&tester).unwrap();
        captain::post_channel(&b.service, &b.id, "Tess", &tester.id, "2 tests failed.").unwrap();
        member_finished(&b.service, &b.id, &tester.id, "Tess", "2 tests failed.");
        b.end(turn);
        let (wake, turn) = b.next();
        assert!(wake.contains(GO_ON) && !wake.contains("This was a review."), "{wake}");
        assert!(!refused(&turn, ""));
        let captain::Early::Assigned(bo) = turn.scope.message_member(r#"{"name":"Bo","message":"Fix the tests","verify":"light"}"#) else { panic!("held") };
        b.run(&turn, &bo.id, None);
        // Real findings still hold builders, with or without a check level.
        b.member(&turn, "reviewer", "Rev", Some(&card("high")));
        assert!(turn.scope.call("assign", r#"{"role":"builder","task":"Fix","verify":"light"}"#).is_some_and(|t| t.starts_with("Error: not started")));
        b.end(turn);
    }

    #[test]
    fn only_review_problems_hold_work() {
        let b = bench("rv-other");
        let turn = b.say("Build it");
        b.member(&turn, "scout", "Sam", Some(&card("high")));
        b.member(&turn, "reviewer", "Rev", Some(&card("info")));
        assert!(turn.scope.call("show_card", &card("high")).unwrap().contains("wait for their choice"));
        b.end(turn);
        let (wake, turn) = b.next();
        assert!(wake.contains(GO_ON) && wake.contains("This was a review."), "{wake}");
        assert!(!refused(&turn, ""));
        // A review that lands mid-turn holds too.
        b.member(&turn, "reviewer", "Rev 2", Some(&card("low")));
        assert!(refused(&turn, ""));
        b.end(turn);
    }
}
