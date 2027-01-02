//! Tests for declared status, picked findings, referenced work, and batched or chained work.

use super::*;
use crate::model::Round;

type Member = (Conversation, Arc<AtomicBool>);

struct Bench {
    _root: tempfile::TempDir,
    service: ProjectService,
    id: String,
    started: Mutex<Vec<String>>,
    launched: Mutex<Vec<Member>>,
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
    fn start_member(&self, _: &Captain, _: &Conversation, _: ProjectService, child: Conversation, cancel: Arc<AtomicBool>) -> Result<()> {
        lock(&self.launched).push((child, cancel));
        Ok(())
    }
}

fn round(text: &str, calls: &[(&str, Value)]) -> Round {
    Round {
        text: text.into(),
        tool_calls: calls.iter().enumerate().map(|(i, (name, args))| crate::model::ToolCall { id: format!("c{i}-{}", uuid::Uuid::new_v4()), name: (*name).into(), arguments: args.to_string() }).collect(),
        error: None, usage: None, reasoning: String::new(), reasoning_items: Vec::new(), thinking: Vec::new(), content_blocks: Vec::new(),
    }
}

fn say(text: &str) -> Round {
    round(text, &[])
}

fn done() -> Round {
    say("Built it, but kept the old name. Overall fine.\n\n[status: done]")
}

fn call(name: &str, args: Value) -> Round {
    round("", &[(name, args)])
}

fn job(name: &str, extra: Value) -> (&'static str, Value) {
    let mut args = json!({ "role": "builder", "task": format!("Do {name}"), "name": name });
    for (k, v) in extra.as_object().unwrap() {
        args[k] = v.clone();
    }
    ("assign", args)
}

fn findings(detail: &str) -> Value {
    json!({ "kind": "findings", "title": "Review", "findings": [
        { "title": "Leaks memory", "severity": "high", "path": "a.rs:2", "detail": detail },
        { "title": "Typo in banner", "severity": "low", "path": "b.rs:9", "detail": "Banner says Helo." },
    ] })
}

fn bench(id: &str) -> Bench {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("proj")).unwrap();
    let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
    let row: Conversation = serde_json::from_value(json!({ "id": id, "title": "Ada", "created_at": "", "updated_at": "", "kind": "captain", "model": "grok-4.6" })).unwrap();
    service.save_conversation(&row).unwrap();
    db::ensure(&service.data_dir, id, "Ada", &service.project.to_string_lossy()).unwrap();
    Bench { _root: root, service, id: id.into(), started: Mutex::default(), launched: Mutex::default() }
}

fn flat(rows: &[Value]) -> String {
    rows.iter().map(|m| field(m, "content")).collect::<Vec<_>>().join("\n")
}

impl Bench {
    fn dir(&self) -> &Path {
        &self.service.data_dir
    }
    fn row(&self) -> Conversation {
        self.service.get_conversation(&self.id).unwrap()
    }
    fn get(&self, id: &str) -> Conversation {
        self.service.get_conversation(id).unwrap()
    }
    fn ws(&self) -> crate::tools::LocalWorkspace {
        crate::tools::LocalWorkspace { root: self.service.project.clone() }
    }
    fn begin(&self, prompt: &str) -> (Turn, TurnRequest) {
        let mut req: TurnRequest = serde_json::from_value(json!({ "conversation_id": self.id, "prompt": prompt, "model": "grok-4.6", "effort": "high", "permission": "approve-all", "already_prompted": true })).unwrap();
        let turn = begin(&self.service, &self.row(), &self.service.project.to_string_lossy(), &mut req, true, Arc::default()).unwrap();
        (turn, req)
    }
    fn ask(&self, prompt: &str) -> (Turn, TurnRequest) {
        let mut row = self.row();
        row.messages.push(json!({ "role": "user", "content": prompt, "author_kind": "user" }));
        self.service.save_conversation(&row).unwrap();
        self.begin(prompt)
    }
    fn drive(&self, (turn, req): (Turn, TurnRequest), calls: &[(&str, Value)]) -> Vec<Member> {
        let mut rounds = vec![say("On it."), round("", calls)];
        let mut members = Vec::new();
        crate::turn::run_live_turn_driven(&self.service, &req, &self.ws(), &mut |_, _| Ok(rounds.pop().unwrap_or_else(|| say(QUIET))), None, None, None, |_| {}, None, Some(&mut |child: &str| {
            let (row, cancel) = turn.reserve(child)?;
            let text = turn.started_text(&row);
            members.push((row, cancel));
            Ok(text)
        })).unwrap();
        turn.finish(false, None);
        members
    }
    fn start(&self, calls: &[(&str, Value)]) -> Vec<Member> {
        self.drive(self.ask("go"), calls)
    }
    fn work(&self, (child, cancel): Member, rounds: Vec<Round>) -> Vec<String> {
        let mut rounds = rounds.into_iter();
        let mut seen = Vec::new();
        run_member(&self.service, &self.ws(), &child, cancel, None, |_, run| {
            let _ = run(&mut |messages, _| {
                seen.push(flat(messages));
                Ok(rounds.next().unwrap_or_else(done))
            });
        });
        seen
    }
    fn tick(&self) -> Option<String> {
        flow::sweep(self, self.dir());
        deliver_all(self);
        lock(&self.started).pop()
    }
    fn settle(&self, wake: &str) {
        self.drive(self.begin(wake), &[]);
    }
    fn launched(&self) -> Vec<Member> {
        flow::sweep(self, self.dir());
        std::mem::take(&mut *lock(&self.launched))
    }
    fn steps(&self) -> Vec<String> {
        crate::captain_plan::plans(&self.row().messages).pop().unwrap().steps.into_iter().map(|s| s.status).collect()
    }
}

#[test]
fn a_declared_status_decides_and_stays_hidden() {
    let b = bench("fl-status");
    let plan = json!({ "title": "Ship", "steps": [{ "text": "Build", "status": "todo" }, { "text": "More", "status": "todo" }] });
    let mut m = b.start(&[("set_plan", plan), job("Bo", json!({ "step": "Build" }))]);
    let id = m[0].0.id.clone();
    b.work(m.remove(0), vec![done()]);
    assert_eq!(captain::closing(&b.get(&id).messages), Some("Built it, but kept the old name. Overall fine."));
    assert!(!flat(&b.row().messages).contains("[status"));
    let wake = b.tick().unwrap();
    assert!(wake.contains("already updated your plan") && !wake.contains("Update your plan from the reports"), "{wake}");
    let turn = b.begin(&wake);
    assert!(turn.0.tail().contains("don't call set_plan"), "{}", turn.0.tail());
    let mut m = b.drive(turn, &[("message_member", json!({ "name": "Bo", "message": "more", "step": "More" }))]);
    b.work(m.remove(0), vec![say("Built the header.\n[status: partial]")]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("Bo has finished. It marked this work as only partly done.") && wake.contains("Update your plan from the reports"), "{wake}");
    assert_eq!(b.steps(), ["done", "active"]);
    let turn = b.begin(&wake);
    assert!(turn.0.tail().contains("ended only partly done"));
    let mut m = b.drive(turn, &[("message_member", json!({ "name": "Bo", "message": "again" }))]);
    b.work(m.remove(0), vec![say("Built the rest.")]);
    assert_eq!(declared::of(&b.get(&id)), None, "an old status doesn't carry over");
}

#[test]
fn failed_checks_and_findings_veto_a_declared_done() {
    let b = bench("fl-veto");
    let mut m = b.start(&[job("Bo", json!({ "final": true }))]);
    let id = m[0].0.id.clone();
    b.work(m.remove(0), vec![call("run_command", json!({ "command": "echo '1 failed' # cargo test", "description": "t" })), done()]);
    let wake = b.tick().expect("a failed check wakes");
    assert!(wake.contains("its checks failed (1 test failed)"), "{wake}");
    assert!(!bookkeeping::clean(&b.get(&id), "Built it."));
    let turn = b.begin(&wake);
    let mut m = b.drive(turn, &[job("Rev", json!({ "role": "reviewer", "final": true }))]);
    b.work(m.remove(0), vec![call("show_card", findings("x")), say("Reviewed it.\n[status: done]")]);
    assert!(b.tick().is_some());
}

#[test]
fn picked_findings_reach_captain_and_builder_in_full() {
    let b = bench("fl-pick");
    let detail = format!("{} THE-END", "word ".repeat(200));
    let mut m = b.start(&[job("Rev", json!({ "role": "reviewer" }))]);
    b.work(m.remove(0), vec![call("show_card", findings(&detail)), say("Two problems.")]);
    let wake = b.tick().unwrap();
    assert!(!wake.contains("THE-END") && wake.contains("shows them in full"), "{wake}");
    let turn = b.begin(&wake);
    assert!(turn.0.scope.recall(r#"{"member":"Rev"}"#).contains("THE-END"));
    let hit = turn.0.scope.recall(r#"{"member":"Rev","query":"THE-END"}"#);
    assert!(hit.contains("THE-END") && !hit.contains("Helo"), "{hit}");
    b.settle_turn(turn);

    let turn = b.ask("Fix these from \"Review\" (Rev):\n- Leaks memory (a.rs:2)\n- Typo in banner (b.rs:9)");
    let tail = turn.0.tail();
    assert!(tail.contains("THE-END") && tail.contains("Helo"), "{tail}");
    let mut m = b.drive(turn, &[job("Fixer", json!({ "task": "Fix the leak in a.rs:2" })), job("Other", json!({ "task": "Handle it" }))]);
    // Nobody else took the second finding, so the split is unclear.
    let seen = b.work(m.remove(0), vec![]);
    assert!(seen[0].contains("THE-END") && seen[0].contains("Helo"), "{}", seen[0]);
    let seen = b.work(m.remove(0), vec![]);
    assert!(seen[0].contains("THE-END") && seen[0].contains("Helo"));
    let wake = b.tick().unwrap();
    let turn = b.begin(&wake);
    assert!(turn.0.tail().contains("THE-END"), "a follow-up keeps them");
    let mut m = b.drive(turn, &[job("Left", json!({ "task": "Fix Leaks memory", "of": "Rev" })), job("Right", json!({ "task": "Fix Typo in banner" }))]);
    let seen = b.work(m.remove(0), vec![]);
    assert!(seen[0].contains("THE-END") && seen[0].contains("given to other members") && seen[0].matches("Helo").count() == 1, "{}", seen[0]);
    let seen = b.work(m.remove(0), vec![]);
    assert!(!seen[0].contains("THE-END") && seen[0].contains("Helo"), "{}", seen[0]);
    let wake = b.tick().unwrap();
    b.settle(&wake);
    let turn = b.ask("something else");
    assert!(!turn.0.tail().contains("THE-END"));
    b.settle_turn(turn);
}

impl Bench {
    fn settle_turn(&self, turn: (Turn, TurnRequest)) {
        self.drive(turn, &[]);
    }
}

#[test]
fn any_member_gets_referenced_work_and_a_scoped_recall() {
    let b = bench("fl-ref");
    std::fs::write(b.service.project.join("a.rs"), "one\ntwo\nthree\nfour\n").unwrap();
    let mut m = b.start(&[job("Look", json!({ "role": "scout" })), job("Else", json!({ "role": "scout" }))]);
    b.work(m.remove(0), vec![call("read_file", json!({ "path": "a.rs", "offset": 2, "limit": 2 })), call("show_card", findings("Keeps every buffer.")), say("Found the cache.")]);
    b.work(m.remove(0), vec![say("Private notes.")]);
    let wake = b.tick().unwrap();
    let turn = b.begin(&wake);
    let bad = turn.0.scope.call("assign", &job("X", json!({ "of": "Nobody" })).1.to_string()).unwrap();
    assert!(bad.starts_with("Error: of: no member named Nobody"), "{bad}");
    let mut m = b.drive(turn, &[job("Bo", json!({ "of": "Look" })), job("Cy", json!({}))]);
    let cy = m.remove(1);
    let seen = b.work(m.remove(0), vec![
        call("recall_work", json!({ "member": "Look", "query": "buffer" })),
        call("recall_work", json!({ "member": "Else" })),
        call("edit_file", json!({ "path": "a.rs", "old_string": "three", "new_string": "THREE" })),
    ]);
    assert!(seen[0].contains("Found the cache.") && seen[0].contains("Keeps every buffer.") && seen[0].contains("- a.rs (named, lines 2, 2-3)"), "{}", seen[0]);
    assert!(!seen[0].contains("Private notes."));
    assert!(seen[1].contains("Look ("), "{}", seen[1]);
    assert!(seen[2].contains("you can only recall your own work and that of Look."), "{}", seen[2]);

    // Mid-run, and on a later pass.
    let turn = b.ask("more");
    turn.0.scope.message_member(&json!({ "name": "Cy", "message": "Use that", "of": "Look", "verify": "light" }).to_string());
    let id = cy.0.id.clone();
    let seen = b.work(cy, vec![call("recall_work", json!({ "member": "Look" }))]);
    assert!(seen[0].contains("Found the cache.") && !seen[0].contains("(Referenced work"), "{}", seen[0]);
    assert!(seen[1].contains("Look ("));
    assert_eq!(refs::of(&b.get(&id)).len(), 1);
    assert!(!flat(&b.get(&id).messages).contains("Referenced work"));
    let mut m = b.drive(turn, &[job("Tess", json!({ "role": "tester", "of": "Bo, Look" }))]);
    let seen = b.work(m.remove(0), vec![]);
    assert!(seen[0].contains("- a.rs (changed, lines 3)") && seen[0].contains("Found the cache."), "{}", seen[0]);
}

#[test]
fn reviewers_get_all_the_work_they_follow() {
    let b = bench("fl-rev");
    let mut m = b.start(&[job("Ann", json!({})), job("Ben", json!({})), job("Look", json!({ "role": "scout" })),
        job("Rev", json!({ "role": "reviewer", "after": "Ann, Ben, Look" }))]);
    b.work(m.remove(0), vec![call("write_file", json!({ "path": "one.txt", "contents": "1" })), done()]);
    b.work(m.remove(0), vec![call("write_file", json!({ "path": "two.txt", "contents": "2" })), done()]);
    b.work(m.remove(0), vec![say("Found the cache.\n[status: done]")]);
    let mut next = b.launched();
    let seen = b.work(next.remove(0), vec![]);
    assert!(seen[0].contains("one.txt") && seen[0].contains("two.txt") && seen[0].contains("Found the cache."), "{}", seen[0]);
    let wake = b.tick().unwrap();
    let turn = b.begin(&wake);
    let mut m = b.drive(turn, &[job("Rev2", json!({ "role": "reviewer", "of": "Ann, Ben, Look" }))]);
    let seen = b.work(m.remove(0), vec![]);
    assert!(seen[0].contains("one.txt") && seen[0].contains("two.txt") && seen[0].contains("Found the cache."), "{}", seen[0]);
}

#[test]
fn a_partly_advanced_plan_still_asks_for_an_update() {
    let b = bench("fl-part");
    let plan = json!({ "title": "Ship", "steps": [{ "text": "Build", "status": "todo" }, { "text": "More", "status": "todo" }] });
    let mut m = b.start(&[("set_plan", plan), job("A", json!({ "step": "Build", "wait_all": true })), job("B", json!({ "wait_all": true }))]);
    b.work(m.remove(0), vec![]);
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("already updated your plan") && !wake.contains(progress::ADVANCED), "{wake}");
}

#[test]
fn a_batch_waits_for_dependents_from_a_later_turn() {
    let b = bench("fl-later");
    let all = json!({ "wait_all": true });
    let mut m = b.start(&[job("A", all.clone()), job("B", all)]);
    b.drive(b.ask("and then"), &[job("C", json!({ "after": "A", "wait_all": true }))]);
    b.work(m.remove(0), vec![]);
    b.work(m.remove(0), vec![]);
    assert_eq!(b.tick(), None);
    let mut next = b.launched();
    b.work(next.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(["A", "B", "C"].iter().all(|n| wake.contains(&format!("{n} has finished."))), "{wake}");
}

#[test]
fn a_batch_wakes_once() {
    let b = bench("fl-batch");
    let all = json!({ "wait_all": true });
    let mut m = b.start(&[job("A", all.clone()), job("B", all.clone()), job("C", all.clone())]);
    b.work(m.remove(0), vec![]);
    assert_eq!(b.tick(), None);
    b.work(m.remove(0), vec![]);
    assert_eq!(b.tick(), None);
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(["A", "B", "C"].iter().all(|n| wake.contains(&format!("{n} has finished."))), "{wake}");
    assert_eq!(db::chain(b.dir(), &b.id).wakeups, 1);
    b.settle(&wake);

    // Trouble releases it early.
    let mut m = b.start(&[job("D", all.clone()), job("E", all.clone()), job("F", all.clone())]);
    b.work(m.remove(0), vec![]);
    b.work(m.remove(0), vec![say("Stuck.\n[status: blocked]")]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("D has finished.") && wake.contains("blocked"), "{wake}");
    b.settle(&wake);
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    b.settle(&wake);

    // So does a stop.
    let mut m = b.start(&[job("G", all.clone()), job("H", all.clone()), job("I", all.clone())]);
    b.work(m.remove(0), vec![]);
    captain::stop_member_named(&b.id, "H");
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("H was stopped"), "{wake}");
    b.settle(&wake);
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    b.settle(&wake);

    // After a restart the rest is gone.
    let mut m = b.start(&[job("J", all.clone()), job("K", all)]);
    b.work(m.remove(0), vec![]);
    captain::forget_member(&b.id, &m[0].0.id);
    let wake = b.tick().unwrap();
    assert!(wake.contains("K of this batch stopped without reporting"), "{wake}");
}

#[test]
fn dependent_work_starts_by_itself() {
    let b = bench("fl-chain");
    let plan = json!({ "title": "Ship", "steps": [{ "text": "One", "status": "todo" }, { "text": "Two", "status": "todo" }, { "text": "Three", "status": "todo" }] });
    let mut m = b.start(&[("set_plan", plan), job("A", json!({ "step": "One" })), job("B", json!({ "after": "A", "step": "Two" })), job("C", json!({ "after": "B", "step": "Three", "final": true }))]);
    assert_eq!(m.len(), 1);
    assert_eq!(captain::active_members(&b.id).len(), 3);
    assert_eq!(b.steps(), ["active", "todo", "todo"]);
    assert!(b.launched().is_empty());
    b.work(m.remove(0), vec![say("Built the parser.\n[status: done]")]);
    let mut next = b.launched();
    assert_eq!(next.len(), 1);
    assert!(!db::has_followup(b.dir(), &b.id));
    assert_eq!(b.steps(), ["active", "active", "todo"]);
    let seen = b.work(next.remove(0), vec![]);
    assert!(seen[0].contains("Built the parser."), "{}", seen[0]);
    let mut next = b.launched();
    b.work(next.remove(0), vec![]);
    assert_eq!(b.tick(), None, "a clean chain ending in final work needs no wake-up");
    assert_eq!(b.steps(), ["done", "done", "done"]);

    // Work that already succeeded is followed at once.
    let mut m = b.start(&[job("D", json!({ "after": "A" }))]);
    assert!(b.work(m.remove(0), vec![])[0].contains("Built the parser."));
}

#[test]
fn dependent_work_is_dropped_when_things_go_wrong() {
    let b = bench("fl-drop");
    let cases: Vec<(&str, Vec<Round>)> = vec![
        ("builder", vec![say("Half.\n[status: partial]")]),
        ("builder", vec![say("Stuck.\n[status: blocked]")]),
        ("builder", vec![say("Failed: boom")]),
        ("reviewer", vec![call("show_card", findings("x")), say("Reviewed.\n[status: done]")]),
    ];
    for (i, (role, rounds)) in cases.into_iter().enumerate() {
        let (first, second, third) = (format!("A{i}"), format!("B{i}"), format!("C{i}"));
        let mut m = b.start(&[job(&first, json!({ "role": role })), job(&second, json!({ "after": first })), job(&third, json!({ "after": second }))]);
        b.work(m.remove(0), rounds);
        let wake = b.tick().expect("wakes");
        assert!(wake.contains(&format!("{second} and {third} did not start")), "{wake}");
        assert!(lock(&b.launched).is_empty() && captain::active_members(&b.id).is_empty());
        b.settle(&wake);
    }

    // The dependency is stopped.
    let mut m = b.start(&[job("S", json!({})), job("T", json!({ "after": "S" }))]);
    captain::stop_member_named(&b.id, "S");
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("T did not start because S was stopped"), "{wake}");
    b.settle(&wake);

    // The dependent is stopped.
    let mut m = b.start(&[job("U", json!({})), job("V", json!({ "after": "U" }))]);
    assert_eq!(captain::stop_member_named(&b.id, "V"), "Stopping V.");
    assert_eq!(b.tick(), None);
    assert!(db::waiting(b.dir(), &b.id).is_empty());
    b.work(m.remove(0), vec![]);
    assert!(b.tick().unwrap().contains("U has finished."));
}

#[test]
fn dependent_work_respects_holds_stops_limits_and_restarts() {
    let b = bench("fl-hold");
    // Findings from other work hold a waiting builder.
    let mut m = b.start(&[job("A", json!({})), job("Rev", json!({ "role": "reviewer" })), job("B", json!({ "after": "A" }))]);
    b.work(m.remove(1), vec![call("show_card", findings("x")), say("Reviewed.")]);
    b.work(m.remove(0), vec![]);
    let wake = b.tick().unwrap();
    assert!(wake.contains("B did not start because review findings") && wake.contains("A has finished."), "{wake}");
    b.settle(&wake);

    // The concurrency limit still applies.
    let mut m = b.start(&[job("C", json!({})), job("D", json!({ "after": "C" })), job("E", json!({ "after": "C" })), job("F", json!({ "after": "C" }))]);
    b.work(m.remove(0), vec![]);
    let next = b.launched();
    assert_eq!(next.len(), 3);
    assert!(captain::is_queued(&b.id, &next[2].0.id));
    next.into_iter().for_each(|m| drop(b.work(m, vec![])));
    let wake = b.tick().unwrap();
    assert_eq!(wake.matches("C has finished.").count(), 1);
    b.settle(&wake);

    // Stopping everything is quiet.
    let mut m = b.start(&[job("G", json!({})), job("H", json!({ "after": "G" }))]);
    stop_all(b.dir(), &b.id);
    b.work(m.remove(0), vec![]);
    assert_eq!(b.tick(), None);
    assert!(db::waiting(b.dir(), &b.id).is_empty() && db::members(b.dir(), &b.id).is_empty());

    // A restart interrupted the dependency.
    let mut m = b.start(&[job("I", json!({})), job("J", json!({ "after": "I" }))]);
    let waiting = db::waiting(b.dir(), &b.id)[0].1.clone();
    captain::forget_member(&b.id, &m.remove(0).0.id);
    captain::forget_member(&b.id, &waiting);
    db::reset_live(b.dir()).unwrap();
    flow::recover(b.dir());
    let wake = b.tick().unwrap();
    assert!(wake.contains("J did not start because I didn't succeed: it was interrupted"), "{wake}");
    assert_eq!(captain::closing(&b.get(&waiting).messages), Some("Stopped."));
}
