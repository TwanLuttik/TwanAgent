//! Captain settings over the runtime, through the calls the desktop makes.

use std::sync::OnceLock;

use serde_json::json;

use super::super::settings::{self, Answer, Ask, Change, Desk, Fresh, Held, Place};
use super::*;
use crate::captain_macros as macros;

/// Keeps project ids opaque and valid for as long as this process runs.
fn salt() -> &'static [u8; 16] {
    static SALT: OnceLock<[u8; 16]> = OnceLock::new();
    SALT.get_or_init(super::super::crypto::random::<16>)
}

impl Captains {
    pub(super) fn settings(&self, ask: Ask) -> RpcResult<Answer> {
        let host = self.host()?;
        let _one = (!ask.reads()).then(|| lock(&self.editing));
        let mut desk = Real { b: self, dir: host.data_dir(), host, found: None, clean: None };
        settings::handle(&mut desk, ask)
    }
}

struct Real<'a> {
    b: &'a Captains,
    host: Arc<dyn Host>,
    dir: PathBuf,
    found: Option<Found>,
    clean: Option<Cleaner>,
}

impl Real<'_> {
    fn find(&mut self, id: &str) -> RpcResult<&Found> {
        if self.found.as_ref().is_none_or(|f| f.owner.id != id) {
            let f = self.b.find(id)?;
            if f.owner.child.as_ref().is_some_and(|k| k.phase == db::CHILD_CLOSED) {
                return Err(missing());
            }
            self.found = Some(f);
            self.clean = None;
        }
        self.found.as_ref().ok_or_else(missing)
    }

    fn at(&mut self, id: &str) -> crate::Result<(Owner, ProjectService)> {
        let f = self.find(id).map_err(|_| crate::Error::NotFound("captain not found".into()))?;
        Ok((f.owner.clone(), f.service.clone()))
    }

    fn call(&self, home: &str, service: &ProjectService, req: &Value) -> crate::Result<Value> {
        self.b.platform.control(&self.dir, home, service, req)
    }

    fn act(&mut self, id: &str, mut req: Value) -> crate::Result<Value> {
        let (owner, service) = self.at(id)?;
        req["id"] = json!(id);
        let out = self.call(&owner.home, &service, &req)?;
        self.mark(id, false, false);
        Ok(out)
    }

    fn mark(&self, id: &str, look: bool, made: bool) {
        let _ = db::bump_phone_mark(&self.dir, id, look, made);
        bridge::notify(id);
        self.b.platform.edited(id);
    }

    fn build(&self, key: &str, f: Fresh) -> crate::Result<(String, String)> {
        let id = uuid::Uuid::new_v4().to_string();
        let home = f.place.home.as_str();
        let service = self.host.open(&Owner { id: id.clone(), home: home.into(), ..Default::default() }).ok_or_else(|| crate::Error::Other("the project folder is missing".into()))?;
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let row: Conversation = serde_json::from_value(json!({ "id": id, "title": f.name, "created_at": now, "updated_at": now, "kind": "captain" }))?;
        service.save_conversation(&row)?;
        let made = (|| {
            self.call(home, &service, &json!({ "op": "save", "id": id, "name": f.name, "avatar": "wave", "color": f.color, "seed": f.seed, "settings": f.settings() }))?;
            let owner = db::get(&self.dir, &id)?.ok_or_else(|| crate::Error::NotFound("captain not found".into()))?;
            bridge::note_made(&self.dir, key, &id, "")?;
            Ok::<_, crate::Error>(owner)
        })();
        let owner = match made {
            Ok(o) => o,
            Err(e) => {
                let _ = db::remove(&self.dir, &id);
                let _ = service.delete_conversation(&id);
                bridge::notify(&id);
                return Err(e);
            }
        };
        self.host.created(&owner);
        let say = |what: &str, e: String| eprintln!("mobile gateway: a new captain's {what} was not saved: {}", Cleaner::new("").line(&e, 300));
        let mut no_model = false;
        if let Some(m) = &f.model {
            let req = json!({ "op": "model_set", "id": id, "model": m.model, "effort": m.effort, "context_window": m.context_window });
            if let Err(e) = self.b.platform.choose_model(&self.dir, &owner, &service, &req) {
                say("model", e);
                no_model = true;
            }
        }
        let mut no_routine = false;
        if let Some(r) = &f.routine {
            if let Err(e) = self.call(home, &service, &json!({ "op": "routine_save", "id": id, "routine": r })) {
                say("routine", e.to_string());
                no_routine = true;
            }
        }
        let warning = settings::warning(no_model, no_routine);
        if !warning.is_empty() {
            let _ = bridge::note_made(&self.dir, key, &id, &warning);
        }
        self.mark(&id, true, true);
        Ok((id, warning))
    }
}

impl Desk for Real<'_> {
    fn host_cleaner(&self) -> Cleaner {
        self.b.platform.cleaner(Cleaner::new(""))
    }

    fn places(&mut self) -> RpcResult<Vec<(String, Place)>> {
        let mut seen = HashSet::new();
        Ok(self
            .b
            .platform
            .places()
            .into_iter()
            .filter(|p| !p.home.trim().is_empty() && !p.home.starts_with("twanagent://") && seen.insert(p.home.clone()))
            .take(500)
            .map(|p| (settings::place_id(salt(), &p.home), p))
            .collect())
    }

    fn catalog(&mut self) -> RpcResult<Option<Catalog>> {
        if self.b.platform.offers_models() { self.b.catalog().map(Some) } else { Ok(None) }
    }

    fn start(&mut self) -> models::Start {
        let mut start = self.b.platform.start();
        // Then what captains here already run, newest first.
        let mut all = db::list(&self.dir).unwrap_or_default();
        all.retain(|o| !o.remote && o.child.is_none());
        all.sort_by_key(|o| std::cmp::Reverse(o.created_at));
        start.models.extend(all.into_iter().map(|o| o.settings.last_model).filter(|m| !m.is_empty()));
        start
    }

    fn made(&mut self, key: &str) -> RpcResult<Option<(String, String)>> {
        Ok(bridge::made(&self.dir, key)?)
    }

    fn create(&mut self, key: &str, fresh: Fresh) -> RpcResult<(String, String)> {
        self.build(key, fresh).map_err(|e| {
            let e = settings::explain(&self.host_cleaner(), e);
            if e.code == "not_found" { RpcError::unavailable("The captain couldn't be created. Try again.") } else { e }
        })
    }

    fn cleaner(&mut self, id: &str) -> RpcResult<Cleaner> {
        self.find(id)?;
        if let Some(c) = &self.clean {
            return Ok(c.clone());
        }
        let c = self.b.cleaner(self.found.as_ref().ok_or_else(missing)?);
        self.clean = Some(c.clone());
        Ok(c)
    }

    fn held(&mut self, id: &str) -> RpcResult<Held> {
        let service = self.find(id)?.service.clone();
        let owner = db::get(&self.dir, id)?.ok_or_else(missing)?;
        let row = head(&service, id)?;
        let model = chosen(&owner, &row);
        let mut owner = owner;
        owner.name = name_of(&owner, &row);
        Ok(Held { owner, model, memories: db::memories(&self.dir, id)?, routines: db::routines(&self.dir, id)? })
    }

    fn summary(&mut self, id: &str) -> RpcResult<Captain> {
        let c = self.cleaner(id)?;
        let owner = db::get(&self.dir, id)?.ok_or_else(missing)?;
        let b = self.b;
        let (approvals, members) = (db::approvals(&self.dir)?, db::members(&self.dir, id));
        let f = self.found.as_mut().ok_or_else(missing)?;
        f.owner = owner;
        let row = tail(&f.service, id, 40)?;
        Ok(b.summary(f, &c, &row, &approvals, &members, &super::super::news::Around::load(&f.dir)))
    }

    fn tools(&mut self, id: &str) -> RpcResult<(Vec<String>, Vec<String>)> {
        let (owner, service) = self.at(id)?;
        let reply = self.call(&owner.home, &service, &json!({ "op": "available", "id": id }))?;
        let list = |k: &str| serde_json::from_value::<Vec<String>>(reply[k].clone()).unwrap_or_default();
        Ok((list("skills"), list("connectors")))
    }

    fn macros(&mut self, id: &str) -> (Vec<macros::Macro>, Vec<macros::MacroRun>) {
        let Ok((owner, _)) = self.at(id) else { return Default::default() };
        let all: Vec<macros::Macro> = db::macros(&self.dir, &owner.home).unwrap_or_default().into_iter().filter(|m| m.created_by == id).collect();
        if all.is_empty() {
            return Default::default();
        }
        let mut runs = db::last_macro_runs(&self.dir).unwrap_or_default();
        runs.retain(|r| all.iter().any(|m| m.id == r.macro_id));
        (all, runs)
    }

    fn save(&mut self, id: &str, change: Change) -> crate::Result<()> {
        let (owner, service) = self.at(id)?;
        // First, so a server finds the title already set and leaves the rows alone.
        if let Some(name) = &change.name {
            runtime::retitle(&service, id, name)?;
        }
        if let Err(e) = self.call(&owner.home, &service, &change.request(id)) {
            if change.name.is_some() {
                let _ = runtime::retitle(&service, id, &owner.name);
            }
            return Err(e);
        }
        if change.name.is_some() {
            if let Some(now) = db::get(&self.dir, id)? {
                self.host.created(&now);
            }
        }
        self.mark(id, change.looks(), false);
        Ok(())
    }

    fn save_memory(&mut self, id: &str, memory: &str, text: &str) -> crate::Result<()> {
        self.act(id, json!({ "op": "memory_save", "memory_id": memory, "text": text })).map(|_| ())
    }

    fn drop_memory(&mut self, id: &str, memory: &str) -> crate::Result<()> {
        self.act(id, json!({ "op": "memory_delete", "memory_id": memory })).map(|_| ())
    }

    fn save_routine(&mut self, id: &str, row: db::Routine) -> crate::Result<()> {
        self.act(id, json!({ "op": "routine_save", "routine": row })).map(|_| ())
    }

    fn drop_routine(&mut self, id: &str, routine: &str) -> crate::Result<()> {
        self.act(id, json!({ "op": "routine_delete", "routine_id": routine })).map(|_| ())
    }

    fn run_routine(&mut self, id: &str, routine: &str) -> crate::Result<()> {
        self.act(id, json!({ "op": "routine_run", "routine_id": routine })).map(|_| ())
    }
}
