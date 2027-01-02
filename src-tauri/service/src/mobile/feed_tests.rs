use super::*;
use crate::captain_plan::tests::{call, plan as planned};

fn none(_: &str) -> Option<(String, String)> {
    None
}

fn idle(_: &str) -> Option<Arc<MemberWork>> {
    None
}

fn around() -> Around<'static> {
    Around { captain: "Cap", created: 1, busy: false, live: &[], approvals: &[], macros: &[], proposals: &[], reports_stand: false, child: &none, work: &idle, foreign: None }
}

fn feed(all: &[Value]) -> Vec<Message> {
    build(&Cleaner::new("/srv/app"), all, &around())
}

fn f(m: &Message) -> &Value {
    m.feed.as_ref().unwrap()
}

fn kinds(out: &[Message]) -> Vec<&str> {
    out.iter().map(|m| field(f(m), "kind")).collect()
}

fn user(t: &str) -> Value {
    json!({"role":"user","content":t,"finishedAt":"2026-01-01T00:00:00Z"})
}

fn said(t: &str) -> Value {
    json!({"role":"assistant","content":t})
}

fn post(id: &str, name: &str, t: &str) -> Value {
    json!({"role":"assistant","content":t,"author_kind":"teammate","author_name":name,"author_id":id,"finishedAt":"2026-01-01T00:01:00Z"})
}

fn assign(call_id: &str, id: &str, name: &str) -> Vec<Value> {
    call(call_id, "assign", json!({"name":name,"role":"builder","task":"Build it"}), &format!("{name} started.\nMember id: {id}"))
}

fn live(id: &str, name: &str) -> LiveMember {
    LiveMember { id: id.into(), name: name.into(), role: "builder".into(), status: "Working".into(), ..Default::default() }
}

#[test]
fn drafts_fold_into_steps_and_the_reply_shows_once() {
    let mut all = vec![json!({"role":"system","content":"SYSTEM"}), user("Run it")];
    all.extend(call("1", "run_command", json!({"command":"RAWARGS","description":"Start"}), "RAWOUT"));
    let mut shot = call("2", "browser_screenshot", json!({"url":"http://localhost:5173/"}), "Captured http://localhost:5173/ (1280×800).");
    shot[1]["images"] = json!([{"id":"p","path":"/d/attachments/cap/p.png","name":"localhost.png","width":1280,"height":800}]);
    all.extend(shot);

    let c = Cleaner::new("/srv/app");
    let mid = build(&c, &all, &Around { busy: true, ..around() });
    assert_eq!(kinds(&mid), ["user", "steps"]);
    assert_eq!(f(&mid[1])["trailing"], true);

    let mut close = call("3", "suggest_replies", json!({"replies":["Tune"],"reply":"Ready."}), "They will appear under your reply.");
    close[0]["content"] = json!("Draft reply.");
    all.extend(close);
    all.push(said("Ready."));
    let out = feed(&all);
    assert_eq!(kinds(&out), ["user", "steps", "captain"]);
    assert_eq!(out[1].id, mid[1].id);
    assert_eq!(out[1].text, "Ran 1 command, opened a page");
    assert_eq!(f(&out[1])["notes"], json!([{"at":2,"text":"Draft reply."}]));
    assert!(f(&out[1])["trailing"].is_null());
    assert_eq!(out[1].images[0].url, "http://localhost:5173/");
    assert_eq!((out[2].text.as_str(), out[2].suggestions.as_slice()), ("Ready.", &["Tune".to_string()][..]));
    let dump = serde_json::to_string(&out).unwrap();
    for bad in ["SYSTEM", "RAWARGS", "RAWOUT", "attachments"] {
        assert!(!dump.contains(bad), "{bad}");
    }
    assert_eq!(map::preview(&c, &all[..all.len() - 1]).0, "Run it");
}

#[test]
fn team_cards_gather_runs_reports_and_member_work() {
    let c = Cleaner::new("/srv/app");
    let mut all = vec![user("Go")];
    all.extend(planned("p", &[("Build", "active", "Bo"), ("Ship", "todo", "")]));
    all.extend(assign("1", "m1", "Bo"));
    all.extend(assign("2", "m2", "Cy"));
    all.push(post("m1", "Bo", "Working."));
    all.push(said("On it."));
    all.push(post("m1", "Bo", "Built in /srv/app/a.rs."));
    all.push(json!({"role":"user","author_kind":"wake","content":"[Recorded by the app. x]\n\nBo has finished."}));

    let mut theirs = vec![json!({"role":"user","author_kind":"captain","content":"Build it"})];
    theirs.extend(call("e", "write_file", json!({"path":"a.rs","contents":"x\ny"}), "Wrote a.rs"));
    theirs.extend(call("k", "show_card", json!({"kind":"findings","title":"F","findings":[{"title":"One"}]}), "Card shown."));
    theirs.push(said("Built in /srv/app/a.rs."));
    let work = Arc::new(member_work(&c, "m1", "builder", &theirs));
    let get = |id: &str| (id == "m1").then(|| work.clone());
    let crew = [live("m2", "Cy"), live("m3", "Di")];
    let out = build(&c, &all, &Around { live: &crew, work: &get, ..around() });
    assert_eq!(kinds(&out), ["user", "plan", "team", "captain", "team"]);
    assert_eq!(out[1].card.as_ref().unwrap().kind, "plan");
    assert_eq!(f(&out[1])["steps"][0]["member_id"], "m1");
    assert_eq!(f(&out[1])["steps"][0]["state"], "paused");
    let runs = rows(f(&out[2]), "runs");
    assert_eq!(runs.len(), 2);
    assert_eq!((field(&runs[0], "report"), field(&runs[0], "outcome")), ("Built in a.rs.", "done"));
    assert_eq!(runs[0]["stands"], true);
    assert_eq!(runs[0]["work"]["paths"], json!(["a.rs"]));
    assert_eq!(runs[0]["cards"][0]["data"]["after"], "open");
    assert!(runs[1]["report"].is_null());
    assert_eq!(f(&out[4])["runs"][0]["id"], "m3");
    assert_eq!(out[4].text, "Working on it.");
}

#[test]
fn questions_events_and_automatic_turns() {
    let mut all = vec![json!({"role":"user","author_kind":"routine","author_name":"N","content":"[x]\n\nRoutine \"N\": check"})];
    all.extend(call("0", "grep", json!({}), "x"));
    all.push(said("NO_UPDATE"));
    all.push(json!({"role":"user","author_kind":"wake","content":"[x]\n\nBo has finished.\n\nAda finished the work you handed over: Shipped.\n\nKid finished as your child captain (k1): Fixed."}));
    all.extend(call("1", "remember", json!({"note":"Use pnpm"}), "Saved memory abc."));
    all.push(json!({"role":"assistant","content":"","tool_calls":[{"id":"q","name":"ask_user","arguments":json!({"question":"Which?","options":["A","B"]}).to_string()}]}));
    all.push(captain::question_message("Which?"));
    let out = feed(&all);
    assert_eq!(kinds(&out), ["child", "handoff", "event", "captain"]);
    assert_eq!(f(&out[0])["summary"], "Fixed.");
    assert_eq!((out[1].author.as_str(), out[1].text.as_str()), ("Ada", "Shipped."));
    assert_eq!(f(&out[2])["subject"], "Use pnpm");
    assert_eq!(f(&out[3])["ask"]["open"], true);

    all.push(user("A"));
    all.push(json!({"role":"tool","tool_call_id":"q","content":"A"}));
    all.push(json!({"role":"user","content":"","images":[{"id":"i","path":"/d/attachments/cap/i.png"}]}));
    all.push(said(&format!("{FAILURE_PREFIX}down")));
    let out = feed(&all);
    assert_eq!(kinds(&out), ["child", "handoff", "event", "captain", "user", "captain"]);
    assert_eq!(f(&out[3])["ask"]["picked"], json!(["A"]));
    assert_eq!(out[4].images.len(), 1);
    assert_eq!(f(&out[5])["retry"], CARRY_ON);
}

#[test]
fn macros_and_picked_findings() {
    let mut all = vec![user("Go")];
    all.extend(call("k", "show_card", json!({"kind":"findings","title":"F","findings":[{"title":"One","path":"a.rs"},{"title":"Two"}]}), "Card shown."));
    all.extend(call("x", "run_macro", json!({}), "Started macro \"Deploy\". Wait.\nMacro run id: r1"));
    all.push(said("Done."));
    all.push(user("Fix this from \"F\":\n- One (a.rs)"));
    let run = |id: &str, by: &str| MacroRun { id: id.into(), name: "Deploy".into(), status: "done".into(), started_by: by.into(), started_at: 4_000_000_000_000, ..Default::default() };
    let macros = [run("r1", "captain"), run("r2", "user")];
    let out = build(&Cleaner::new("/srv/app"), &all, &Around { macros: &macros, ..around() });
    assert_eq!(kinds(&out), ["user", "card", "macro", "captain", "user", "macro"]);
    let data = &out[1].card.as_ref().unwrap().data;
    assert_eq!((field(data, "after"), &data["picked"]), ("answered", &json!(["One"])));
    assert_eq!(f(&out[2])["status"], "done");
}

#[test]
fn live_wording_matches_desktop() {
    let c = Cleaner::new("/srv/app");
    assert_eq!(activity(&c, "Cap", "Thinking", false), "Cap is thinking");
    assert_eq!(activity(&c, "Cap", "Thinking", true), "Cap is typing");
    assert_eq!(activity(&c, "Cap", "Using assign", false), "Cap is bringing in the team");
    assert_eq!(activity(&c, "Cap", "Running tests — raw", false), "Running tests");
    assert_eq!(steps_summary(&[]), "Thought it through");
    assert_eq!(steps_summary(&["read_file", "grep", "git_log", "edit_file"]), "Made 1 edit, looked at 1 file, 2 more");
    assert!(shows_stream(&[said("Hello there"), post("m", "Bo", "x")], "Hello"));
    assert!(!shows_stream(&[user("Hello")], "Hello"));
}
