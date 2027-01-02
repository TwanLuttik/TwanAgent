use super::*;

struct Bench {
    _root: tempfile::TempDir,
    service: ProjectService,
    parent: String,
    started: Mutex<Vec<(String, String, String)>>,
    refuse: AtomicBool,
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
    fn start(&self, c: &Captain, _: &Conversation, prompt: &str, permission: &str) -> Result<()> {
        if self.refuse.load(Ordering::Relaxed) {
            return Err(err("no keys"));
        }
        lock(&self.started).push((c.id.clone(), prompt.into(), permission.into()));
        Ok(())
    }
}

fn bench(prefix: &str) -> Bench {
    let root = tempfile::tempdir().unwrap();
    let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
    let parent = format!("cc-{prefix}");
    let row: Conversation = serde_json::from_value(json!({ "id": parent, "title": "Ada", "created_at": "", "updated_at": "", "kind": "captain" })).unwrap();
    service.save_conversation(&row).unwrap();
    Bench { _root: root, service, parent, started: Mutex::default(), refuse: AtomicBool::new(false) }
}

fn args(name: &str) -> String {
    json!({ "name": name, "task": "Fix the login bug.\n\nIt lives in auth.rs.", "wake": true }).to_string()
}

fn offers(turn: &Turn, name: &str) -> bool {
    let mut tools = tool_defs();
    turn.filter(&mut tools);
    tools.iter().any(|t| tool_name(t) == name)
}

fn call(turn: &Turn, name: &str, args: &str) -> String {
    turn.scope.call(name, args).unwrap()
}

fn finish(turn: &Turn, summary: &str) -> String {
    call(turn, FINISH, &json!({ "summary": summary }).to_string())
}

fn spawn(turn: &Turn, name: &str) -> String {
    let out = call(turn, TOOL, &args(name));
    out.strip_prefix(&format!("Started child captain {name}.\nChild id: ")).unwrap_or_else(|| panic!("{out}")).to_string()
}

impl Bench {
    fn dir(&self) -> &Path {
        &self.service.data_dir
    }
    fn get(&self, id: &str) -> Captain {
        db::get(self.dir(), id).unwrap().unwrap()
    }
    fn phase(&self, id: &str) -> String {
        self.get(id).child.unwrap().phase
    }
    fn op(&self, req: Value) -> Result<Value> {
        control(self.dir(), "", &req, &Default::default)
    }
    fn begin(&self, id: &str, prompt: &str, permission: &str) -> Turn {
        let row = self.service.get_conversation(id).unwrap();
        let mut req: TurnRequest = serde_json::from_value(json!({ "conversation_id": id, "prompt": prompt, "model": "m1", "effort": "high",
            "permission": permission, "already_prompted": true })).unwrap();
        crate::captain_runtime::begin(&self.service, &row, &self.service.project.to_string_lossy(), &mut req, true, Arc::default()).unwrap()
    }
    fn push(&self, id: &str, rows: Vec<Value>) {
        let mut row = self.service.get_conversation(id).unwrap();
        row.messages.extend(rows);
        self.service.save_conversation(&row).unwrap();
    }
    /// A turn the user typed.
    fn say(&self, id: &str, prompt: &str, permission: &str) -> Turn {
        self.push(id, vec![json!({ "role": "user", "content": prompt, "author_kind": "user" })]);
        let turn = self.begin(id, prompt, permission);
        let mut row = self.service.get_conversation(id).unwrap();
        if captain::settle_ask(&mut row.messages, prompt) {
            self.service.save_conversation(&row).unwrap();
        }
        turn
    }
    fn end(&self, turn: Turn, text: &str) {
        self.push(&turn.id, vec![json!({ "role": "assistant", "content": text })]);
        turn.finish(false, None);
    }
    fn done(&self, turn: Turn, summary: &str) {
        let out = finish(&turn, summary);
        assert!(out.starts_with("Job marked finished"), "{out}");
        self.end(turn, "All set.");
    }
    /// Run the real turn loop. Returns the last thing the model read in each round.
    fn drive(&self, turn: Turn, prompt: &str, mut script: Vec<(&str, Option<(&str, &str)>)>) -> Vec<String> {
        let req: TurnRequest = serde_json::from_value(json!({ "conversation_id": turn.id, "prompt": prompt, "model": "m1", "effort": "",
            "permission": "ask", "already_prompted": true })).unwrap();
        let ws = crate::tools::LocalWorkspace { root: self.service.project.clone() };
        let mut seen = Vec::new();
        script.reverse();
        crate::turn::run_live_turn_with(&self.service, &req, &ws, &mut |messages, _| {
            seen.push(field(messages.last().unwrap(), "content").to_string());
            let (text, call) = script.pop().expect("asked again");
            Ok(crate::model::Round {
                text: text.into(),
                tool_calls: call.map(|(name, args)| crate::model::ToolCall { id: format!("c{}", seen.len()), name: name.into(), arguments: args.into() }).into_iter().collect(),
                error: None, usage: None, reasoning: String::new(), reasoning_items: Vec::new(), thinking: Vec::new(), content_blocks: Vec::new(),
            })
        }, None, None, None, |_| {}, None).unwrap();
        turn.finish(false, None);
        seen
    }
    fn prompt(&self, id: &str) -> String {
        field(last_prompt(&self.service.get_conversation(id).unwrap().messages), "content").to_string()
    }
    fn ask(&self, turn: Turn) {
        self.push(&turn.id, vec![json!({ "role": "assistant", "content": "",
            "tool_calls": [{ "id": "q1", "name": "ask_user", "arguments": "{\"question\":\"Which one?\"}" }] })]);
        turn.finish(false, None);
    }
    /// Deliver what is queued and begin the turn it starts.
    fn next(&self) -> (String, String, Turn) {
        deliver_all(self);
        let (id, prompt, permission) = lock(&self.started).pop().expect("nothing started");
        let turn = self.begin(&id, &prompt, &permission);
        (id, prompt, turn)
    }
    fn child(&self, name: &str) -> (String, Turn) {
        let turn = self.say(&self.parent, "start one", "ask");
        let id = spawn(&turn, name);
        self.end(turn, "Started.");
        let (who, _, turn) = self.next();
        assert_eq!(who, id);
        (id, turn)
    }
    fn reports(&self) -> Vec<String> {
        db::wakes(self.dir()).unwrap().into_iter().filter(|w| w.captain_id == self.parent).map(|w| w.prompt).collect()
    }
    fn alerts(&self, id: &str) -> Vec<(String, String)> {
        db::activity_since(self.dir(), 0).unwrap().1.into_iter().filter(|a| a.captain_id == id).map(|a| (a.kind, a.text)).collect()
    }
    fn member(&self, turn: &Turn, id: &str) -> (Conversation, Arc<AtomicBool>) {
        match captain::start_teammate(&self.service, id, "scout", "look", "Bo").unwrap() {
            captain::Started::Conversation(child) => turn.reserve(&child.id).unwrap(),
            captain::Started::Busy => panic!("busy"),
        }
    }
}

#[test]
fn a_child_is_a_captain_of_its_own_with_the_parents_setup() {
    let b = bench("make");
    let mut row = b.service.get_conversation(&b.parent).unwrap();
    row.provider_account = Some("work".into());
    row.context_window = Some(5000);
    b.service.save_conversation(&row).unwrap();
    b.op(json!({ "op": "save", "id": b.parent, "name": "Ada", "avatar": "fox", "color": "red", "seed": 5,
        "settings": { "job": "Everything", "skills": ["s"], "connectors": ["c"], "rules": { "edits": "deny" }, "max_followups": 3, "offset": 60 } })).unwrap();
    let turn = b.say(&b.parent, "start one", "ask");
    assert!(offers(&turn, TOOL) && offers(&turn, "handoff") && !offers(&turn, FINISH));
    assert!(finish(&turn, "x").starts_with("Error"));
    assert!(turn.brief().contains("create_child_captain"));
    assert!(call(&turn, TOOL, r#"{"name":"x"}"#).starts_with("Error"));
    let id = spawn(&turn, "Login");
    assert!(call(&turn, TOOL, &args("login")).contains("already have"));

    let row = b.service.get_conversation(&id).unwrap();
    assert_eq!((row.kind.as_str(), row.title.as_str(), row.parent_id.as_deref()), ("captain", "Login", None));
    assert_eq!((row.model.as_deref(), row.effort.as_deref(), row.provider_account.as_deref()), (Some("m1"), Some("high"), Some("work")));
    assert_eq!((row.context_window, row.permission.as_deref()), (Some(5000), Some("ask")));
    let (kid, top) = (b.get(&id), b.get(&b.parent));
    assert_eq!((kid.home.as_str(), kid.avatar.as_str(), kid.color.as_str()), (top.home.as_str(), "fox", "red"));
    assert!(kid.seed > 0);
    assert!(kid.settings.job.starts_with("Fix the login bug."));
    assert_eq!(db::Settings { job: top.settings.job.clone(), ..kid.settings.clone() }, top.settings);

    let listed = b.op(json!({ "op": "list" })).unwrap();
    assert!(listed["features"].as_array().unwrap().contains(&json!("child_captains")));
    let find = |who: &str| listed["captains"].as_array().unwrap().iter().find(|c| c["id"] == who).unwrap().clone();
    assert_eq!(find(&id)["child"], json!({ "parent_captain_id": b.parent, "phase": "active", "summary": "" }));
    assert!(find(&b.parent).get("child").is_none());

    // Stopping the parent leaves the child alone.
    stop_all(b.dir(), &b.parent);
    turn.finish(true, None);
    let (_, prompt, kid_turn) = b.next();
    assert!(prompt.starts_with("[Child captain started by Ada, not a new message from the user."), "{prompt}");
    assert!(prompt.ends_with("]\n\nFix the login bug.\n\nIt lives in auth.rs."));
    let first = b.service.get_conversation(&id).unwrap().messages[0].clone();
    assert_eq!((field(&first, "author_kind"), field(&first, "author_id"), field(&first, "author_name")), ("child_start", b.parent.as_str(), "Ada"));
    assert!(crate::captain_context::is_channel(std::slice::from_ref(&first)));
    assert!(plan::kept(&[first], true).contains("word for word:\nFix the login bug."));
    assert!(kid_turn.brief().contains("You are a child captain of Ada") && kid_turn.brief().contains("call finish_job") && kid_turn.brief().contains("sent once to Ada"));
    assert!(prompt.contains("finish_job") && offers(&kid_turn, FINISH));
    assert_eq!(db::chain(b.dir(), &id).origin, "user");
    assert_eq!(call(&kid_turn, "set_job", r#"{"job":"Login"}"#), "Job saved.");

    let turn = b.say(&b.parent, "how is it", "ask");
    assert!(turn.tail().contains(&format!("- Login ({id}): active")));
    turn.finish(false, None);
}

impl Bench {
    fn quiet_child(&self, name: &str) -> (String, Turn) {
        let turn = self.say(&self.parent, "start one", "ask");
        let out = call(&turn, TOOL, &json!({ "name": name, "task": "Fix the login bug.\n\nIt lives in auth.rs." }).to_string());
        let id = out.rsplit(' ').next().unwrap().to_string();
        self.end(turn, "Started.");
        let (who, _, turn) = self.next();
        assert_eq!(who, id);
        (id, turn)
    }
}

#[test]
fn a_clean_child_is_recorded_without_waking_its_parent() {
    let b = bench("quiet");
    b.op(json!({ "op": "save", "id": b.parent, "name": "Ada", "settings": { "job": "Everything\n\nIn detail." } })).unwrap();
    let (id, kid) = b.quiet_child("Login");
    assert_eq!(b.get(&id).settings.job, "Fix the login bug.");
    assert!(kid.brief().contains("Your job: Fix the login bug.") && !kid.brief().contains("auth.rs"));
    let args = r#"{"summary":"Fixed the login bug, but kept the old form.","status":"done","reply":"Login works."}"#;
    let seen = b.drive(kid, &b.prompt(&id), vec![("", Some((FINISH, args)))]);
    assert_eq!(seen.len(), 1);
    assert_eq!(field(b.service.get_conversation(&id).unwrap().messages.last().unwrap(), "content"), "Login works.");
    assert_eq!((b.phase(&id).as_str(), b.get(&id).settings.job.as_str()), ("done", ""));
    let before = db::chain(b.dir(), &b.parent).wakeups;
    deliver_all(&b);
    assert!(lock(&b.started).is_empty() && b.reports().is_empty());
    assert_eq!(db::chain(b.dir(), &b.parent).wakeups, before);
    let said = b.prompt(&b.parent);
    assert!(said.starts_with(autopilot::HEAD) && said.contains(&format!("Login finished as your child captain ({id}): Fixed")), "{said}");
    assert!(b.alerts(&b.parent).iter().any(|a| a.1.starts_with("Login: Fixed")));
    let kid = b.say(&id, "thanks", "ask");
    assert!(!kid.brief().contains("Fix the login bug."));
    b.end(kid, "Welcome.");
    let turn = b.say(&b.parent, "hi", "ask");
    assert!(turn.brief().contains("Your standing job, set by the user:\nEverything\n\nIn detail."));
    b.end(turn, "hi");

    // A job the user gave the child stays.
    let (id, kid) = b.quiet_child("Mine");
    call(&kid, "set_job", r#"{"job":"Watch auth from now on"}"#);
    b.done(kid, "Fixed login.");
    assert_eq!(b.get(&id).settings.job, "Watch auth from now on");
}

#[test]
fn an_open_plan_wakes_the_parent_of_a_clean_child() {
    let b = bench("planned");
    let turn = b.say(&b.parent, "start one", "ask");
    let out = call(&turn, TOOL, &json!({ "name": "Login", "task": "Fix the login bug." }).to_string());
    let id = out.rsplit(' ').next().unwrap().to_string();
    b.push(&b.parent, vec![
        json!({ "role": "assistant", "content": "", "tool_calls": [
            { "id": "p", "name": "set_plan", "arguments": r#"{"title":"Ship","steps":[{"text":"Fix login","status":"active"},{"text":"Release","status":"todo"}]}"# },
            { "id": "k", "name": TOOL, "arguments": "{}" }] }),
        json!({ "role": "tool", "tool_call_id": "p", "content": "Plan shown" }),
        json!({ "role": "tool", "tool_call_id": "k", "content": out }),
    ]);
    b.end(turn, "Started.");
    let (who, _, kid) = b.next();
    assert_eq!(who, id);
    // The user wrote in between, which doesn't end that plan.
    let side = b.say(&b.parent, "thanks", "ask");
    b.end(side, "Welcome.");
    b.done(kid, "Fixed login.");
    let (who, prompt, turn) = b.next();
    assert_eq!(who, b.parent);
    assert!(prompt.contains("Fixed login."), "{prompt}");
    b.end(turn, "Noted.");
}

#[test]
fn the_full_brief_follows_a_fold_made_in_the_same_turn() {
    let b = bench("folded");
    let (id, kid) = b.quiet_child("Login");
    b.end(kid, "Working on it.");
    let kid = b.say(&id, "go on", "ask");
    let rows = b.service.get_conversation(&id).unwrap().messages;
    assert!(!kid.scope.tail(&rows, 0, "m1")[0].1.contains("auth.rs"));
    assert!(kid.scope.tail(&rows, rows.len() as u64, "m1")[0].1.contains("auth.rs"));
    b.end(kid, "Ok.");
}

#[test]
fn doubtful_children_wake_their_parent() {
    let b = bench("doubt");
    for (i, (summary, status)) in [("Fixed login.", "partial"), ("Fixed login.", "blocked"), ("Fixed login.", "failed"), ("Fixed login. Keep the old form?", "done"), ("Fixed login. 2 tests failed.", "done"), ("Built the form, but saving is manual.", "")].into_iter().enumerate() {
        let (_, kid) = b.quiet_child(&format!("Kid {i}"));
        call(&kid, FINISH, &json!({ "summary": summary, "status": status }).to_string());
        b.end(kid, "All set.");
        let (who, prompt, turn) = b.next();
        assert_eq!(who, b.parent);
        assert!(prompt.contains(summary) && prompt.contains("Note from the app"), "{prompt}");
        b.end(turn, "Noted.");
    }
}

#[test]
fn a_failed_creation_leaves_nothing_behind() {
    let b = bench("undo");
    let turn = b.say(&b.parent, "go", "ask");
    db::with(b.dir(), |conn| Ok(conn.execute_batch("CREATE TRIGGER no_wakes BEFORE INSERT ON captain_wakes BEGIN SELECT RAISE(ABORT, 'full'); END;")?)).unwrap();
    assert!(call(&turn, TOOL, &args("Login")).starts_with("Error"));
    assert_eq!(db::list(b.dir()).unwrap().len(), 1);
    assert_eq!(b.service.list_conversations().unwrap().len(), 1);
    let left: i64 = db::with(b.dir(), |conn| Ok(conn.query_row("SELECT COUNT(*) FROM captain_children", [], |r| r.get(0))?)).unwrap();
    assert_eq!(left, 0);
}

#[test]
fn only_a_top_level_captain_the_user_asked_starts_children() {
    let b = bench("guard");
    let refused = |turn: &Turn, why: &str| {
        // A top-level captain keeps the same tool list on every turn.
        assert_eq!(offers(turn, TOOL), b.get(&turn.id).child.is_none());
        let out = call(turn, TOOL, &args("Nope"));
        assert!(out.starts_with("Error") && out.contains(why), "{out}");
    };
    let turn = b.say(&b.parent, "look", "read-only");
    refused(&turn, "read-only");
    turn.finish(false, None);

    let turn = b.say(&b.parent, "go", "ask");
    queue_followup(b.dir(), &b.parent, "Bo", "Bo has finished.", false);
    b.end(turn, "On it");
    let (_, _, turn) = b.next();
    assert_eq!(db::chain(b.dir(), &b.parent).origin, "user");
    refused(&turn, "user started");
    b.end(turn, "ok");

    let turn = b.say(&b.parent, "go", "ask");
    db::set_chain(b.dir(), &b.parent, &Chain { origin: "routine".into(), ..Chain::default() }).unwrap();
    assert!(call(&turn, TOOL, &args("Nope")).contains("user started"));
    turn.finish(false, None);

    let (id, kid) = b.child("Login");
    refused(&kid, "can't start child captains");
    assert!(!offers(&kid, "handoff"));
    assert!(call(&kid, "handoff", r#"{"captain":"Ada","message":"x"}"#).contains("child captains"));
    assert!(!kid.brief().contains("Other captains"));
    b.member(&kid, &id);
    b.end(kid, "Working");
    let kid = b.say(&id, "hello", "ask");
    refused(&kid, "can't start child captains");
    assert!(peers(b.dir(), "someone").iter().all(|c| c.id != id));
    let turn = b.say(&b.parent, "go", "ask");
    assert!(call(&turn, "handoff", r#"{"captain":"Login","message":"x"}"#).starts_with("Error"));
    assert!(!allowed("builder", TOOL) && !allowed("builder", FINISH));
    captain::stop_members(&id);
}

#[test]
fn open_children_are_capped() {
    let b = bench("cap");
    let turn = b.say(&b.parent, "go", "ask");
    let ids: Vec<String> = (0..MAX_OPEN).map(|i| spawn(&turn, &format!("Kid {i}"))).collect();
    assert!(call(&turn, TOOL, &args("More")).contains("close one"));
    b.op(json!({ "op": "child_close", "id": ids[0] })).unwrap();
    spawn(&turn, "Kid 0");
}

#[test]
fn a_child_never_exceeds_its_parents_permission() {
    let b = bench("perm");
    let turn = b.say(&b.parent, "go", "ask");
    let id = spawn(&turn, "Login");
    b.end(turn, "ok");
    let mut kid = b.get(&id);
    assert_eq!(kid.settings.last_permission, "ask");
    assert_eq!(db::wakes(b.dir()).unwrap()[0].cap, "ask");
    kid.settings.last_permission = "approve-all".into();
    db::save(b.dir(), &kid).unwrap();
    deliver_all(&b);
    let (_, prompt, permission) = lock(&b.started).pop().unwrap();
    assert_eq!(permission, "ask");
    assert_eq!(db::chain(b.dir(), &id).cap, "ask");
    let kid = b.begin(&id, &prompt, "approve-all");
    assert_eq!(kid.permission(), "ask");
    let (member, _) = b.member(&kid, &id);
    assert_eq!(member.permission.as_deref(), Some("ask"));
    captain::forget_member(&id, &member.id);

    // A retry keeps the cap and the reach.
    kid.finish(false, Some("boom".into()));
    assert_eq!(b.phase(&id), "paused");
    b.op(json!({ "op": "retry", "id": id, "prompt": prompt })).unwrap();
    let (_, again, kid) = b.next();
    assert!(again.starts_with("[Retry requested by the user.") && again.ends_with("It lives in auth.rs."), "{again}");
    assert_eq!((kid.permission(), b.phase(&id).as_str()), ("ask", "active"));
    assert_eq!(db::chain(b.dir(), &id).origin, "user");
    assert!(again.contains("finish_job"));
    b.done(kid, "Fixed.");
    assert_eq!(b.reports().len(), 1);

    // Even with the chain gone, the first turn stays capped.
    let turn = b.say(&b.parent, "again", "ask");
    let other = spawn(&turn, "Other");
    b.end(turn, "ok");
    deliver_all(&b);
    let prompt = lock(&b.started).iter().find(|s| s.0 == other).unwrap().1.clone();
    db::set_chain(b.dir(), &other, &Chain::default()).unwrap();
    assert_eq!(b.begin(&other, &prompt, "approve-all").permission(), "ask");
}

#[test]
fn a_child_reports_once() {
    let b = bench("once");
    let (id, kid) = b.child("Login");
    let (member, _) = b.member(&kid, &id);
    assert!(finish(&kid, "Early").contains("still working"));
    b.end(kid, "Bo is looking.");
    assert_eq!(b.phase(&id), "active");
    captain::forget_member(&id, &member.id);
    captain::post_channel(&b.service, &id, "Bo", &member.id, "Found it.").unwrap();
    member_finished(&b.service, &id, &member.id, "Bo", "Found it.");
    assert!(b.reports().is_empty());
    let (_, prompt, kid) = b.next();
    assert!(prompt.contains("call finish_job with a short summary for your parent"));
    assert!(finish(&kid, " ").contains("summary is required"));
    b.done(kid, "Login works again.");
    let want = format!("Login finished as your child captain ({id}): Login works again.");
    assert_eq!(b.reports(), [want.clone()]);
    let link = b.get(&id).child.unwrap();
    assert_eq!((link.phase.as_str(), link.summary.as_str()), ("done", "Login works again."));
    assert!(!b.service.get_conversation(&b.parent).unwrap().messages.iter().any(|m| field(m, "content").contains("Found it")));

    // The report survives a message to the parent.
    let turn = b.say(&b.parent, "hi", "ask");
    b.end(turn, "hi");
    assert_eq!(b.reports(), [want]);
    let (_, _, turn) = b.next();
    b.end(turn, "Login is done.");

    let kid = b.say(&id, "thanks", "ask");
    assert!(kid.brief().contains("ordinary chat"));
    assert!(!offers(&kid, FINISH) && finish(&kid, "Again").starts_with("Error"));
    b.end(kid, "Welcome.");
    assert!(b.reports().is_empty());
    assert_eq!(b.phase(&id), "done");
    assert!(!db::finish_child(b.dir(), &id, "again", None).unwrap());

    let (long, kid) = b.child("Long");
    b.done(kid, &"x".repeat(5000));
    assert!(b.get(&long).child.unwrap().summary.chars().count() <= SUMMARY_CHARS + 1);
}

#[test]
fn a_first_turn_question_alerts_and_the_answer_continues_the_job() {
    let b = bench("ask");
    let (id, kid) = b.child("Login");
    b.ask(kid);
    assert_eq!(b.phase(&id), "active");
    assert_eq!(b.alerts(&id), [("needs_you".to_string(), "Which one?".to_string())]);
    db::reset_live(b.dir()).unwrap();
    recover(b.dir());
    assert_eq!(b.phase(&id), "active");
    let kid = b.say(&id, "The first", "ask");
    assert!(db::chain(b.dir(), &id).source.is_empty());
    b.done(kid, "Took the first.");
    assert_eq!(b.reports().len(), 1);

    let (id, kid) = b.child("Broken");
    kid.finish(false, Some("boom".into()));
    assert_eq!(b.phase(&id), "paused");
    assert_eq!(b.alerts(&id)[0].0, "error");
}

#[test]
fn interruptions_pause_and_talking_resumes() {
    let b = bench("pause");
    let (id, kid) = b.child("Login");
    // Replaced by a newer message.
    kid.finish(true, None);
    assert_eq!(b.phase(&id), "active");
    let kid = b.say(&id, "wait", "ask");
    stop_all(b.dir(), &id);
    kid.finish(true, None);
    assert_eq!(b.phase(&id), "paused");

    let kid = b.say(&id, "go on", "ask");
    assert_eq!(b.phase(&id), "active");
    b.push(&id, plan::tests::plan("p1", &[("Build", "active", "")]));
    b.end(kid, "Stuck.");
    assert_eq!(b.phase(&id), "paused");

    let kid = b.say(&id, "go on", "ask");
    b.push(&id, plan::tests::plan("p2", &[("Build", "done", "")]));
    db::set_chain(b.dir(), &id, &Chain { origin: "user".into(), wakeups: 99, ..Chain::default() }).unwrap();
    let (member, _) = b.member(&kid, &id);
    b.end(kid, "On it");
    captain::forget_member(&id, &member.id);
    member_finished(&b.service, &id, &member.id, "Bo", "ok");
    assert_eq!(b.phase(&id), "paused");

    let kid = b.say(&id, "go on", "ask");
    drop(kid);
    db::reset_live(b.dir()).unwrap();
    recover(b.dir());
    assert_eq!(b.phase(&id), "paused");
    assert!(b.reports().is_empty());

    // A scheduled follow-up holds the job open, across a restart too.
    let kid = b.say(&id, "check later", "approve-all");
    assert!(call(&kid, "follow_up", r#"{"title":"CI","prompt":"Check CI","when":"in 1h"}"#).starts_with("Follow-up"));
    assert!(finish(&kid, "Early").contains("still scheduled"));
    b.end(kid, "I'll check later.");
    db::reset_live(b.dir()).unwrap();
    recover(b.dir());
    assert_eq!(b.phase(&id), "active");
    routines::claim_due(b.dir(), db::now_ms() + 2 * 3_600_000).unwrap();
    let (_, _, kid) = b.next();
    b.done(kid, "CI is green.");
    assert_eq!(b.phase(&id), "done");
    assert_eq!(b.reports().len(), 1);
}

#[test]
fn a_child_that_cannot_start_is_paused() {
    let b = bench("nostart");
    let turn = b.say(&b.parent, "go", "ask");
    let id = spawn(&turn, "One");
    b.end(turn, "ok");
    recover(b.dir());
    assert_eq!(b.phase(&id), "active");
    b.refuse.store(true, Ordering::Relaxed);
    deliver_all(&b);
    assert_eq!(b.phase(&id), "paused");
    assert_eq!(b.alerts(&id)[0].0, "error");

    b.refuse.store(false, Ordering::Relaxed);
    let turn = b.say(&b.parent, "go", "ask");
    let (two, three) = (spawn(&turn, "Two"), spawn(&turn, "Three"));
    b.end(turn, "ok");
    stop_all(b.dir(), &two);
    deliver_all(&b);
    assert_eq!(lock(&b.started).len(), 1);
    lost_turn(b.dir(), &three);
    assert_eq!((b.phase(&two).as_str(), b.phase(&three).as_str()), ("paused", "paused"));
}

#[test]
fn closing_stops_the_team_and_reopening_restores() {
    let b = bench("close");
    let (id, kid) = b.child("Login");
    let (_, cancel) = b.member(&kid, &id);
    assert_eq!(b.op(json!({ "op": "child_close", "id": id })).unwrap(), json!({ "ok": true }));
    assert_eq!(db::take_stops(b.dir()), [(id.clone(), String::new())]);
    halt(&b, b.dir(), &id);
    assert!(cancel.load(Ordering::Relaxed));
    kid.finish(false, None);
    assert_eq!(b.phase(&id), "closed");
    assert!(b.reports().is_empty());
    assert_eq!(b.op(json!({ "op": "child_reopen", "id": id })).unwrap(), json!({ "ok": true }));
    assert_eq!(b.phase(&id), "paused");

    let kid = b.say(&id, "finish", "ask");
    b.done(kid, "Done now.");
    b.op(json!({ "op": "child_close", "id": id })).unwrap();
    b.op(json!({ "op": "child_reopen", "id": id })).unwrap();
    assert_eq!(b.phase(&id), "done");
    assert!(b.op(json!({ "op": "child_close", "id": b.parent })).is_err());
}

#[test]
fn only_finish_job_completes_the_job() {
    let b = bench("explicit");
    let (id, kid) = b.child("Login");
    stop_all(b.dir(), &id);
    kid.finish(true, None);
    assert!(b.alerts(&id).is_empty());

    // A side question after a stop is nudged once, then pauses again without an alert.
    let kid = b.say(&id, "what is this about?", "ask");
    let seen = b.drive(kid, "what is this about?", vec![("The login bug.", None), (QUIET, None)]);
    assert!(seen[1].contains("call finish_job"), "{seen:?}");
    assert_eq!(b.phase(&id), "paused");
    assert!(b.reports().is_empty() && b.alerts(&id).is_empty());

    let kid = b.say(&id, "wrap up", "ask");
    b.drive(kid, "wrap up", vec![("It works.", None), ("", Some((FINISH, r#"{"summary":"Fixed login."}"#))), ("", None)]);
    assert_eq!(b.phase(&id), "done");
    assert_eq!(field(b.service.get_conversation(&id).unwrap().messages.last().unwrap(), "content"), "It works.");
    assert!(b.reports()[0].ends_with(": Fixed login."));
}

#[test]
fn a_child_waits_for_the_user_to_pick_review_findings() {
    let b = bench("review");
    let (id, kid) = b.child("Login");
    let captain::Started::Conversation(rev) = captain::start_teammate(&b.service, &id, "reviewer", "check", "Rev").unwrap() else { panic!("busy") };
    let card = json!({ "kind": "findings", "title": "Review", "findings": [{ "title": "Leak", "severity": "high" }] });
    b.push(&rev.id, plan::tests::call("k1", "show_card", card, "Card shown."));
    b.push(&rev.id, vec![json!({ "role": "assistant", "content": "One leak." })]);
    captain::post_channel(&b.service, &id, "Rev", &rev.id, "One leak.").unwrap();
    queue_followup(b.dir(), &id, "Rev", "Rev has finished.", false);
    b.end(kid, "Reviewing.");
    let (_, prompt, kid) = b.next();
    assert!(kid.tail().contains("you may call finish_job"), "{}", kid.tail());
    let seen = b.drive(kid, &prompt, vec![("Pick what to fix.", None)]);
    assert_eq!(seen.len(), 1);
    assert_eq!(b.phase(&id), "paused");
    assert!(b.alerts(&id)[0].1.contains("review findings"), "{:?}", b.alerts(&id));
}

#[test]
fn a_job_that_stalls_unwatched_tells_the_user() {
    let b = bench("stall");
    let told = |id: &str, why: &str| {
        assert_eq!(b.phase(id), "paused");
        let alerts = b.alerts(id);
        assert_eq!(alerts.len(), 1, "{alerts:?}");
        assert!(alerts[0].0 == "update" && alerts[0].1.starts_with("Paused: ") && alerts[0].1.contains(why), "{alerts:?}");
    };
    let (id, kid) = b.child("Idle");
    b.end(kid, "Hmm.");
    told(&id, "before finishing");

    let (id, kid) = b.child("Planned");
    let open = r#"{"title":"Ship","steps":[{"text":"Build","status":"active"}]}"#;
    let seen = b.drive(kid, &b.prompt(&id), vec![("", Some(("set_plan", open))), ("Stuck.", None), (QUIET, None)]);
    assert!(seen[2].contains("- [active] Build") && seen[2].contains("finish_job"), "{seen:?}");
    told(&id, "is unfinished");

    let limit = Chain { wakeups: 99, ..chain(&b.parent, "ask") };
    let (id, kid) = b.child("Capped");
    db::set_chain(b.dir(), &id, &limit).unwrap();
    assert!(call(&kid, "assign", r#"{"role":"scout","task":"x"}"#).contains("limit"));
    b.end(kid, "Out of steps.");
    told(&id, plan::LIMIT_NOTE);

    let (id, kid) = b.child("Member");
    db::set_chain(b.dir(), &id, &limit).unwrap();
    let (member, _) = b.member(&kid, &id);
    b.end(kid, "On it");
    captain::forget_member(&id, &member.id);
    db::drop_member(b.dir(), &member.id);
    member_finished(&b.service, &id, &member.id, "Bo", "ok");
    told(&id, plan::LIMIT_NOTE);

    let (id, kid) = b.child("Later");
    assert!(call(&kid, "follow_up", r#"{"title":"CI","prompt":"Check CI","when":"in 1h"}"#).starts_with("Follow-up"));
    b.end(kid, "Later.");
    routines::claim_due(b.dir(), db::now_ms() + 2 * 3_600_000).unwrap();
    let (_, _, kid) = b.next();
    b.end(kid, "Still red.");
    told(&id, "before finishing");
    assert!(b.reports().is_empty());
}

#[test]
fn a_zero_limit_does_not_starve_a_childs_job() {
    let b = bench("zero");
    b.op(json!({ "op": "save", "id": b.parent, "name": "Ada", "settings": { "max_followups": 0 } })).unwrap();
    let (id, kid) = b.child("Login");
    let mut owner = b.get(&id);
    assert_eq!((b.get(&b.parent).followups(), owner.followups(), owner.budget(&Chain::default())), (0, 4, 4));
    assert!(!kid.brief().contains("Members post their own reports"));
    member_finished(&b.service, &id, "m", "Bo", "ok");
    assert!(db::has_followup(b.dir(), &id));
    owner.settings.max_followups = Some(2);
    assert_eq!(owner.budget(&Chain { credit: 3, ..Chain::default() }), 2);
    owner.settings.max_followups = Some(0);
    owner.child.as_mut().unwrap().phase = DONE.into();
    assert_eq!(owner.followups(), 0);
}

#[test]
fn writing_to_a_closed_child_reopens_it() {
    let b = bench("closed");
    let (id, kid) = b.child("Login");
    b.end(kid, "Hmm.");
    let close = || b.op(json!({ "op": "child_close", "id": id })).unwrap();
    close();
    let kid = b.say(&id, "carry on", "ask");
    assert_eq!(b.phase(&id), "active");
    assert!(offers(&kid, FINISH));
    b.done(kid, "Fixed.");
    close();
    let kid = b.say(&id, "thanks", "ask");
    assert_eq!(b.phase(&id), "done");
    assert!(!offers(&kid, FINISH));
}

#[test]
fn turning_off_an_awaited_follow_up_pauses_the_job() {
    let b = bench("off");
    let (id, kid) = b.child("Login");
    call(&kid, "follow_up", r#"{"title":"CI","prompt":"Check CI","when":"in 1h"}"#);
    let mut row = db::routines(b.dir(), &id).unwrap().pop().unwrap();
    let save = |row: &Routine| b.op(json!({ "op": "routine_save", "id": id, "routine": row })).unwrap();
    save(&row);
    b.end(kid, "Later.");
    save(&row);
    assert_eq!(b.phase(&id), "active");
    row.enabled = false;
    save(&row);
    assert_eq!(b.phase(&id), "paused");
}

#[test]
fn saving_keeps_the_link_and_deleting_drops_only_its_own() {
    let b = bench("save");
    let (id, kid) = b.child("Login");
    b.done(kid, "Fixed.");
    let link = b.get(&id).child;
    let saved = b.op(json!({ "op": "save", "id": id, "name": "Auth", "settings": { "job": "New" }, "child": null })).unwrap();
    assert_eq!(saved["captain"]["child"], serde_json::to_value(&link).unwrap());
    db::save(b.dir(), &Captain { child: None, ..b.get(&id) }).unwrap();
    assert_eq!(b.get(&id).child, link);
    b.op(json!({ "op": "save", "id": b.parent, "child": { "parent_captain_id": id, "phase": "done" } })).unwrap();
    assert!(b.get(&b.parent).child.is_none());

    let bundle = b.op(json!({ "op": "export", "id": id })).unwrap();
    crate::captain_runtime::adopt(b.dir(), "/elsewhere", &id, bundle).unwrap();
    assert_eq!(b.get(&id).child, link);

    b.op(json!({ "op": "delete", "id": b.parent })).unwrap();
    assert_eq!(b.get(&id).child, link);
    b.op(json!({ "op": "delete", "id": id })).unwrap();
    db::ensure(b.dir(), &id, "Again", "").unwrap();
    assert!(b.get(&id).child.is_none());
}
