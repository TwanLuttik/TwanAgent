//! The real captain backend over a throwaway store, with scripted turns.
//! Lets integration tests see what the mapper emits. Debug builds only.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};

use super::captains::{Captains, Platform};
use super::gateway::lock;
use super::live;
use crate::captain_db::{self as db, Captain, LiveMember};
use crate::captain_runtime::{mobile as bridge, Host};
use crate::{Conversation, ProjectService};

struct Bench {
    me: Weak<Bench>,
    service: ProjectService,
    other: ProjectService,
    turns: Mutex<HashMap<String, Arc<AtomicBool>>>,
    write: Mutex<()>,
    pace: Duration,
}

struct Plain(Vec<super::settings::Place>);
impl Platform for Plain {
    fn places(&self) -> Vec<super::settings::Place> {
        self.0.clone()
    }
    fn start(&self) -> super::models::Start {
        super::demo_settings::start()
    }
    fn tools(&self, _: &Captain, _: &ProjectService) -> (Vec<String>, Vec<String>) {
        super::demo_settings::tools()
    }
    fn offers_models(&self) -> bool {
        true
    }
    fn models(&self) -> Option<super::models::Catalog> {
        Some(super::models::demo())
    }
}

fn stamp(ago_min: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::minutes(ago_min)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn user(text: &str, ago: i64) -> Value {
    json!({"role":"user","content":text,"author_kind":"user","finishedAt":stamp(ago)})
}

fn said(text: &str, ago: i64) -> Value {
    json!({"role":"assistant","content":text,"finishedAt":stamp(ago)})
}

fn call(id: &str, name: &str, args: Value, result: &str) -> [Value; 2] {
    [json!({"role":"assistant","content":"","tool_calls":[{"id":id,"name":name,"arguments":args.to_string()}]}), json!({"role":"tool","tool_call_id":id,"content":result})]
}

fn conv(v: Value) -> Conversation {
    let mut base = json!({"title":"T","created_at":stamp(600),"updated_at":stamp(5),"kind":"captain","messages":[]});
    for (k, val) in v.as_object().into_iter().flatten() {
        base[k] = val.clone();
    }
    serde_json::from_value(base).expect("conversation")
}

fn plan(second: &str) -> Value {
    json!({"title":"Ship the release","steps":[{"text":"Collect changes","status":"done","member":"Changelog"},{"text":"Tag the build","status":second,"member":"Tagger"}]})
}

impl Bench {
    fn store(&self, id: &str) -> &ProjectService {
        if self.service.get_conversation(id).is_ok() { &self.service } else { &self.other }
    }

    /// Start routines a phone ran. The seeded team never finishes on its own, so
    /// these don't wait for it as they would on a real host.
    fn routines(&self) {
        let dir = &self.service.data_dir;
        for w in db::wakes(dir).unwrap_or_default().into_iter().filter(|w| w.kind == "routine") {
            let Ok(Some(owner)) = db::get(dir, &w.captain_id) else { continue };
            let store = self.store(&owner.id);
            let Ok(mut c) = store.get_conversation(&owner.id) else { continue };
            if self.busy(&owner.id) || !db::take_wake(dir, w.id).unwrap_or(false) {
                continue;
            }
            let text = format!("[Scheduled routine.]\n\n{}", w.prompt);
            c.messages.push(json!({"role":"user","content":text,"author_kind":"routine","author_name":w.label,"author_id":w.source,"finishedAt":stamp(0)}));
            if store.save_conversation(&c).is_ok() && self.start(&owner, &c, &w.prompt, "").is_ok() {
                let _ = db::routine_status(dir, &w.source, "Running", None);
            }
        }
    }

    fn settings(&self, id: &str) -> crate::Result<()> {
        use super::demo_settings as sample;
        let dir = &self.service.data_dir;
        if let Some(mut o) = db::get(dir, id)? {
            o.settings = sample::settings();
            db::save(dir, &o)?;
        }
        for m in sample::memories() {
            db::remember(dir, id, "", &m)?;
        }
        for mut r in sample::routine_rows(id) {
            db::put_routine(dir, &mut r)?;
        }
        let (m, run) = sample::sample_macro(id, &self.service.project.to_string_lossy());
        db::put_macro(dir, &m, 0)?;
        db::open_macro_run(dir, &run)
    }

    fn append(&self, id: &str, rows: Vec<Value>) {
        let _w = lock(&self.write);
        let store = self.store(id);
        if let Ok(mut c) = store.get_conversation(id) {
            c.messages.extend(rows.iter().cloned());
            c.updated_at = stamp(0);
            let _ = store.save_conversation(&c);
        }
        live::saved(id, &rows);
    }

    fn captain(&self, id: &str, name: &str, color: &str, messages: Vec<Value>) -> crate::Result<()> {
        self.service.save_conversation(&conv(json!({"id":id,"title":name,"messages":messages,"model":"grok-4.7","effort":"high","context_window":256000})))?;
        let mut o = db::ensure(&self.service.data_dir, id, name, &self.service.project.to_string_lossy())?;
        o.color = color.into();
        o.avatar = "wave".into();
        o.seed = 42;
        db::save(&self.service.data_dir, &o)?;
        Ok(())
    }

    fn member(&self, id: &str, name: &str, role: &str, report: Option<&str>) -> crate::Result<()> {
        let mut messages = vec![json!({"role":"user","content":format!("Please do the {name} work."),"author_kind":"captain","author_name":"Captain","author_id":""})];
        messages.extend(call("m1", "read_file", json!({"path":"docs/changes.md"}), "raw"));
        if let Some(r) = report {
            messages.push(json!({"role":"assistant","content":r}));
        }
        self.service.save_conversation(&conv(json!({"id":id,"title":name,"kind":"teammate","parent_id":"real-orion","instructions":format!("role:{role}"),"created_at":stamp(30),"updated_at":stamp(20),"messages":messages})))
    }

    fn working(&self, id: &'static str, name: &'static str, approval: Option<&str>) -> crate::Result<()> {
        self.member(id, name, "builder", None)?;
        let dir = self.service.data_dir.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        crate::captain::enlist_member("real-orion", id, name, cancel.clone());
        db::put_member(&dir, &LiveMember { id: id.into(), captain_id: "real-orion".into(), name: name.into(), role: "builder".into(), status: "Using git_log".into(), started_at: db::now_ms() - 60_000 })?;
        let mut ask = String::new();
        if let Some(action) = approval {
            let mut a = db::Approval { captain_id: "real-orion".into(), member_id: id.into(), who: name.into(), action: action.into(), ..Default::default() };
            db::open_approval(&dir, &mut a)?;
            ask = a.id;
        }
        let me = self.me.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(100));
            let Some(b) = me.upgrade() else { return };
            let report = if cancel.load(Ordering::SeqCst) {
                "Stopped."
            } else if !ask.is_empty() && matches!(db::approval_state(&dir, &ask), Ok(Some(_))) {
                "Tagged the build."
            } else {
                continue;
            };
            let _ = db::close_approval(&dir, &ask);
            b.append(id, vec![json!({"role":"assistant","content":report})]);
            b.append("real-orion", vec![json!({"role":"assistant","content":report,"author_kind":"teammate","author_name":name,"author_id":id,"finishedAt":stamp(0)})]);
            crate::captain::forget_member("real-orion", id);
            db::drop_member(&dir, id);
            live::touch();
            return;
        });
        Ok(())
    }

    fn seed(&self) -> crate::Result<()> {
        let dir = &self.service.data_dir;
        let root = self.service.project.to_string_lossy().to_string();
        let mut m: Vec<Value> = (0..50).map(|i| if i % 2 == 0 { user(&format!("Old question {i}"), 500 - i) } else { said(&format!("Old answer {i}"), 500 - i) }).collect();
        std::fs::create_dir_all(self.service.project.join("docs"))?;
        std::fs::write(self.service.project.join("docs/changes.md"), "# Changes\n\n- Faster search\n- Fixed the login redirect\n\nSee [rollback](rollback.md).\n")?;
        std::fs::write(self.service.project.join("docs/rollback.md"), "# Rollback\n\nDeploy the previous tag.\n")?;
        let folder = dir.join("attachments/real-orion");
        std::fs::create_dir_all(&folder)?;
        std::fs::write(folder.join("brief.md"), "# Release brief\n\nShip before Friday.\n")?;
        let mut asked = user("Ship the release.", 40);
        asked["images"] = json!([{"id":"brief","path":folder.join("brief.md"),"name":"brief.md","kind":"file"}]);
        m.push(asked);
        m.extend(call("c1", "assign", json!({"name":"Changelog","role":"scout","task":"Please do the Changelog work.","goal":"Ship the release"}), "Changelog started.\nMember id: real-m1"));
        m.extend(call("c2", "set_plan", plan("active"), "Plan shown: 1 of 2 steps done."));
        m.push(json!({"role":"assistant","content":"Working.","author_kind":"teammate","author_name":"Changelog","author_id":"real-m1","finishedAt":stamp(30)}));
        m.push(json!({"role":"assistant","content":format!("Collected **12 changes** in {root}/docs/changes.md."),"author_kind":"teammate","author_name":"Changelog","author_id":"real-m1","finishedAt":stamp(20)}));
        for (i, card) in [
            json!({"kind":"stats","title":"Release","note":"Since last week","stats":[{"label":"Changes","value":12,"change":"+3","tone":"good"}]}),
            json!({"kind":"chart","title":"Commits","chart":"line","unit":"$","points":[{"label":"Mon","value":3},{"label":"Tue","value":9}]}),
            json!({"kind":"findings","title":"Risks","action":"Check","findings":[{"title":"No rollback","detail":"Add one.","severity":"high","path":"deploy.sh:4"}]}),
            json!({"kind":"files","title":"Touched","files":[{"path":"docs/changes.md","note":"New section"}]}),
        ]
        .into_iter()
        .enumerate()
        {
            m.extend(call(&format!("k{i}"), "show_card", card, "Card shown."));
        }
        m.extend(call("c3", "run_command", json!({"command":"make","description":"Build the release"}), "ok"));
        std::fs::write(folder.join("shot.png"), super::images::sample(1200, 750))?;
        let mut shot = call("c5", "browser_screenshot", json!({"url":"http://localhost:5173/"}), "Captured http://localhost:5173/ (1200×750).");
        shot[1]["images"] = json!([{"id":"shot","path":folder.join("shot.png"),"name":"localhost.png","width":1200,"height":750}]);
        m.extend(shot);
        let mut close = call("c4", "suggest_replies", json!({"replies":["Publish it"],"reply":"Ready to tag."}), "They will appear under your reply.");
        close[0]["content"] = json!("Draft: ready to tag.");
        m.extend(close);
        m.push(said("Ready to tag.", 10));
        self.captain("real-orion", "Orion", "tide", m)?;
        db::log(dir, "real-orion", "done", "Ready", true)?;
        self.settings("real-orion")?;
        self.member("real-m1", "Changelog", "scout", Some("Collected 12 changes in `docs/changes.md`."))?;
        self.working("real-m2", "Tagger", Some("git tag v2"))?;
        self.working("real-m3", "Watcher", None)?;

        let ask = json!({"question":"Which regions?","options":["EU","US"],"details":["Frankfurt","Virginia"],"recommended":"eu","multiple":true});
        let q = vec![
            json!({"role":"user","content":"[Scheduled routine.]\n\nRoutine \"Nightly\": Check regions.","author_kind":"routine","author_name":"Nightly","finishedAt":stamp(15)}),
            json!({"role":"assistant","content":"","tool_calls":[{"id":"q1","name":"ask_user","arguments":ask.to_string()}]}),
            crate::captain::question_message("Which regions?"),
        ];
        self.captain("real-vega", "Vega", "dusk", q)?;
        db::set_needs_you(dir, "real-vega", true)?;
        let mut hidden = db::Approval { captain_id: "real-vega".into(), who: "Vega".into(), action: "deploy --token $(cat notes.txt)".into(), ..Default::default() };
        db::open_approval(dir, &mut hidden)?;
        db::put_child(dir, "real-vega", &db::Child { parent_captain_id: "real-orion".into(), phase: db::CHILD_ACTIVE.into(), summary: String::new() })?;
        Ok(())
    }
}

impl Host for Bench {
    fn data_dir(&self) -> PathBuf {
        self.service.data_dir.clone()
    }
    fn open(&self, c: &Captain) -> Option<ProjectService> {
        Some(if std::path::Path::new(&c.home) == self.other.project { self.other.clone() } else { self.service.clone() })
    }
    fn busy(&self, id: &str) -> bool {
        lock(&self.turns).contains_key(id)
    }
    fn cancel(&self, id: &str) {
        if let Some(stop) = lock(&self.turns).remove(id) {
            stop.store(true, Ordering::SeqCst);
        }
        live::end(id);
    }
    fn start(&self, owner: &Captain, c: &Conversation, prompt: &str, _: &str) -> crate::Result<()> {
        let id = owner.id.clone();
        let mut row = c.clone();
        if crate::captain::settle_ask(&mut row.messages, prompt) {
            self.store(&id).save_conversation(&row)?;
        }
        db::set_needs_you(&self.service.data_dir, &id, false)?;
        let stop = Arc::new(AtomicBool::new(false));
        lock(&self.turns).insert(id.clone(), stop.clone());
        live::begin(&id);
        let (me, reply) = (self.me.clone(), format!("Scripted answer to {prompt}"));
        std::thread::spawn(move || {
            let wait = || {
                std::thread::sleep(me.upgrade().map_or(Duration::ZERO, |b| b.pace));
                me.upgrade().filter(|_| !stop.load(Ordering::SeqCst))
            };
            live::status(&id, "Waiting for the model");
            let args = json!({"command":"make check","description":"Check the build"});
            live::tool(&id, "t1", "run_command", &args.to_string());
            live::status(&id, "Running Check the build — raw output");
            for _ in 0..16 {
                if wait().is_none() {
                    return;
                }
            }
            let Some(b) = wait() else { return };
            b.append(&id, call("t1", "run_command", args, "ok").to_vec());
            live::status(&id, "Waiting for the model");
            for word in reply.split_inclusive(' ') {
                live::delta(&id, word);
                if wait().is_none() {
                    return;
                }
            }
            for _ in 0..10 {
                if wait().is_none() {
                    return;
                }
            }
            b.append(&id, vec![said(&reply, 0)]);
            let _ = db::log(&b.service.data_dir, &id, "done", &reply, true);
            for r in db::routines(&b.service.data_dir, &id).unwrap_or_default().iter().filter(|r| r.last_status == "Running") {
                let _ = db::routine_status(&b.service.data_dir, &r.id, "Reported", None);
            }
            lock(&b.turns).remove(&id);
            live::end(&id);
        });
        Ok(())
    }
}

/// The backend and the folder to remove afterwards.
pub(crate) fn start(pace: Duration) -> crate::Result<(Captains, PathBuf)> {
    let root = std::env::temp_dir().join(super::crypto::random_id("twanagent-mobile-demo"));
    let service = crate::open_server(&root.join("release"), &root.join("data"))?;
    let other = crate::open_server(&root.join("infra"), &root.join("data"))?;
    let places = [&service, &other].map(|s| super::settings::Place { home: s.project.to_string_lossy().into(), name: String::new() }).to_vec();
    let bench = Arc::new_cyclic(|me| Bench { me: me.clone(), service, other, turns: Mutex::default(), write: Mutex::default(), pace });
    bench.seed()?;
    let weak = Arc::downgrade(&bench);
    std::thread::spawn(move || {
        while let Some(b) = weak.upgrade() {
            bridge::deliver(b.as_ref(), &b.service.data_dir);
            b.routines();
            drop(b);
            std::thread::sleep(Duration::from_millis(200));
        }
    });
    Ok((Captains::over(bench, Box::new(Plain(places))), root))
}
