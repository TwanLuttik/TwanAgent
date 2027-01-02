use serde_json::{json, Value};

use super::*;
use crate::captain_db::{Captain, Child};

const T0: i64 = 1_700_000_000_000;
const MIN: i64 = 60_000;

fn stamp(min: i64) -> String {
    chrono::DateTime::from_timestamp_millis(T0 + min * MIN).unwrap().to_rfc3339()
}

fn owner(id: &str, parent: &str) -> Owner {
    Owner { id: id.into(), name: id.to_uppercase(), parent: parent.into(), ..Owner::default() }
}

fn hand(captain: &str, role: &str) -> Hand {
    Hand { captain: captain.into(), role: role.into() }
}

fn spend(min: i64, id: &str, tokens: i64) -> Spend {
    Spend { at: T0 + min * MIN, conversation: id.into(), tokens }
}

fn run(captain: &str, member: &str, role: &str, verify: &str, job: &str, min: i64, took: i64, outcome: &str) -> Event {
    Event {
        member_id: member.into(),
        role: role.into(),
        verify: verify.into(),
        job: job.into(),
        ended_at: T0 + (min + took) * MIN,
        outcome: outcome.into(),
        ..Event::new(captain, ev::RUN, T0 + min * MIN)
    }
}

fn facts() -> Facts {
    let job = Event { key: "j1".into(), job: "j1".into(), label: "Ship".into(), source: "user".into(), ..Event::new("a", ev::JOB, T0) };
    let routine = |min, outcome: &str| Event { source: "r".into(), label: "CI".into(), outcome: outcome.into(), ..Event::new("a", ev::ROUTINE, T0 + min * MIN) };
    let approval = |outcome: &str| Event { outcome: outcome.into(), ended_at: T0 + 3 * MIN, ..Event::new("a", ev::APPROVAL, T0 + MIN) };
    let spends = vec![spend(1, "a", 100), spend(2, "m1", 300), spend(12, "m1", 200), spend(5, "m2", 500), spend(61, "kid", 50), spend(70, "b", 40)];
    Facts {
        since: T0,
        owners: vec![owner("a", ""), owner("kid", "a"), owner("b", ""), owner("idle", "")],
        hands: HashMap::from([("m1".into(), hand("a", "builder")), ("m2".into(), hand("a", "reviewer"))]),
        all: spends.iter().map(|s| (s.at, s.tokens)).chain([(T0, 810)]).collect(),
        spend: spends,
        rounds: vec![],
        events: vec![
            job,
            run("a", "m1", "builder", "light", "j1", 1, 4, "done"),
            approval("allowed"),
            approval("expired"),
            Event { source: "question".into(), ..Event::new("a", ev::NEEDS, T0 + MIN) },
            routine(2, "failed"),
            run("a", "m2", "reviewer", "", "j1", 4, 6, "done"),
            run("a", "m1", "builder", "full", "j1", 11, 2, "failed"),
            routine(20, "quiet"),
            run("b", "m3", "scout", "", "j2", 70, 1, "interrupted"),
        ],
        remote: 2,
    }
}

fn ask(captain: &str, split: bool) -> Request {
    Request { buckets: vec![T0, T0 + 60 * MIN], captain: captain.into(), split, refresh: false }
}

#[test]
fn children_roll_into_their_parent_unless_split() {
    let f = facts();
    let now = T0 + 120 * MIN;
    let all = report::build(&f, &ask("", false), now);
    assert_eq!((all.all_tokens, all.captain_tokens, all.member_tokens), (2000, 190, 1000));
    assert_eq!((all.known, all.remote, all.has_children), (4, 2, true));
    let ids: Vec<_> = all.captains.iter().map(|c| (c.id.as_str(), c.children, c.captain_tokens)).collect();
    assert_eq!(ids, [("a", 1, 150), ("b", 0, 40)]);
    assert_eq!(all.buckets[1].by["a"], 50);
    assert_eq!(all.buckets[0].members, 1000);

    let split = report::build(&f, &ask("", true), now);
    assert_eq!(split.captains.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["a", "kid", "b"]);
    assert_eq!(split.captains[1].parent, "A");

    let one = report::build(&f, &ask("a", false), now);
    assert_eq!(one.captain_tokens, 150);
    assert_eq!(one.focus.unwrap().children, 1);
    assert_eq!(one.captains.len(), 2);
    let alone = report::build(&f, &ask("a", true), now);
    assert_eq!(alone.captain_tokens, 100);
}

#[test]
fn team_outcomes_checks_routines_and_needs_add_up() {
    let r = report::build(&facts(), &ask("", false), T0 + 120 * MIN);
    assert_eq!((r.team.members, r.team.runs, r.team.jobs), (3, 4, 2));
    assert_eq!(r.team.avg_passes, 2.0);
    assert_eq!(r.team.spread, [1, 0, 1, 0]);
    assert_eq!((r.team.longest[0].title.as_str(), r.team.longest[0].passes, r.team.longest[0].members), ("Ship", 3, 2));
    assert_eq!((r.runs.done, r.runs.failed, r.runs.stopped), (2, 1, 1));
    assert_eq!(r.runs.p90_ms, Some(6 * MIN));
    assert_eq!((r.checks.tokens, r.checks.runs), (500, 1));
    assert_eq!((r.checks.earlier, r.checks.later), (Some(0.5), None));
    let levels: Vec<_> = r.checks.levels.iter().map(|l| (l.key.as_str(), l.runs, l.tokens)).collect();
    assert_eq!(levels, [("none", 0, 0), ("light", 1, 300), ("full", 1, 200)]);
    assert_eq!((r.routines.runs, r.routines.rows[0].failed, r.routines.rows[0].last.as_str()), (2, 1, "quiet"));
    assert_eq!((r.needs.total, r.needs.approvals, r.needs.allowed, r.needs.unanswered), (3, 2, 1, 1));
    assert_eq!(r.needs.wait_ms, Some(2 * MIN));
}

#[test]
fn tokens_count_like_the_usage_overview() {
    let row = |min, id: &str, prompt, completion| UsageRow {
        at: stamp(min),
        conversation: id.into(),
        model: "m".into(),
        prompt,
        completion,
        total: prompt + completion,
        server: false,
        ..UsageRow::default()
    };
    let rows = [
        row(-5, "a", 100, 10),
        row(1, "a", 150, 20),
        row(2, "a", 150, 20),
        row(3, "a", 150, 5),
        row(4, "x", 30, 10),
        UsageRow { server: true, ..row(5, "s", 500, 5) },
    ];
    let (spend, all) = deltas(&rows, T0, |id| id == "a");
    assert_eq!(spend.iter().map(|s| s.tokens).collect::<Vec<_>>(), [60, 5]);
    assert_eq!(all.iter().map(|r| r.1).sum::<i64>(), 105);
}

fn billed(min: i64, id: &str, model: &str, prompt: i64, cached: i64, known: bool) -> UsageRow {
    UsageRow { at: stamp(min), conversation: id.into(), model: model.into(), prompt, completion: 1000, total: prompt + 1000, cached, cache_known: known, ..UsageRow::default() }
}

fn turn(captain: &str, source: &str, min: i64, took: i64) -> Event {
    Event { source: source.into(), ended_at: T0 + (min + took) * MIN, outcome: ev::DONE.into(), ..Event::new(captain, ev::TURN, T0 + min * MIN) }
}

#[test]
fn cost_counts_whole_prompts_cache_wakes_and_rounds() {
    let mut f = facts();
    let g = "grok-4.6";
    f.rounds = cost::rounds(
        &[
            billed(0, "a", g, 100_000, 0, true),
            billed(2, "m1", g, 100_000, 50_000, true),
            billed(3, "m1", g, 100_000, 100_000, true),
            billed(6, "a", g, 100_000, 50_000, true),
            billed(7, "x", g, 100_000, 0, true),
            UsageRow { server: true, ..billed(8, "a", g, 5, 0, true) },
            billed(12, "m1", g, 100_000, 100_000, true),
        ],
        T0,
        |id| id != "x",
    );
    let last = |outcome: &str| Event { outcome: outcome.into(), ..Event::new("a", ev::FINAL, T0 + 5 * MIN) };
    f.events.extend([turn("a", "user", 0, 1), turn("a", "wake", 6, 1), last(ev::DONE), last(ev::DONE), last(ev::FAILED), last(ev::RUNNING)]);
    f.events.sort_by_key(|e| e.at);
    let c = report::build(&f, &ask("a", false), T0 + 120 * MIN).cost;
    assert_eq!((c.input, c.output, c.requests, c.unpriced), (500_000, 5000, 5, 0));
    assert_eq!(c.cache_rate, Some(0.6));
    // 200k fresh at $2, 300k cached at $0.50, 5k out at $6.
    assert!((c.usd.unwrap() - 0.58).abs() < 1e-9, "{:?}", c.usd);
    assert_eq!((c.wakes, c.wake_priced, c.wake_tokens), (1, true, 101_000));
    assert!((c.wake_share.unwrap() - 0.131 / 0.58).abs() < 1e-9);
    assert_eq!((c.final_hits, c.final_misses), (2, 1));
    assert_eq!((c.rounds_per_run, c.rounds_per_turn), (Some(1.5), Some(1.0)));
}

#[test]
fn unknown_cost_is_left_blank() {
    let mut f = facts();
    f.rounds = cost::rounds(&[billed(0, "a", "mystery", 500, 0, false), billed(1, "a", "mystery", 900, 0, false)], T0, |_| true);
    let c = report::build(&f, &ask("", false), T0 + 120 * MIN).cost;
    assert_eq!(c.input, 1400);
    assert_eq!((c.usd, c.cache_rate, c.wake_share, c.final_rate, c.rounds_per_run), (None, None, None, None, None));

    f.events.push(turn("a", "wake", 1, 1));
    f.events.sort_by_key(|e| e.at);
    let c = report::build(&f, &ask("", false), T0 + 120 * MIN).cost;
    assert!(!c.wake_priced);
    assert_eq!(c.wake_share, Some(1900.0 / 3400.0));

    // A reported miss is a real zero. Older zeros count once that model showed cache hits.
    let rows = [billed(0, "p", "g", 10, 0, false), billed(1, "q", "g", 10, 0, false), billed(2, "q", "g", 20, 5, false), billed(3, "r", "g", 10, 0, false), billed(4, "s", "h", 10, 0, true)];
    let seen: Vec<_> = cost::rounds(&rows, T0, |_| true).iter().map(|r| r.cached).collect();
    assert_eq!(seen, [None, Some(0), Some(5), Some(0), Some(0)]);
}

fn user(min: i64, kind: &str, text: &str) -> Value {
    json!({ "role": "user", "content": text, "author_kind": kind, "author_name": "Nightly", "author_id": "r1", "finishedAt": stamp(min) })
}

fn call(id: &str, name: &str, args: Value) -> Value {
    json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": id, "name": name, "arguments": args.to_string() }] })
}

fn result(id: &str, text: &str) -> Value {
    json!({ "role": "tool", "tool_call_id": id, "content": text })
}

fn post(min: i64, id: &str, text: &str) -> Value {
    json!({ "role": "assistant", "content": text, "author_kind": "teammate", "author_name": "Bo", "author_id": id, "finishedAt": stamp(min) })
}

fn said(min: i64, text: &str) -> Value {
    json!({ "role": "assistant", "content": text, "finishedAt": stamp(min) })
}

fn channel() -> Vec<Value> {
    vec![
        user(0, "", "Build the page"),
        call("c1", "assign", json!({ "role": "tester", "task": "test" })),
        post(1, "m1", "Working."),
        result("c1", "Bo started.\nMember id: m1"),
        call("c2", "set_plan", json!({ "title": "Launch", "steps": [{ "text": "a", "status": "active" }] })),
        result("c2", "Plan shown: 0 of 1"),
        call("c3", "ask_user", json!({ "question": "Which?" })),
        user(2, "user", "The first"),
        result("c3", "The first"),
        said(3, "On it"),
        post(6, "m1", "All passed."),
        user(6, "wake", "[Automatic follow-up]\n\nBo has finished."),
        call("c4", "message_member", json!({ "name": "Bo", "message": "again" })),
        result("c4", "Bo started.\nMember id: m1"),
        post(7, "m1", "Working."),
        post(9, "m1", "Stopped."),
        post(9, "m1", &format!("{} Message the captain to continue.", crate::captain_plan::LIMIT_NOTE)),
        post(9, "m9", "Stopped."),
        user(30, "routine", "[Scheduled routine.]\n\nCheck"),
        said(31, "NO_UPDATE"),
    ]
}

#[test]
fn history_is_read_from_the_channel() {
    let events = history::derive("a", &channel(), &HashMap::new());
    let of = |kind: &str| events.iter().filter(|e| e.kind == kind).collect::<Vec<_>>();
    let jobs = of(ev::JOB);
    assert_eq!(jobs.iter().map(|e| e.label.as_str()).collect::<Vec<_>>(), ["Launch", "Nightly"]);
    let runs = of(ev::RUN);
    assert_eq!(runs.iter().map(|e| (e.verify.as_str(), e.outcome.as_str(), e.duration())).collect::<Vec<_>>(), [("full", "done", Some(5 * MIN)), ("light", "stopped", Some(2 * MIN))]);
    assert!(runs.iter().all(|e| e.job == jobs[0].key));
    assert_eq!(of(ev::NEEDS).iter().map(|e| e.source.as_str()).collect::<Vec<_>>(), ["question", "limit"]);
    assert_eq!(of(ev::ROUTINE)[0].outcome, "quiet");

    let later = run("a", "m1", "tester", "light", "", 40, 1, "done");
    let merged = merge(events.clone(), vec![later], T0 + 20 * MIN);
    assert!(merged.iter().all(|e| e.kind != ev::ROUTINE));
    assert_eq!(merged.last().unwrap().job, jobs[0].key);
}

#[test]
fn older_results_match_by_name_and_open_plans_join_jobs() {
    let step = |id: &str, status: &str| call(id, "set_plan", json!({ "title": "Launch", "steps": [{ "text": "a", "status": status }] }));
    let rows = vec![
        user(0, "", "Build"),
        step("p1", "active"),
        result("p1", "Plan shown"),
        call("c1", "assign", json!({ "role": "builder", "task": "t", "verify": "light" })),
        post(1, "m1", "Working."),
        result("c1", "Bo started. You will be woken."),
        post(2, "m1", "Built."),
        user(10, "", "Go on"),
        step("p2", "done"),
        result("p2", "Plan shown"),
        post(11, "m2", "Working."),
        post(12, "m2", "Done."),
    ];
    let stored = HashMap::from([("m2".to_string(), history::Stored { role: "builder".into(), verify: String::new() })]);
    let events = merge(history::derive("a", &rows, &stored), vec![], T0 + 60 * MIN);
    let runs: Vec<_> = events.iter().filter(|e| e.kind == ev::RUN).collect();
    assert_eq!(runs.iter().map(|e| e.verify.as_str()).collect::<Vec<_>>(), ["light", "unset"]);
    assert_eq!(runs[0].job, runs[1].job);
}

#[test]
fn a_report_gathers_stored_captains_and_is_cached() {
    let dir = tempfile::tempdir().unwrap();
    let (data, store) = (dir.path().join("data"), dir.path().join("store"));
    let save = |id: &str, kind: &str, parent: &str, messages: Vec<Value>| {
        let row = serde_json::from_value(json!({ "id": id, "title": id, "created_at": stamp(0), "updated_at": stamp(0), "kind": kind,
            "parent_id": parent, "instructions": if kind == "teammate" { "role:tester" } else { "" }, "messages": messages })).unwrap();
        crate::store::with_conn(&store, |conn| crate::store::save_conversation(conn, &row)).unwrap();
    };
    save("a", "captain", "", channel());
    save("m1", "teammate", "a", vec![]);
    for (id, remote) in [("a", false), ("kid", false), ("far", true)] {
        db::save(&data, &Captain { id: id.into(), name: id.into(), home: "home".into(), remote, ..Captain::default() }).unwrap();
    }
    db::put_child(&data, "kid", &Child { parent_captain_id: "a".into(), phase: "active".into(), ..Child::default() }).unwrap();
    db::with(&data, |conn| Ok(conn.execute("UPDATE captain_events_since SET at = ?1", [T0 + 60 * MIN])?)).unwrap();
    let usage = vec![UsageRow { at: stamp(2), conversation: "m1".into(), model: "m".into(), prompt: 90, completion: 10, total: 100, ..UsageRow::default() }];
    let find = |_: &str| Some(store.clone());
    let first = report(&data, &ask("", false), || Ok((vec![], usage.clone())), &find).unwrap();
    assert_eq!((first.known, first.remote, first.member_tokens, first.team.runs), (2, 1, 100, 2));
    assert_eq!(first.captains[0].children, 1);
    let hit = report(&data, &ask("a", false), || panic!("facts were cached"), &find).unwrap();
    assert_eq!(hit.focus.unwrap().id, "a");
    let again = report(&data, &Request { refresh: true, ..ask("", false) }, || Ok((vec![], vec![])), &find).unwrap();
    assert_eq!((again.member_tokens, again.team.runs), (0, 2));
    assert!(report(&data, &Request::default(), || Ok((vec![], vec![])), &find).is_err());
}
