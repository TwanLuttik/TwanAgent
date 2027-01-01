use super::*;

struct Bench {
    _root: tempfile::TempDir,
    service: ProjectService,
    id: String,
    home: String,
    started: Mutex<Vec<String>>,
    members: Mutex<Vec<Conversation>>,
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
    fn start_member(&self, _: &Captain, _: &Conversation, _: ProjectService, child: Conversation, _: Arc<AtomicBool>) -> Result<()> {
        captain::forget_member(&self.id, &child.id);
        lock(&self.members).push(child);
        Ok(())
    }
}

fn bench(id: &str) -> Bench {
    let root = tempfile::tempdir().unwrap();
    let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
    let row: Conversation = serde_json::from_value(json!({ "id": id, "title": "Ada", "created_at": "", "updated_at": "", "kind": "captain" })).unwrap();
    service.save_conversation(&row).unwrap();
    let home = service.project.to_string_lossy().into_owned();
    Bench { _root: root, service, id: id.into(), home, started: Mutex::default(), members: Mutex::default() }
}

fn until<T>(mut f: impl FnMut() -> Option<T>) -> T {
    for _ in 0..400 {
        if let Some(v) = f() {
            return v;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out");
}

impl Bench {
    fn dir(&self) -> &Path {
        &self.service.data_dir
    }
    fn make(&self, name: &str, steps: Value) -> engine::Macro {
        let m = engine::read(&json!({ "name": name, "description": "When shipping", "project": self.home, "params": [{ "name": "v", "default": "1" }], "steps": steps })).unwrap();
        engine::save(self.dir(), m, &self.id).unwrap()
    }
    fn push(&self, rows: Vec<Value>) {
        let mut row = self.service.get_conversation(&self.id).unwrap();
        row.messages.extend(rows);
        self.service.save_conversation(&row).unwrap();
    }
    fn begin(&self, prompt: &str, permission: &str) -> Turn {
        let row = self.service.get_conversation(&self.id).unwrap();
        let mut req: TurnRequest = serde_json::from_value(json!({ "conversation_id": self.id, "prompt": prompt, "model": "m", "effort": "", "permission": permission, "already_prompted": true })).unwrap();
        begin(&self.service, &row, &self.home, &mut req, true, Arc::default()).unwrap()
    }
    fn say(&self, prompt: &str) -> Turn {
        self.push(vec![json!({ "role": "user", "content": prompt })]);
        self.begin(prompt, "ask")
    }
    fn end(&self, turn: Turn) {
        self.push(vec![json!({ "role": "assistant", "content": "Ok." })]);
        turn.finish(false, None);
    }
    fn next(&self) -> (String, Turn) {
        until(|| db::has_followup(self.dir(), &self.id).then_some(()));
        deliver_all(self);
        let prompt = lock(&self.started).pop().expect("nothing started");
        let turn = self.begin(&prompt, "ask");
        (prompt, turn)
    }
    fn rules(&self, f: impl FnOnce(&mut db::Settings)) {
        let mut owner = db::ensure(self.dir(), &self.id, "Ada", &self.home).unwrap();
        f(&mut owner.settings);
        db::save(self.dir(), &owner).unwrap();
    }
    fn op(&self, req: Value) -> Result<Value> {
        act(Some(self), self.dir(), &self.home, field(&req, "op"), &req)
    }
}

fn call(turn: &Turn, name: &str, args: Value) -> String {
    turn.scope.call(name, &args.to_string()).unwrap()
}

fn run_id(out: &str) -> String {
    out.rsplit_once("Macro run id: ").unwrap_or_else(|| panic!("{out}")).1.to_string()
}

fn offers(turn: &Turn, name: &str) -> bool {
    let mut tools = super::super::tool_defs();
    turn.filter(&mut tools);
    tools.iter().any(|t| tool_name(t) == name)
}

#[test]
fn proposals_wait_for_the_user_and_need_their_turn() {
    let b = bench("mx-propose");
    let turn = b.say("make a macro");
    assert!(offers(&turn, PROPOSE) && !offers(&turn, RUN));
    assert!(!allowed("builder", RUN) && !allowed("builder", PROPOSE));
    let draft = json!({ "name": "Ship", "description": "When shipping", "steps": [{ "type": "shell", "title": "Push", "command": "git push origin main" }] });
    let out = call(&turn, PROPOSE, draft.clone());
    let pid = out.rsplit_once("Macro proposal id: ").unwrap().1.to_string();
    assert!(db::macros(b.dir(), "").unwrap().is_empty());
    let listed = control(b.dir(), &b.home, &json!({ "op": "macro_list", "id": b.id })).unwrap();
    assert_eq!(listed["proposals"][0]["permissions"], json!(["Shell", "Push"]));
    let saved = super::super::control(b.dir(), &b.home, &json!({ "op": "macro_accept", "proposal_id": pid }), &Default::default).unwrap();
    assert_eq!(saved["macro"]["created_by"], b.id.as_str());
    assert!(call(&turn, PROPOSE, json!({ "name": "Ship it", "replaces": "Ship" })).starts_with("Proposed"));
    b.end(turn);

    let turn = b.say("again");
    assert!(turn.brief().contains("Ship: When shipping") && turn.brief().contains("use run_macro instead of assign"));
    assert!(offers(&turn, RUN));
    for origin in ["routine", "handoff"] {
        db::set_chain(b.dir(), &b.id, &Chain { origin: origin.into(), ..Chain::default() }).unwrap();
        assert!(offers(&turn, PROPOSE), "the tool list stays the same");
        assert!(call(&turn, PROPOSE, json!({ "name": "Other", "description": "x", "steps": draft["steps"] })).starts_with("Error"));
    }
}

#[test]
fn each_step_is_judged_like_a_builder() {
    let steps = json!([{ "type": "shell", "title": "A", "command": "git {sub} origin main" }, { "type": "commit", "title": "B", "message": "x" },
        { "type": "edit", "title": "C", "edits": [{ "path": "a", "find": "a", "replace": "b" }] }, { "type": "script", "title": "D", "path": "go.sh" }]);
    let judge = |rules: Rules, permission: &str, extra: Value| {
        let mut args = json!({ "name": "M", "steps": steps, "vars": { "sub": "push" } });
        for (k, v) in extra.as_object().unwrap() {
            args[k] = v.clone();
        }
        decide(&rules, "", RUN, &args, permission)
    };
    assert_eq!(judge(Rules::default(), "ask", json!({})).0, "allow");
    assert_eq!(judge(Rules::default(), "read-only", json!({})).0, "deny");
    assert_eq!(judge(Rules::default(), "ask", json!({ "ask_first": true })).0, "ask");
    assert_eq!(judge(Rules::default(), "ask", json!({ "strict": true })).0, "ask");
    assert_eq!(judge(Rules { commit: "deny".into(), ..Rules::default() }, "approve-all", json!({})).0, "deny");
    assert_eq!(judge(Rules { edits: "ask".into(), ..Rules::default() }, "approve-all", json!({})).0, "ask");
    let (d, what) = judge(Rules { ask_commands: vec!["git push".into()], ..Rules::default() }, "approve-all", json!({}));
    assert_eq!(d, "ask");
    assert!(what.contains("1. A") && what.contains("4. D"));
    assert_eq!(judge(Rules { ask_commands: vec!["go.sh".into()], ..Rules::default() }, "approve-all", json!({})).0, "ask");
    let allow = Rules { shell: "ask".into(), allow_commands: vec!["npm test".into()], ..Rules::default() };
    assert_eq!(judge(allow, "ask", json!({ "steps": [{ "type": "shell", "command": "npm test" }] })).0, "allow");
}

#[test]
fn ask_rules_see_values_in_every_form() {
    let rules = Rules { ask_commands: vec!["git push".into()], ..Rules::default() };
    let judge = |step: Value| decide(&rules, "", RUN, &json!({ "name": "M", "steps": [step], "vars": { "sub": "push" } }), "approve-all").0;
    let script = |interpreter: &str, body: &str, args: Value| json!({ "type": "script", "interpreter": interpreter, "script": body, "args": args });
    for command in ["git $MACRO_SUB", "git \"${MACRO_SUB}\" origin", "git ${MACRO_SUB:-status}", "git %MACRO_SUB%", "s=$MACRO_SUB; git $s", "git  \"{sub}\""] {
        assert_eq!(judge(json!({ "type": "shell", "command": command })), "ask", "{command}");
    }
    for step in [
        script("sh", "git \"$1\" origin", json!(["{sub}"])),
        script("bash", "git \"$@\"", json!(["push"])),
        script("sh", "echo hi", json!(["git push"])),
        script("python", "import os\nos.system('git ' + os.environ['MACRO_SUB'])", json!([])),
        script("python", "import os, subprocess\nsub = os.getenv('MACRO_SUB')\nsubprocess.run(['git', sub])", json!([])),
        script("node", "run('git ' + process.env.MACRO_SUB)", json!([])),
        script("powershell", "git $env:MACRO_SUB", json!([])),
    ] {
        assert_eq!(judge(step.clone()), "ask", "{step}");
    }
    assert_eq!(judge(json!({ "type": "shell", "command": "git status $MACRO_OTHER" })), "allow");
}

#[test]
fn approvals_show_whole_steps() {
    let steps = json!([
        { "type": "script", "title": "A", "interpreter": "sh", "script": "set -e\necho one\ngit push origin {v}" },
        { "type": "edit", "title": "B", "edits": [{ "path": "a.txt", "find": "old", "replace": "new" }] },
        { "type": "shell", "title": "C", "command": format!("echo {}\nrm -r build", "x".repeat(300)) },
    ]);
    let (_, what) = decide(&Rules::default(), "", RUN, &json!({ "name": "M", "steps": steps, "vars": { "v": "main" }, "ask_first": true }), "ask");
    for part in ["set -e\necho one\ngit push origin main", "a.txt\n- old\n+ new", "rm -r build"] {
        assert!(what.contains(part), "{what}");
    }
    let m = engine::read(&json!({ "name": "M", "steps": steps })).unwrap();
    let run = engine::plan(&m, Vars::from([("v".to_string(), "main".to_string())]), Start { wait: true, ..Start::default() });
    assert!(run.clone().shown().steps[0].full.ends_with("git push origin main"));
    assert!(MacroRun { status: engine::RUNNING.into(), ..run }.shown().steps[0].full.is_empty());
}

#[test]
fn values_from_earlier_steps_are_checked_before_use() {
    let b = bench("mx-recheck");
    b.rules(|s| {
        s.max_followups = Some(10);
        s.rules.ask_commands = vec!["echo secret now".into()];
    });
    b.make("Later2", json!([{ "type": "shell", "title": "Make", "command": "echo secret", "output": "made" }, { "type": "shell", "title": "Use", "command": "echo {made} now" }]));
    let turn = b.say("go");
    let out = call(&turn, RUN, json!({ "name": "Later2" }));
    assert!(out.contains("It is running now"), "{out}");
    let id = run_id(&out);
    b.end(turn);
    let asked = until(|| db::approvals(b.dir()).unwrap().pop());
    assert!(asked.action.starts_with("Run macro \"Later2\"\n") && asked.action.contains("echo secret now"), "{}", asked.action);
    let shown = db::macro_run(b.dir(), &id).unwrap().unwrap().shown();
    assert_eq!((shown.status.as_str(), shown.asking_step, shown.steps[1].full.as_str()), (engine::WAITING, true, "echo secret now"));
    db::answer_approval(b.dir(), &b.id, &asked.id, true).unwrap();
    let (prompt, turn) = b.next();
    assert!(prompt.contains("finished"), "{prompt}");

    let id = run_id(&call(&turn, RUN, json!({ "name": "Later2" })));
    b.end(turn);
    let asked = until(|| db::approvals(b.dir()).unwrap().pop());
    db::answer_approval(b.dir(), &b.id, &asked.id, false).unwrap();
    let (prompt, turn) = b.next();
    assert!(prompt.contains("declined the next step") && prompt.contains("1. Make"), "{prompt}");
    assert_eq!(db::macro_run(b.dir(), &id).unwrap().unwrap().status, engine::DECLINED);

    // A resume honors an ask-first setting turned on since.
    let m = b.make("Again", json!([{ "type": "shell", "command": "exit 1" }]));
    let id = run_id(&call(&turn, RUN, json!({ "name": "Again" })));
    b.end(turn);
    let (_, turn) = b.next();
    engine::save(b.dir(), engine::Macro { ask_first: true, ..m }, "").unwrap();
    assert!(call(&turn, RUN, json!({ "name": "Again", "resume": id })).contains("approval"));
    stop_all(b.dir(), &b.id);
    until(|| (!working(&b.id)).then_some(()));
}

#[test]
fn runs_wake_the_captain_and_respect_limits() {
    let b = bench("mx-run");
    b.make("Hello", json!([{ "type": "shell", "title": "Say", "command": "echo hi", "output": "said" }]));
    let turn = b.say("greet");
    let id = run_id(&call(&turn, RUN, json!({ "name": "hello", "params": [{ "name": "v", "value": "2" }] })));
    b.end(turn);
    let (prompt, turn) = b.next();
    assert!(prompt.contains("finished") && prompt.contains("v=2") && prompt.contains("said=hi"), "{prompt}");
    assert_eq!(db::macro_run(b.dir(), &id).unwrap().unwrap().goal, "greet");
    let seen = db::with(b.dir(), |c| events::load(c, 0)).unwrap();
    assert!(seen.iter().any(|e| e.kind == events::MACRO && e.outcome == events::DONE && e.member_id == id));

    b.rules(|s| s.rules.shell = "deny".into());
    assert!(call(&turn, RUN, json!({ "name": "Hello" })).contains("blocked"));
    b.rules(|s| s.rules.shell.clear());

    // A stricter cap from a handoff asks once, and stopping ends the wait.
    db::set_chain(b.dir(), &b.id, &Chain { origin: "handoff".into(), cap: "ask".into(), ..Chain::default() }).unwrap();
    let id = run_id(&call(&turn, RUN, json!({ "name": "Hello" })));
    let asked = until(|| db::approvals(b.dir()).unwrap().pop());
    assert!(asked.action.contains("1. Say"));
    assert!(progress::brief(&b.service, &b.id, &[], false, false).contains("waiting for the user's approval"));
    assert!(progress::followup_head(&b.service, &b.id, &[], false).contains("macro Hello"));
    stop_all(b.dir(), &b.id);
    until(|| (!working(&b.id)).then_some(()));
    assert_eq!(db::macro_run(b.dir(), &id).unwrap().unwrap().status, engine::STOPPED);
    assert!(!db::has_followup(b.dir(), &b.id));

    db::set_chain(b.dir(), &b.id, &Chain { origin: "user".into(), wakeups: 50, ..Chain::default() }).unwrap();
    assert!(call(&turn, RUN, json!({ "name": "Hello" })).contains("limit"));
    drop(turn);

    b.push(vec![json!({ "role": "user", "content": "look" })]);
    let turn = b.begin("look", "read-only");
    assert!(call(&turn, RUN, json!({ "name": "Hello" })).contains("read-only"));
}

#[test]
fn repeated_failures_come_back_to_the_user() {
    let b = bench("mx-fail");
    b.rules(|s| s.max_followups = Some(10));
    b.make("Flaky", json!([{ "type": "shell", "title": "First", "command": "echo one" }, { "type": "shell", "title": "Second", "command": "echo boom && exit 2" }]));
    let mut turn = b.say("ship it");
    let mut id = run_id(&call(&turn, RUN, json!({ "name": "Flaky" })));
    for n in 1..=MAX_FAILURES {
        b.end(turn);
        let (prompt, next) = b.next();
        turn = next;
        for part in ["Goal: ship it", "v=1", "1. First", "Failed step: 2. Second", "boom"] {
            assert!(prompt.contains(part), "{part}: {prompt}");
        }
        let out = call(&turn, RUN, json!({ "name": "Flaky", "resume": id }));
        if n < MAX_FAILURES {
            assert!(prompt.contains("assign a builder"));
            id = run_id(&out);
        } else {
            assert!(prompt.contains("ask how to proceed"));
            assert!(out.starts_with("Error"));
        }
    }
    b.end(turn);
    b.op(json!({ "op": "macro_builder", "run_id": id })).unwrap();
    let task = field(&lock(&b.members)[0].messages[0], "content").to_string();
    assert!(task.contains("boom") && task.contains("Remaining steps"));
    assert!(b.op(json!({ "op": "macro_retry", "run_id": id })).is_err());
}

#[test]
fn the_user_runs_and_retries_from_the_ui() {
    let b = bench("mx-ui");
    let saved = b.op(json!({ "op": "macro_save", "macro": { "name": "Mine", "steps": [{ "type": "shell", "command": "exit 1" }] } })).unwrap();
    let mid = saved["macro"]["id"].clone();
    let out = b.op(json!({ "op": "macro_run", "macro_id": mid })).unwrap();
    let id = field(&out["run"], "id").to_string();
    let ended = |id: &str| until(|| db::macro_run(b.dir(), id).unwrap().filter(|r| !r.live()));
    assert_eq!(ended(&id).started_by, "user");
    std::thread::sleep(Duration::from_millis(100));
    let again = b.op(json!({ "op": "macro_retry", "run_id": id })).unwrap();
    ended(field(&again["run"], "id"));
    assert!(act(Some(&b), b.dir(), "/elsewhere", "macro_delete", &json!({ "macro_id": mid })).is_err());
    assert_eq!(b.op(json!({ "op": "macro_delete", "macro_id": mid })).unwrap()["ok"], true);
}

#[test]
fn waiting_review_findings_hold_macros() {
    let b = bench("mx-review");
    b.make("Hello", json!([{ "type": "shell", "command": "echo hi" }]));
    let turn = b.say("build it");
    let captain::Started::Conversation(mut child) = captain::start_teammate(&b.service, &b.id, "reviewer", "look", "Rev").unwrap() else { panic!() };
    child.messages.extend(plan::tests::call("c", "show_card", json!({ "kind": "findings", "title": "R", "findings": [{ "title": "Leak", "severity": "high" }] }), "Card shown: x"));
    child.messages.push(json!({ "role": "assistant", "content": "Found one." }));
    b.service.save_conversation(&child).unwrap();
    captain::post_channel(&b.service, &b.id, "Rev", &child.id, "Found one.").unwrap();
    assert!(call(&turn, RUN, json!({ "name": "Hello" })).contains("findings"));
}
