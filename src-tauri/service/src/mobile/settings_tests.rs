use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use super::captains::{Captains, Platform};
use super::clean::Cleaner;
use super::models::{self, Catalog, Start};
use super::proto::{Backend, Call, Reply};
use super::settings::{Ask, Place};
use crate::captain_db as db;
use crate::captain_runtime::{self as runtime, Host};
use crate::{Conversation, ProjectService};

struct Bench(PathBuf);

impl Host for Bench {
    fn data_dir(&self) -> PathBuf {
        self.0.clone()
    }
    fn open(&self, c: &db::Captain) -> Option<ProjectService> {
        let p = Path::new(&c.home);
        p.is_dir().then(|| crate::open_server(p, &self.0).ok()).flatten()
    }
    fn busy(&self, _: &str) -> bool {
        false
    }
    fn start(&self, _: &db::Captain, _: &Conversation, _: &str, _: &str) -> crate::Result<()> {
        Ok(())
    }
    fn cancel(&self, _: &str) {}
}

#[derive(Clone, Default)]
struct Faults {
    profile: Arc<AtomicBool>,
    model: Arc<AtomicBool>,
}

struct Side {
    places: Vec<Place>,
    faults: Faults,
    server: bool,
}

impl Platform for Side {
    fn cleaner(&self, c: Cleaner) -> Cleaner {
        c.with_home("/Users/someone")
    }
    fn offers_models(&self) -> bool {
        true
    }
    fn models(&self) -> Option<Catalog> {
        Some(models::demo())
    }
    fn places(&self) -> Vec<Place> {
        self.places.clone()
    }
    fn start(&self) -> Start {
        Start { models: vec!["deepseek-flash".into(), "grok-4.6".into()], effort: "low".into(), context_window: Some(500_000) }
    }
    fn tools(&self, _: &db::Captain, _: &ProjectService) -> (Vec<String>, Vec<String>) {
        (vec!["review".into(), "deploy".into()], vec!["github".into()])
    }
    fn control(&self, dir: &Path, home: &str, service: &ProjectService, req: &Value) -> crate::Result<Value> {
        if req["op"] == "save" && self.faults.profile.load(Ordering::SeqCst) {
            return Err(crate::Error::Other("disk on fire at /Users/someone/x".into()));
        }
        if self.server {
            return runtime::server_control(service, req);
        }
        runtime::control(dir, home, req, &|| (vec!["review".into(), "deploy".into()], vec!["github".into()]))
    }
    fn choose_model(&self, dir: &Path, owner: &db::Captain, service: &ProjectService, req: &Value) -> Result<(), String> {
        if self.faults.model.load(Ordering::SeqCst) {
            return Err("no".into());
        }
        runtime::choose_model(dir, &service.store_dir, &owner.id, req).map(|_| ()).map_err(|e| e.to_string())
    }
}

struct Rig {
    _root: tempfile::TempDir,
    dir: PathBuf,
    places: Vec<Place>,
    faults: Faults,
    b: Captains,
}

fn rig(server: bool) -> Rig {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("data");
    std::fs::create_dir_all(&dir).unwrap();
    let places: Vec<Place> = [("one/app", "app"), ("two/app", "app"), ("site", "Website")]
        .iter()
        .map(|(p, n)| {
            let at = root.path().join(p);
            std::fs::create_dir_all(&at).unwrap();
            Place { home: at.to_string_lossy().into(), name: (*n).into() }
        })
        .collect();
    let faults = Faults::default();
    let b = Captains::over(Arc::new(Bench(dir.clone())), Box::new(Side { places: places.clone(), faults: faults.clone(), server }));
    Rig { _root: root, dir, places, faults, b }
}

fn ask(b: &dyn Backend, method: &str, p: Value) -> Result<Value, String> {
    let mut a = Ask::parse(method, p).map_err(|e| e.code)?;
    // The relay carries it as JSON.
    if let Ask::Create { key, captain } = &mut a {
        *key = format!("dev:{}", captain.client_id);
    }
    let call: Call = serde_json::from_value(json!(Call::Settings { ask: a })).unwrap();
    let reply = b.call(call).map_err(|e| e.code)?;
    let Reply::Settings(out) = serde_json::from_value(json!(reply)).unwrap() else { panic!() };
    Ok(out.body())
}

impl Rig {
    fn ok(&self, m: &str, p: Value) -> Value {
        ask(&self.b, m, p.clone()).unwrap_or_else(|e| panic!("{m} {p}: {e}"))
    }
    fn no(&self, m: &str, p: Value) -> String {
        ask(&self.b, m, p).unwrap_err()
    }
    fn project(&self, i: usize) -> String {
        self.ok("captain.setup", json!({}))["projects"][i]["id"].as_str().unwrap().into()
    }
    fn make(&self, name: &str) -> String {
        let out = self.ok("captain.create", json!({"client_id":name,"name":name,"project_id":self.project(0)}));
        out["captain"]["id"].as_str().unwrap().into()
    }
    fn store(&self) -> ProjectService {
        crate::open_server(Path::new(&self.places[0].home), &self.dir).unwrap()
    }
    fn owner(&self, id: &str) -> db::Captain {
        db::get(&self.dir, id).unwrap().unwrap()
    }
    fn edit(&self, id: &str, f: impl FnOnce(&mut db::Captain)) {
        let mut o = self.owner(id);
        f(&mut o);
        db::save(&self.dir, &o).unwrap();
    }
    fn patch(&self, id: &str, p: Value) -> Result<Value, String> {
        ask(&self.b, "captain.update_settings", json!({"captain_id":id,"patch":p}))
    }
}

#[test]
fn captains_are_created_once_in_offered_projects() {
    for server in [false, true] {
        let r = rig(server);
        let setup = r.ok("captain.setup", json!({}));
        let names: Vec<&str> = setup["projects"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["app (one)", "app (two)", "Website"]);
        assert_eq!(setup["default_model"], "grok-4.6");
        assert!(!setup.to_string().contains(&r.places[0].home));
        assert_eq!(r.no("captain.create", json!({"client_id":"x","name":"A","project_id":r.places[0].home})), "not_found");
        assert_eq!(r.no("captain.create", json!({"client_id":"x","name":"A","project_id":r.project(0),"rules":{}})), "invalid");
        assert_eq!(r.no("captain.create", json!({"client_id":"x","name":"  ","project_id":r.project(0)})), "invalid");
        assert_eq!(r.no("captain.create", json!({"client_id":"x","name":"A","project_id":r.project(0),"model":"nope"})), "not_found");
        assert_eq!(r.no("captain.create", json!({"client_id":"x","name":"A","project_id":r.project(0),"routine":{"prompt":"p","trigger":"once 2001-01-01 09:00","quiet":false}})), "invalid");

        let req = json!({"client_id":"k1","name":" Ada ","project_id":r.project(0),"job":"Watch CI","utc_offset_minutes":120,"routine":{"prompt":"Check CI","trigger":"daily 09:00","quiet":true}});
        let out = r.ok("captain.create", req.clone());
        assert!(out.get("warning").is_none());
        let id = out["captain"]["id"].as_str().unwrap().to_string();
        assert_eq!((&out["captain"]["name"], &out["captain"]["color_id"], &out["captain"]["avatar"]), (&json!("Ada"), &json!("blue"), &json!("wave")));
        assert!(out["captain"]["seed"].as_i64().unwrap() > 0);
        let row = r.store().get_conversation(&id).unwrap();
        assert_eq!((row.kind.as_str(), row.title.as_str(), row.model.as_deref(), row.effort.as_deref(), row.context_window), ("captain", "Ada", Some("grok-4.6"), Some("low"), Some(500_000)));
        assert!(row.permission.unwrap_or_default().is_empty());
        let o = r.owner(&id);
        assert_eq!((o.settings.job.as_str(), o.settings.offset, o.home.as_str()), ("Watch CI", Some(120), r.places[0].home.as_str()));
        let rt = &db::routines(&r.dir, &id).unwrap()[0];
        assert_eq!((rt.title.as_str(), rt.offset, rt.quiet, rt.enabled), ("Check CI", 120, true, true));
        assert!(db::phone_mark(&r.dir, &id).unwrap().made);
        assert!(r.b.call(Call::View { captain_id: id.clone() }).is_ok());

        // A restarted host still knows the request.
        let again = Captains::over(Arc::new(Bench(r.dir.clone())), Box::new(Side { places: vec![], faults: Faults::default(), server }));
        assert_eq!(ask(&again, "captain.create", req).unwrap()["captain"]["id"], json!(id));
        assert_eq!(db::list(&r.dir).unwrap().len(), 1);

        r.faults.profile.store(true, Ordering::SeqCst);
        assert_eq!(r.no("captain.create", json!({"client_id":"k2","name":"B","project_id":r.project(0)})), "unavailable");
        assert_eq!(r.store().list_conversations().unwrap().len(), 1);
        r.faults.profile.store(false, Ordering::SeqCst);
        r.faults.model.store(true, Ordering::SeqCst);
        let out = r.ok("captain.create", json!({"client_id":"k2","name":"B","project_id":r.project(0),"color_id":"rose","seed":0}));
        assert!(out["warning"].as_str().unwrap().contains("model"));
        assert_eq!((&out["captain"]["color_id"], &out["captain"]["seed"]), (&json!("rose"), &json!(0)));
    }
}

#[test]
fn patches_merge_and_are_checked_whole() {
    let r = rig(false);
    let id = r.make("Ada");
    r.edit(&id, |o| {
        o.settings.last_permission = "read-only".into();
        o.settings.role_models.insert("wake".into(), db::RoleModel { model: "retired-1".into(), effort: "low".into(), context_window: Some(9) });
        o.settings.skills = Some(vec!["old".into(), "/Users/someone/skill".into()]);
    });
    let c = r.ok("captain.settings", json!({"captain_id":id}));
    assert_eq!(c["skills"], json!(["old"]));
    assert!(c["connectors"].is_null() && c["max_followups"].is_null() && c["max_members"].is_null() && c.get("locked").is_none());
    assert!(!c.to_string().contains("last_"));
    assert_eq!(r.ok("captain.tools", json!({"captain_id":id})), json!({"skills":["review","deploy"],"connectors":["github"]}));

    for (bad, code) in [
        (json!({"name":"New","home":"/"}), "invalid"),
        (json!({"name":"New","model":"x"}), "invalid"),
        (json!({"name":"New","last_permission":"full"}), "invalid"),
        (json!({"name":"New","rules":{"shell":"yes"}}), "invalid"),
        (json!({"name":"New","rules":{"other":"ask"}}), "invalid"),
        (json!({"name":"New","max_followups":13}), "invalid"),
        (json!({"name":"New","max_members":0}), "invalid"),
        (json!({"name":"New","seed":2147483648i64}), "invalid"),
        (json!({"name":"New","color_id":"pink"}), "invalid"),
        (json!({"name":"New","muted":null}), "invalid"),
        (json!({"name":"New","skills":["nope"]}), "invalid"),
        (json!({"name":"New","role_models":{"boss":null}}), "invalid"),
        (json!({"name":"New","role_models":{"scout":{"model":"nope","effort":""}}}), "not_found"),
        (json!({"name":"New","role_models":{"scout":{"model":"","effort":"warp"}}}), "invalid"),
        (json!({"name":"New","rules":{"allow_commands":vec!["a"; 51]}}), "invalid"),
        (json!([]), "invalid"),
    ] {
        assert_eq!(r.patch(&id, bad.clone()).unwrap_err(), code, "{bad}");
    }
    assert_eq!(r.owner(&id).name, "Ada");

    let before = db::phone_mark(&r.dir, &id).unwrap();
    r.patch(&id, json!({"rules":{"shell":"ask","allow_commands":[" make ","make",""]},"max_members":4,"max_followups":0})).unwrap();
    let mid = db::phone_mark(&r.dir, &id).unwrap();
    assert!(mid.rev > before.rev && mid.look == before.look);
    let c = r.ok("captain.update_settings", json!({"captain_id":id,"utc_offset_minutes":-300,"patch":{
        "name":"Grace","color_id":"aurora","seed":7,"job":"Hi","muted":true,"max_followups":null,
        "rules":{"edits":"deny"},"skills":["old","review"],"connectors":[],
        "role_models":{"scout":{"model":"grok-4.5","effort":"xhigh"},"builder":{"model":"","effort":"medium"},"wake":{"model":"retired-1","effort":"low"}}}}));
    assert_eq!((&c["captain"]["name"], &c["captain"]["color_id"], &c["captain"]["seed"]), (&json!("Grace"), &json!("aurora"), &json!(7)));
    assert_eq!((&c["rules"]["shell"], &c["rules"]["edits"], &c["rules"]["allow_commands"]), (&json!("ask"), &json!("deny"), &json!(["make"])));
    assert!(c["max_followups"].is_null() && c["max_members"] == 4 && c["muted"] == true);
    assert_eq!(c["role_models"]["scout"], json!({"model":"grok-4.5","effort":"high"}));
    assert_eq!(c["role_models"]["builder"], json!({"model":"","effort":"medium"}));
    let o = r.owner(&id);
    assert_eq!(o.settings.role_models["scout"].context_window, Some(256_000));
    assert_eq!(o.settings.role_models["wake"].context_window, Some(9));
    assert_eq!(o.settings.skills.unwrap(), ["/Users/someone/skill", "old", "review"]);
    assert_eq!((o.settings.offset, o.settings.last_permission.as_str()), (Some(-300), "read-only"));
    assert_eq!(r.store().get_conversation(&id).unwrap().title, "Grace");
    assert!(db::phone_mark(&r.dir, &id).unwrap().look > mid.look);
    let c = r.patch(&id, json!({"skills":null,"role_models":{"wake":null}})).unwrap();
    assert!(c["skills"].is_null() && c["role_models"].get("wake").is_none());
}

#[test]
fn scrubbed_text_is_locked_and_home_round_trips() {
    let r = rig(false);
    let id = r.make("Ada");
    r.edit(&id, |o| {
        o.settings.job = "Watch /Users/someone/notes".into();
        o.settings.rules.ask_commands = vec!["deploy --token abcdef123".into()];
    });
    let c = r.ok("captain.settings", json!({"captain_id":id}));
    assert_eq!(c["job"], "Watch ~/notes");
    assert_eq!(c["locked"], json!(["rules.ask_commands"]));
    assert!(!c.to_string().contains("abcdef123"));
    assert_eq!(r.patch(&id, json!({"rules":{"ask_commands":[]}})).unwrap_err(), "forbidden");
    r.patch(&id, json!({"job":"Watch ~/notes and ~/todo","rules":{"shell":"allow"}})).unwrap();
    let o = r.owner(&id);
    assert_eq!(o.settings.job, "Watch /Users/someone/notes and /Users/someone/todo");
    assert_eq!(o.settings.rules.ask_commands, ["deploy --token abcdef123"]);

    let m = db::remember(&r.dir, &id, "", "api_key=supersecret1").unwrap();
    let c = r.ok("captain.settings", json!({"captain_id":id}));
    assert_eq!(c["memories"][0]["locked"], true);
    assert_eq!(r.no("captain.memory_save", json!({"captain_id":id,"memory_id":m.id,"text":"x"})), "forbidden");
    assert_eq!(r.ok("captain.memory_delete", json!({"captain_id":id,"memory_id":m.id})), json!({"memories":[]}));

    let rt = crate::captain_routines::save_routine(&r.dir, db::Routine { captain_id: id.clone(), title: "T".into(), prompt: "use password=hunter22".into(), trigger: "every 1h".into(), enabled: true, ..Default::default() }).unwrap();
    assert_eq!(r.no("captain.routine_save", json!({"captain_id":id,"routine_id":rt.id,"prompt":"x"})), "forbidden");
    let out = r.ok("captain.routine_save", json!({"captain_id":id,"routine_id":rt.id,"trigger":"every 2h","title":"U"}));
    assert_eq!(out["routines"][0]["locked"], json!(["prompt"]));
    assert_eq!(db::routines(&r.dir, &id).unwrap()[0].prompt, "use password=hunter22");
}

#[test]
fn memories_and_routines_stay_with_their_captain() {
    let r = rig(true);
    let (a, b) = (r.make("A"), r.make("B"));
    let m = r.ok("captain.memory_save", json!({"captain_id":a,"text":" one "}))["memories"][0]["id"].clone();
    assert_eq!(r.ok("captain.memory_save", json!({"captain_id":a,"memory_id":m,"text":"two"}))["memories"][0]["text"], "two");
    assert_eq!(r.no("captain.memory_save", json!({"captain_id":b,"memory_id":m,"text":"x"})), "not_found");
    assert_eq!(r.no("captain.memory_delete", json!({"captain_id":b,"memory_id":m})), "not_found");
    for i in 1..db::MAX_MEMORIES {
        db::remember(&r.dir, &a, "", &format!("m{i}")).unwrap();
    }
    assert_eq!(r.no("captain.memory_save", json!({"captain_id":a,"text":"more"})), "conflict");

    assert_eq!(r.no("captain.routine_save", json!({"captain_id":a,"prompt":"p"})), "invalid");
    assert_eq!(r.no("captain.routine_save", json!({"captain_id":a,"prompt":"p","trigger":"every 1m"})), "invalid");
    let out = r.ok("captain.routine_save", json!({"captain_id":a,"prompt":"Check\nmore","trigger":"every 120m","utc_offset_minutes":60}));
    let rt = &out["routines"][0];
    assert_eq!((&rt["title"], &rt["trigger"], &rt["enabled"], &rt["quiet"], &rt["utc_offset_minutes"]), (&json!("Check"), &json!("every 2h"), &json!(true), &json!(false), &json!(60)));
    assert!(rt["next_run"].is_i64() && rt.get("last_run").is_none() && rt.get("last_status").is_none());
    assert_eq!(r.owner(&a).settings.offset, Some(60));
    let rid = rt["id"].clone();
    for m in ["captain.routine_delete", "captain.routine_run"] {
        assert_eq!(r.no(m, json!({"captain_id":b,"routine_id":rid})), "not_found");
    }
    assert_eq!(r.no("captain.routine_save", json!({"captain_id":b,"routine_id":rid,"enabled":false})), "not_found");
    let out = r.ok("captain.routine_save", json!({"captain_id":a,"routine_id":rid,"enabled":false,"utc_offset_minutes":0}));
    assert_eq!((&out["routines"][0]["utc_offset_minutes"], &out["routines"][0]["prompt"]), (&json!(60), &json!("Check\nmore")));
    assert!(out["routines"][0].get("next_run").is_none());
    let out = r.ok("captain.routine_save", json!({"captain_id":a,"routine_id":rid,"enabled":true,"trigger":"ci_failed","utc_offset_minutes":30}));
    assert_eq!(out["routines"][0]["utc_offset_minutes"], 30);
    assert!(out["routines"][0].get("next_run").is_none());
    let out = r.ok("captain.routine_run", json!({"captain_id":a,"routine_id":rid}));
    assert_eq!(out["routines"][0]["last_status"], "Queued");
    for _ in 1..db::MAX_ROUTINES {
        r.ok("captain.routine_save", json!({"captain_id":a,"prompt":"p","trigger":"new_pr"}));
    }
    assert_eq!(r.no("captain.routine_save", json!({"captain_id":a,"prompt":"p","trigger":"new_pr"})), "conflict");
    assert_eq!(r.ok("captain.routine_delete", json!({"captain_id":a,"routine_id":rid}))["routines"].as_array().unwrap().len(), 19);

    let (mut mac, run) = super::demo_settings::sample_macro(&a, &r.places[0].home);
    mac.steps[0].title = "npm run build".into();
    db::put_macro(&r.dir, &mac, 0).unwrap();
    db::open_macro_run(&r.dir, &run).unwrap();
    let c = r.ok("captain.settings", json!({"captain_id":a}));
    assert_eq!(c["macros"][0]["steps"][0], json!({"title":"Shell command","type":"shell"}));
    assert_eq!(c["macros"][0]["last_run"]["status"], "done");
    assert!(!c.to_string().contains("npm run build") && !c.to_string().contains("deploy.sh"));
    assert_eq!(r.ok("captain.settings", json!({"captain_id":b}))["macros"], json!([]));

    let listed = runtime::server_control(&r.store(), &json!({"op":"list"})).unwrap();
    assert!(listed["phone"][&a]["rev"].as_i64().unwrap() > 0);
    let kept = runtime::server_control(&r.store(), &json!({"op":"save","id":a,"name":"Stale","seen_look":0})).unwrap();
    assert_eq!(kept["captain"]["name"], "A");
    let seen = kept["phone"]["look"].clone();
    assert_eq!(runtime::server_control(&r.store(), &json!({"op":"save","id":a,"name":"A2","seen_look":seen})).unwrap()["captain"]["name"], "A2");

    db::put_child(&r.dir, &b, &db::Child { parent_captain_id: a.clone(), phase: db::CHILD_CLOSED.into(), summary: String::new() }).unwrap();
    assert_eq!(r.no("captain.settings", json!({"captain_id":b})), "not_found");
    r.edit(&a, |o| o.remote = true);
    assert_eq!(r.no("captain.settings", json!({"captain_id":a})), "not_found");
}

#[test]
fn the_demo_serves_settings() {
    let d = super::demo::Demo::new(std::time::Duration::from_millis(1));
    let c = ask(&d, "captain.settings", json!({"captain_id":"demo-atlas"})).unwrap();
    assert_eq!(c["memories"].as_array().unwrap().iter().filter(|m| m["locked"] == true).count(), 1);
    assert_eq!(c["routines"].as_array().unwrap().len(), 3);
    assert_eq!(c["macros"][0]["steps"].as_array().unwrap().len(), 3);
    assert!(c.get("locked").is_none());
    let s = ask(&d, "captain.setup", json!({})).unwrap();
    let req = json!({"client_id":"1","name":"New","project_id":s["projects"][1]["id"]});
    let made = ask(&d, "captain.create", req.clone()).unwrap();
    assert_eq!(ask(&d, "captain.create", req).unwrap(), made);
    assert_eq!(made["captain"]["project"], "website");
    let id = made["captain"]["id"].clone();
    ask(&d, "captain.update_settings", json!({"captain_id":id,"patch":{"name":"Newer","max_members":3}})).unwrap();
    assert_eq!(ask(&d, "captain.settings", json!({"captain_id":id})).unwrap()["captain"]["name"], "Newer");
    let out = ask(&d, "captain.routine_run", json!({"captain_id":"demo-atlas","routine_id":c["routines"][0]["id"]})).unwrap();
    assert_eq!(out["routines"][0]["last_status"], "Running");
}
