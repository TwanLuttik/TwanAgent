//! Tests for per-role models, team size, and the shortcuts around wake-ups.

use super::*;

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

fn round(text: &str, calls: &[(&str, Value)]) -> crate::model::Round {
    crate::model::Round {
        text: text.into(),
        tool_calls: calls.iter().enumerate().map(|(i, (name, args))| crate::model::ToolCall { id: format!("c{i}-{}", uuid::Uuid::new_v4()), name: (*name).into(), arguments: args.to_string() }).collect(),
        error: None, usage: None, reasoning: String::new(), reasoning_items: Vec::new(), thinking: Vec::new(), content_blocks: Vec::new(),
    }
}

fn bench(id: &str) -> Bench {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("proj")).unwrap();
    let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
    let row: Conversation = serde_json::from_value(json!({ "id": id, "title": "Ada", "created_at": "", "updated_at": "", "kind": "captain", "model": "grok-4.6" })).unwrap();
    service.save_conversation(&row).unwrap();
    db::ensure(&service.data_dir, id, "Ada", &service.project.to_string_lossy()).unwrap();
    Bench { _root: root, service, id: id.into(), started: Mutex::default() }
}

fn flat(rows: &[Value]) -> String {
    rows.iter().map(|m| field(m, "content")).collect::<Vec<_>>().join("\n")
}

fn choice(model: &str, effort: &str) -> ModelChoice {
    ModelChoice { model: model.into(), effort: effort.into(), context_window: None }
}

impl Bench {
    fn dir(&self) -> &Path {
        &self.service.data_dir
    }
    fn set(&self, settings: Value) {
        control(self.dir(), "", &json!({ "op": "save", "id": self.id, "settings": settings }), &Default::default).unwrap();
    }
    fn row(&self) -> Conversation {
        self.service.get_conversation(&self.id).unwrap()
    }
    fn push(&self, rows: Vec<Value>) {
        let mut row = self.row();
        row.messages.extend(rows);
        self.service.save_conversation(&row).unwrap();
    }
    fn begin_as(&self, prompt: &str, permission: &str) -> (Turn, TurnRequest) {
        let mut req: TurnRequest = serde_json::from_value(json!({ "conversation_id": self.id, "prompt": prompt, "model": "grok-4.6", "effort": "high",
            "permission": permission, "already_prompted": true })).unwrap();
        let turn = begin(&self.service, &self.row(), &self.service.project.to_string_lossy(), &mut req, true, Arc::default()).unwrap();
        (turn, req)
    }
    fn say(&self, prompt: &str) -> (Turn, TurnRequest) {
        self.push(vec![json!({ "role": "user", "content": prompt, "author_kind": "user" })]);
        self.begin_as(prompt, "approve-all")
    }
    fn end(&self, turn: Turn) {
        self.push(vec![json!({ "role": "assistant", "content": "Ok." })]);
        turn.finish(false, None);
    }
    fn ws(&self) -> crate::tools::LocalWorkspace {
        crate::tools::LocalWorkspace { root: self.service.project.clone() }
    }
    /// Run a captain turn through these rounds. Returns the prompts it sent and the members it started.
    fn drive(&self, turn: &Turn, req: &TurnRequest, rounds: Vec<crate::model::Round>) -> (Vec<String>, Vec<(Conversation, Arc<AtomicBool>)>) {
        let mut rounds = rounds.into_iter();
        let (mut seen, mut members) = (Vec::new(), Vec::new());
        crate::turn::run_live_turn_driven(&self.service, req, &self.ws(), &mut |messages, _| {
            seen.push(flat(messages));
            Ok(rounds.next().unwrap_or_else(|| round("Extra round.", &[])))
        }, None, None, None, |_| {}, None, Some(&mut |child: &str| {
            let (row, cancel) = turn.reserve(child)?;
            let text = turn.started_text(&row);
            members.push((row, cancel));
            Ok(text)
        })).unwrap();
        (seen, members)
    }
    fn work(&self, (child, cancel): (Conversation, Arc<AtomicBool>), rounds: Vec<crate::model::Round>) -> Vec<String> {
        let mut rounds = rounds.into_iter();
        let mut seen = Vec::new();
        run_member(&self.service, &self.ws(), &child, cancel, None, |_, run| {
            let _ = run(&mut |messages, _| {
                seen.push(flat(messages));
                Ok(rounds.next().unwrap_or_else(|| round("Finished.", &[])))
            });
        });
        seen
    }
    fn assign(&self, args: Value) -> Conversation {
        let Some(captain::Early::Assigned(child)) = captain::intercept(&self.service, &self.row(), "assign", &args.to_string()).unwrap() else { panic!("not assigned") };
        child
    }
}

#[test]
fn members_use_the_model_set_for_their_role() {
    let b = bench("ln-model");
    let base = choice("grok-4.6", "high");
    let (turn, _) = b.say("go");
    let scout = b.assign(json!({ "role": "scout", "task": "look" }));
    assert_eq!(member_model(&b.service, &scout, &base), None);
    b.set(json!({ "role_models": {
        "scout": { "model": "claude-sonnet-4-6", "effort": "low", "context_window": 200000 },
        "builder": { "effort": "medium" },
        "tester": { "model": "retired-thing" },
        "small": { "effort": "minimal" },
        "nobody": { "model": "grok-4.5" },
        "reviewer": {},
    } }));
    assert_eq!(db::get(b.dir(), &b.id).unwrap().unwrap().settings.role_models.len(), 4);
    let got = member_model(&b.service, &scout, &base).unwrap();
    assert_eq!((got.model.as_str(), got.effort.as_str(), got.context_window), ("claude-sonnet-4-6", "low", Some(200_000)));
    let mut small = b.assign(json!({ "role": "builder", "task": "fix", "small": true }));
    captain::set_verify(&mut small, "light");
    assert_eq!(member_model(&b.service, &small, &base), Some(choice("grok-4.6", "minimal")));
    let tester = b.assign(json!({ "role": "tester", "task": "test" }));
    assert_eq!(member_model(&b.service, &tester, &base), None);
    b.end(turn);
}

#[test]
fn a_failing_choice_falls_back_once() {
    let route = Fallback::new(choice("grok-4.6", ""), Some(choice("claude-sonnet-4-6", "")));
    assert_eq!(route.settle(&Err(err("not signed in")), false, false), Some(choice("grok-4.6", "")));
    assert_eq!(route.now(), choice("grok-4.6", ""));
    assert_eq!(route.settle(&Err(err("down")), false, false), None);
    let route = Fallback::new(choice("grok-4.6", ""), Some(choice("claude-sonnet-4-6", "")));
    assert_eq!(route.settle(&Err(err("cut")), true, false), None);
    assert_eq!(route.now().model, "claude-sonnet-4-6");
}

impl Bench {
    /// Run a member on its route. Returns each model called and what it was sent.
    fn routed(&self, (mut child, cancel): (Conversation, Arc<AtomicBool>), base: &ModelChoice, broken: &str, mut rounds: Vec<crate::model::Round>) -> Vec<(String, String)> {
        let route = member_route(&self.service, &mut child, base.clone(), |_| true);
        rounds.reverse();
        let mut seen = Vec::new();
        run_member(&self.service, &self.ws(), &child, cancel, None, |member, run| {
            member.follow(&route);
            let _ = run(&mut |messages, _| {
                let model = route.now().model;
                seen.push((model.clone(), serde_json::to_string(messages).unwrap()));
                if model == broken { Err(err("not signed in")) } else { Ok(rounds.pop().unwrap_or_else(|| round("Finished.", &[]))) }
            });
        });
        seen
    }
}

#[test]
fn a_member_turn_uses_the_model_it_runs_on() {
    let b = bench("ln-route");
    b.set(json!({ "role_models": { "small": { "model": "gpt-6.1-sol", "effort": "low", "context_window": 45000 } } }));
    let base = ModelChoice { context_window: Some(400_000), ..choice("grok-4.6", "high") };
    let first = round("", &[("write_file", json!({ "path": "a.txt", "contents": "kept-body" }))]);
    let mut last = round("Wrote it.", &[]);
    last.usage = Some(crate::model::RoundUsage { prompt_tokens: 40_000, completion_tokens: 5, cache_read_tokens: 0 });
    last.reasoning_items = vec![json!({ "type": "reasoning", "id": "foreign-thought" })];
    let members = b.start(&[("assign", json!({ "role": "builder", "task": "write", "name": "Bo", "small": true }))]);
    let id = members[0].0.id.clone();
    let seen = b.routed(members.into_iter().next().unwrap(), &base, "", vec![first, last]);
    assert_eq!(seen[0].0, "gpt-6.1-sol");
    assert_eq!(b.service.get_conversation(&id).unwrap().context_window, Some(45_000));

    // Continued without `small`: back on the captain's model, window, and history rules.
    let members = b.start(&[("message_member", json!({ "name": "Bo", "message": "more" }))]);
    let seen = b.routed(members.into_iter().next().unwrap(), &base, "", vec![]);
    assert_eq!(seen.len(), 1, "40k tokens fit the captain's window");
    assert_eq!(seen[0].0, "grok-4.6");
    assert!(seen[0].1.contains("kept-body") && !seen[0].1.contains("foreign-thought"), "{}", seen[0].1);
    let row = b.service.get_conversation(&id).unwrap();
    assert_eq!(ModelChoice::of(&row), base);
    assert_eq!(field(row.messages.last().unwrap(), "model"), "grok-4.6");

    // A chosen model that fails leaves nothing of itself behind.
    b.set(json!({ "role_models": { "small": { "model": "gpt-6.1-sol", "effort": "low", "context_window": 300000 } } }));
    let members = b.start(&[("message_member", json!({ "name": "Bo", "message": "again", "small": true }))]);
    let seen = b.routed(members.into_iter().next().unwrap(), &base, "gpt-6.1-sol", vec![]);
    assert_eq!(seen.iter().take(2).map(|s| s.0.as_str()).collect::<Vec<_>>(), ["gpt-6.1-sol", "grok-4.6"]);
    assert!(!seen[0].1.contains("kept-body") && seen[1].1.contains("kept-body"), "{}", seen[1].1);
    let row = b.service.get_conversation(&id).unwrap();
    assert_eq!(ModelChoice::of(&row), base);
    assert_eq!(field(row.messages.last().unwrap(), "model"), "grok-4.6");
}

#[test]
fn a_wake_up_that_falls_back_is_stamped_with_the_captains_model() {
    let b = bench("ln-wake-back");
    b.set(json!({ "role_models": { "wake": { "model": "claude-sonnet-4-6", "effort": "low" } } }));
    for usable in [true, false] {
        let (turn, _) = b.say("go");
        b.end(turn);
        queue_followup(b.dir(), &b.id, "Bo", "Bo has finished.", false);
        let prompt = b.delivered().unwrap();
        let (turn, req) = b.begin_as(&prompt, "approve-all");
        let route = turn.route(&req, choice("grok-4.6", "high"), |_| usable);
        let mut tried = Vec::new();
        crate::turn::run_live_turn_with(&b.service, &req, &b.ws(), &mut |_, _| {
            tried.push(route.now().model);
            if route.now().model.starts_with("claude") { Err(err("not signed in")) } else { Ok(round("All good.", &[])) }
        }, None, None, None, |_| {}, None).unwrap();
        turn.finish(false, None);
        assert_eq!(tried.len(), if usable { 2 } else { 1 });
        let row = b.row();
        assert_eq!(field(row.messages.last().unwrap(), "model"), "grok-4.6");
        assert_eq!(row.model.as_deref(), Some("grok-4.6"));
    }
}

#[test]
fn wake_ups_keep_the_captains_model_unless_set() {
    let b = bench("ln-wake");
    let wake = |b: &Bench| {
        let (turn, _) = b.say("go");
        b.end(turn);
        queue_followup(b.dir(), &b.id, "Bo", "Bo has finished.", false);
        deliver_all(b);
        let prompt = lock(&b.started).pop().unwrap();
        b.begin_as(&prompt, "approve-all")
    };
    let (turn, req) = wake(&b);
    assert_eq!(req.model, "grok-4.6");
    b.end(turn);
    b.set(json!({ "role_models": { "wake": { "model": "claude-sonnet-4-6", "effort": "low" } } }));
    let (turn, req) = b.say("again");
    assert_eq!(req.model, "grok-4.6");
    b.end(turn);
    let (turn, req) = wake(&b);
    assert_eq!((req.model.as_str(), req.effort.as_str()), ("claude-sonnet-4-6", "low"));
    assert_eq!(turn.base_model(), Some(&choice("grok-4.6", "high")));
    let ws = crate::tools::LocalWorkspace { root: b.service.project.clone() };
    crate::turn::run_live_turn_with(&b.service, &req, &ws, &mut |_, _| Ok(round("Done.", &[])), None, None, None, |_| {}, None).unwrap();
    turn.finish(false, None);
    assert_eq!(b.row().model.as_deref(), Some("grok-4.6"));
    assert_eq!(db::get(b.dir(), &b.id).unwrap().unwrap().settings.last_model, "grok-4.6");
}

#[test]
fn reviewers_get_the_diff_and_an_early_nudge() {
    let b = bench("ln-review");
    let root = b.service.project.clone();
    let git = |args: &[&str]| routines::exec(&root, "git", args).unwrap();
    git(&["init", "-q"]);
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    std::fs::write(root.join("other.txt"), "one\n").unwrap();
    git(&["add", "."]);
    git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    std::fs::write(root.join("other.txt"), "unrelated\n").unwrap();
    let (turn, _) = b.say("go");
    let builder = b.assign(json!({ "role": "builder", "task": "edit", "name": "Bo" }));
    b.work(turn.reserve(&builder.id).unwrap(), vec![round("", &[("edit_file", json!({"path":"a.txt","old_string":"one","new_string":"two"}))])]);
    let reviewer = b.assign(json!({ "role": "reviewer", "task": "Review it", "of": "Bo" }));
    let rounds = (0..21).map(|_| round("", &[("list_dir", json!({"path":""}))])).collect();
    let seen = b.work(turn.reserve(&reviewer.id).unwrap(), rounds);
    assert!(seen[0].contains("- a.txt (+1 -1)") && seen[0].contains("+two") && !seen[0].contains("other.txt"), "{}", seen[0]);
    assert!(!seen[19].contains("This review has taken") && seen[20].contains("This review has taken 20 steps"));
    b.end(turn);
}

#[test]
fn captains_make_only_tiny_edits() {
    let b = bench("ln-tiny");
    let root = b.service.project.clone();
    for f in ["a", "b", "c"] {
        std::fs::write(root.join(f), "one\n").unwrap();
    }
    let edit = |path: &str, old: &str, new: &str| ("edit_file", json!({ "path": path, "old_string": old, "new_string": new }));
    let (turn, req) = b.say("go");
    let tools = server_tools(&turn);
    let def = tools.as_array().unwrap().iter().find(|t| tool_name(t) == "edit_file").unwrap();
    assert!(def["function"]["description"].as_str().unwrap().contains("tiny"));
    let big = "x\n".repeat(30);
    let (seen, _) = b.drive(&turn, &req, vec![round("", &[edit("a", "one", &big), edit("a", "missing", "y"), edit("a", "one", "two"), edit("b", "one", "two"), edit("c", "one", "two")])]);
    assert_eq!(seen[1].matches("with assign.").count(), 2, "{}", seen[1]);
    assert_eq!(std::fs::read_to_string(root.join("a")).unwrap(), "two\n");
    assert_eq!(std::fs::read_to_string(root.join("c")).unwrap(), "one\n");
    let args = edit("c", "one", "two").1.to_string();
    b.set(json!({ "rules": { "edits": "deny" } }));
    turn.finish(false, None);
    let (turn, _) = b.say("again");
    assert!(turn.scope.check("edit_file", &args).unwrap_err().contains("blocked this"));
    b.set(json!({ "rules": { "edits": "" } }));
    assert!(turn.scope.check("edit_file", &args).is_ok());
    let reviewer = b.assign(json!({ "role": "reviewer", "task": "look", "name": "Rev" }));
    let card = json!({ "kind": "findings", "title": "R", "findings": [{ "title": "Bug", "severity": "high" }] });
    b.work(turn.reserve(&reviewer.id).unwrap(), vec![round("", &[("show_card", card)])]);
    assert!(turn.scope.check("edit_file", &args).unwrap_err().contains("Review findings"));
    b.end(turn);
    b.push(vec![json!({ "role": "user", "content": "look", "author_kind": "user" })]);
    let (turn, _) = b.begin_as("look", "read-only");
    assert!(turn.scope.check("edit_file", &args).unwrap_err().contains("read-only"));
    b.end(turn);
}

fn stats() -> Value {
    json!({ "kind": "stats", "title": "Speed", "stats": [{ "label": "Load", "value": "120ms" }] })
}

impl Bench {
    /// A user turn that ends with these calls. Returns the members it started.
    fn start(&self, calls: &[(&str, Value)]) -> Vec<(Conversation, Arc<AtomicBool>)> {
        let (turn, req) = self.say("go");
        let (_, members) = self.drive(&turn, &req, vec![round("", calls), round("On it.", &[])]);
        turn.finish(false, None);
        members
    }
    fn delivered(&self) -> Option<String> {
        deliver_all(self);
        lock(&self.started).pop()
    }
    fn steps(&self) -> Vec<String> {
        crate::captain_plan::plans(&self.row().messages).pop().unwrap().steps.into_iter().map(|s| s.status).collect()
    }
}

#[test]
fn a_reply_on_a_tool_call_ends_the_turn() {
    let b = bench("ln-reply");
    let (turn, req) = b.say("go");
    let (seen, members) = b.drive(&turn, &req, vec![round("", &[("assign", json!({ "role": "scout", "task": "look", "name": "Bo", "reply": "Bo is on it." }))])]);
    assert_eq!(seen.len(), 1);
    assert_eq!(final_text(&b.row().messages), "Bo is on it.");
    turn.finish(false, None);
    members.into_iter().for_each(|m| drop(b.work(m, vec![])));

    let (turn, req) = b.say("again");
    let calls = [("message_member", json!({ "name": "Bo", "message": "more", "reply": "Going on." })), ("assign", json!({ "role": "nobody" }))];
    let (seen, members) = b.drive(&turn, &req, vec![round("", &calls), round("", &[("suggest_replies", json!({ "replies": ["Ship"], "reply": "All set." }))])]);
    assert_eq!(seen.len(), 2);
    assert!(seen[1].contains("Your reply was not sent"), "{}", seen[1]);
    assert_eq!(final_text(&b.row().messages), "All set.");
    turn.finish(false, None);
    members.into_iter().for_each(|m| drop(b.work(m, vec![])));
}

#[test]
fn a_reply_waits_when_any_call_did_not_work() {
    let b = bench("ln-unsent");
    let (turn, req) = b.say("go");
    let stop = || ("stop_member", json!({ "name": "Nobody" }));
    let close = ("suggest_replies", json!({ "replies": ["Ship"], "reply": "Stopped it." }));
    let (seen, members) = b.drive(&turn, &req, vec![
        round("", &[stop(), close.clone()]),
        round("", &[("assign", json!({ "role": "scout", "task": "look", "name": "Bo", "reply": "Swapped." })), stop()]),
        round("", &[("stop_member", json!({ "name": "Bo" })), close]),
    ]);
    assert_eq!(seen.len(), 3);
    assert!(seen[1].contains("No member is running.") && seen[2].contains("No running member named Nobody."), "{}", seen[2]);
    assert_eq!(seen[2].matches("Your reply was not sent").count(), 2);
    turn.finish(false, None);
    members.into_iter().for_each(|m| drop(b.work(m, vec![])));

    let (turn, _) = b.say("again");
    let well = |name: &str, args: Value| bookkeeping::went_well(name, &turn.scope.call(name, &args.to_string()).unwrap());
    assert!(well("remember", json!({ "note": "Use tabs" })));
    assert!(well("follow_up", json!({ "title": "Check", "prompt": "Look", "when": "in 2h" })));
    assert!(well("show_card", stats()));
    assert!(well("set_plan", json!({ "title": "P", "steps": [{ "text": "a", "status": "todo" }] })));
    assert!(well("suggest_replies", json!({ "replies": ["Ship"] })));
    for name in ["assign", "message_member", "run_macro", "set_plan", "show_card", "suggest_replies", "remember", "forget", "follow_up", "stop_member", "handoff", children::TOOL, children::FINISH] {
        for odd in ["", "busy", "Nothing happened.", "Error: no", "Skipped: stopped."] {
            assert!(!bookkeeping::went_well(name, odd), "{name}: {odd}");
        }
    }
    assert!(!bookkeeping::went_well("assign", "I looked.\nIt went fine.\nMember id: x"));
    assert!(!bookkeeping::went_well("set_plan", "Plan shown: 0 of 1 steps done.\nNo longer in the plan: \"b\"."));
    b.end(turn);
}

#[test]
fn plan_steps_follow_their_member() {
    let b = bench("ln-plan");
    let plan = json!({ "title": "Ship", "steps": [{ "text": "Build", "status": "todo" }, { "text": "Test", "status": "todo", "member": "Tess" }] });
    let members = b.start(&[("set_plan", plan), ("assign", json!({ "role": "builder", "task": "build", "name": "Bo", "step": "build" }))]);
    assert_eq!(b.steps(), ["active", "todo"]);
    members.into_iter().for_each(|m| drop(b.work(m, vec![round("Built the page.\n\nNothing is left.", &[])])));
    let wake = b.delivered().unwrap();
    assert!(wake.contains("already updated your plan"), "{wake}");
    assert_eq!(b.steps(), ["done", "todo"]);
    assert_eq!(db::chain(b.dir(), &b.id).credit, 1);
    let (turn, req) = b.begin_as(&wake, "approve-all");
    let (seen, members) = b.drive(&turn, &req, vec![round("", &[("assign", json!({ "role": "tester", "task": "test", "name": "Tess", "reply": "Testing now." }))])]);
    assert!(seen[0].contains("[The app updated your plan.") && seen[0].contains("- [done] Build (Bo)"), "{}", seen[0]);
    turn.finish(false, None);
    assert_eq!(b.steps(), ["done", "active"]);
    members.into_iter().for_each(|m| drop(b.work(m, vec![round("3 checks passed, 2 failed.", &[])])));
    assert!(!b.delivered().unwrap().contains("already updated"));
    assert_eq!(b.steps(), ["done", "active"]);
}

#[test]
fn clean_final_work_skips_the_wake_up() {
    let b = bench("ln-final");
    let plan = json!({ "title": "Ship", "steps": [{ "text": "Build", "status": "active", "member": "Bo" }] });
    let members = b.start(&[("set_plan", plan), ("assign", json!({ "role": "builder", "task": "build", "name": "Bo", "final": true }))]);
    members.into_iter().for_each(|m| drop(b.work(m, vec![round("", &[("show_card", stats())]), round("Fixed the login bug.", &[])])));
    assert_eq!(b.delivered(), None);
    assert_eq!(b.steps(), ["done"]);
    let rows = b.row().messages;
    assert_eq!(field(rows.last().unwrap(), "content"), QUIET);
    assert!(field(last_prompt(&rows), "content").starts_with(autopilot::HEAD));
    assert_eq!(db::chain(b.dir(), &b.id), Chain::default());
    let (_, log) = db::activity_since(b.dir(), 0).unwrap();
    assert!(log.iter().any(|a| a.notify && a.text == "Bo: Fixed the login bug."), "{log:?}");
    let (turn, req) = b.say("thanks");
    let (seen, _) = b.drive(&turn, &req, vec![round("Welcome.", &[])]);
    assert!(seen[0].contains("Load: 120ms"), "{}", seen[0]);
    turn.finish(false, None);
}

#[test]
fn unclear_final_work_still_wakes_the_captain() {
    let b = bench("ln-unclear");
    let findings = json!({ "kind": "findings", "title": "R", "findings": [{ "title": "Bug", "severity": "high" }] });
    let open = json!({ "title": "Ship", "steps": [{ "text": "Later", "status": "todo" }] });
    let cases = [
        ("builder", None, vec![round("Failed: no access.", &[])]),
        ("builder", None, vec![round("I couldn't finish the form.", &[])]),
        ("reviewer", None, vec![round("", &[("show_card", findings)]), round("Looks good overall.", &[])]),
        ("builder", Some(open), vec![round("Built it.", &[])]),
    ];
    for (role, plan, rounds) in cases {
        let mut calls = vec![("assign", json!({ "role": role, "task": "go", "name": "Bo", "final": true }))];
        calls.extend(plan.map(|p| ("set_plan", p)));
        b.start(&calls).into_iter().for_each(|m| drop(b.work(m, rounds.clone())));
        let wake = b.delivered().expect("should wake");
        assert!(wake.contains("Bo "), "{wake}");
        let (turn, _) = b.begin_as(&wake, "approve-all");
        b.end(turn);
    }
    assert!(verdict::plain_success("tester", "All 12 checks passed, 0 failed."));
    assert!(verdict::plain_success("reviewer", "No problems found. The change is sound."));
    assert!(!verdict::plain_success("tester", "10 passed and 2 failed."));
    assert!(!verdict::plain_success("builder", "Done."));
}

#[test]
fn a_clean_final_macro_skips_the_wake_up() {
    let b = bench("ln-macro");
    let home = b.service.project.to_string_lossy().into_owned();
    let m = crate::captain_macros::read(&json!({ "name": "Ship", "description": "Ships", "project": home, "steps": [{ "type": "shell", "title": "Go", "command": "echo shipped" }] })).unwrap();
    crate::captain_macros::save(b.dir(), m, &b.id).unwrap();
    b.start(&[("run_macro", json!({ "name": "Ship", "final": true, "reply": "Shipping." }))]);
    assert_eq!(final_text(&b.row().messages), "Shipping.");
    for _ in 0..400 {
        if db::has_followup(b.dir(), &b.id) {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(b.delivered(), None);
    assert!(field(last_prompt(&b.row().messages), "content").contains("Macro \"Ship\" finished"));
}

#[test]
fn cards_of_dropped_wake_ups_arrive_later() {
    let b = bench("ln-missed");
    b.start(&[("assign", json!({ "role": "scout", "task": "look", "name": "Bo" }))]).into_iter().for_each(|m| drop(b.work(m, vec![round("", &[("show_card", stats())])])));
    let (turn, _) = b.say("something else");
    assert!(turn.tail().contains("Load: 120ms"), "{}", turn.tail());
    b.end(turn);
    let (turn, _) = b.say("more");
    assert!(!turn.tail().contains("120ms"));
    b.end(turn);
}

#[test]
fn team_size_follows_the_setting() {
    let b = bench("ln-size");
    b.set(json!({ "max_members": 3 }));
    let (turn, _) = b.say("go");
    assert!(turn.brief().contains("Up to 3 member(s)"));
    let ids: Vec<String> = (0..4).map(|i| turn.reserve(&b.assign(json!({ "role": "scout", "task": "look", "name": format!("S{i}") })).id).unwrap().0.id).collect();
    assert!(!captain::is_queued(&b.id, &ids[2]) && captain::is_queued(&b.id, &ids[3]));
    b.set(json!({ "max_members": 40 }));
    assert_eq!(captain::slots(&b.id), 6);
    assert!(captain::take_slot(&b.id, &ids[3]));
    ids.iter().for_each(|id| captain::forget_member(&b.id, id));
    b.end(turn);
}

#[test]
fn reads_run_together_and_keep_their_order() {
    let b = bench("ln-reads");
    std::fs::write(b.service.project.join("a.txt"), "alpha").unwrap();
    std::fs::write(b.service.project.join("b.txt"), "beta").unwrap();
    let reads = || round("", &[("read_file", json!({"path":"a.txt"})), ("read_file", json!({"path":"b.txt"}))]);
    let ordered = |seen: &[String]| {
        let text = &seen[1];
        assert!(text.find("alpha").unwrap() < text.find("beta").unwrap(), "{text}");
    };
    let (turn, req) = b.say("go");
    ordered(&b.drive(&turn, &req, vec![reads()]).0);
    let child = b.assign(json!({ "role": "scout", "task": "look" }));
    ordered(&b.work(turn.reserve(&child.id).unwrap(), vec![reads()]));
    let mut odd = b.assign(json!({ "role": "scout", "task": "look" }));
    odd.instructions = "role:other".into();
    b.service.save_conversation(&odd).unwrap();
    let seen = b.work(turn.reserve(&odd.id).unwrap(), vec![reads()]);
    assert!(seen[1].contains("not available") && !seen[1].contains("alpha"), "{}", seen[1]);
    turn.finish(false, None);
}
