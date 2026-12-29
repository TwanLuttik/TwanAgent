//! Desktop side of captain autonomy: runs background turns and routes the UI's
//! captain calls to this machine or to the server that owns the project.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use twanagent_service::captain_db::{self as db, Captain};
use twanagent_service::captain_runtime::{self as runtime, Host};
use twanagent_service::{ClientFrame, Conversation, ProjectService, ServerFrame};

use super::{emit, service_turn, LocalTurnStart};
use crate::error::{Error, Result};
use crate::state::AppState;

const EVENT: &str = "dev-captains";

struct DesktopHost {
    app: AppHandle,
    dir: PathBuf,
}

/// Let captains in this app work in the background.
pub fn start(app: &AppHandle, dir: &Path) {
    let _ = crate::appdb::open(dir);
    runtime::start_host(Arc::new(DesktopHost { app: app.clone(), dir: dir.to_path_buf() }));
}

fn folder(state: &AppState, home: &str) -> Result<PathBuf> {
    if home.is_empty() || home.starts_with("twanagent://") {
        return Err(Error::Other("this captain has no project".into()));
    }
    state.require_workspace(home)
}

impl Host for DesktopHost {
    fn data_dir(&self) -> PathBuf {
        self.dir.clone()
    }

    fn open(&self, captain: &Captain) -> Option<ProjectService> {
        if captain.remote {
            return None;
        }
        let root = folder(&self.app.state::<AppState>(), &captain.home).ok()?;
        let store = super::super::conv::conv_store_dir(&self.dir, &captain.home);
        let mut service = ProjectService::open(root, store).ok()?;
        service.data_dir = self.dir.clone();
        Some(service)
    }

    fn busy(&self, id: &str) -> bool {
        super::turn_is_running(id)
    }

    fn cancel(&self, id: &str) {
        super::cancel_turn(id.to_string());
    }

    fn start(&self, captain: &Captain, c: &Conversation, _prompt: &str, permission: &str) -> twanagent_service::Result<()> {
        let fail = |text: String| twanagent_service::Error::Other(text);
        if super::turn_is_running(&captain.id) {
            return Err(fail("the captain is busy".into()));
        }
        let root = folder(&self.app.state::<AppState>(), &captain.home).map_err(|err| fail(err.to_string()))?;
        emit(&self.app, &captain.id, "channel", None, None, Some(json!({ "id": captain.id, "messages": c.messages })));
        // An empty client list keeps the stored transcript, prompt included.
        let request = LocalTurnStart {
            workspace: captain.home.clone(),
            conversation_id: captain.id.clone(),
            messages: Vec::new(),
            // spawn_local_turn applies the captain's own model.
            model: [c.model.as_deref().unwrap_or(""), captain.settings.last_model.as_str()]
                .into_iter()
                .find(|model| !model.trim().is_empty())
                .map_or_else(|| runtime::model_for(captain, ""), str::to_string),
            effort: runtime::effort_for(captain, c),
            context_window: c.context_window,
            permission: permission.into(),
            system: String::new(),
            journey_id: None,
            allow_spawn: false,
            service_tier: String::new(),
            provider_account: c.provider_account.clone().unwrap_or_default(),
        };
        super::spawn_local_turn(&self.app, &self.dir, &root, request);
        let _ = self.app.emit("dev-chat-prompted", json!({ "id": captain.id, "workspace": captain.home, "captain": true }));
        Ok(())
    }

    fn changed(&self, id: &str) {
        let _ = self.app.emit(EVENT, id);
    }
}

/// One paired server, reached through a project on it.
struct Remote {
    server: String,
    project: String,
    pool: Arc<crate::remote::ssh::Pool>,
    machine: crate::remote::config::Machine,
    secret: Option<String>,
    token: String,
}

fn remote_project(dir: &Path, home: &str) -> Result<Option<crate::remote::config::RemoteProject>> {
    if home.is_empty() || home.starts_with("twanagent://") {
        return Ok(None);
    }
    let conn = crate::appdb::open(dir)?;
    crate::remote::config::remote_project_by_mount(&conn, Path::new(home))
}

fn remote_for(state: &AppState, home: &str) -> Result<Option<Remote>> {
    let Some(project) = remote_project(&state.data_dir, home)? else {
        return Ok(None);
    };
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let server = crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
        .filter(|server| server.paired)
        .ok_or_else(|| Error::Other("Pair this server first.".into()))?;
    let token = crate::remote::hosted::server_token_for(&conn, &server.id)?;
    let secret = machine.secret_account.as_deref().and_then(crate::secrets::get_ssh_secret);
    Ok(Some(Remote {
        server: machine.id.clone(),
        project: project.remote_path,
        pool: state.ssh_pool.clone(),
        machine,
        secret,
        token,
    }))
}

impl Remote {
    fn call(&self, request: &Value, timeout: u64) -> Result<Value> {
        let frame = ClientFrame::Captain { request: request.clone() };
        match crate::remote::hosted::exec_resident_frame(
            &self.pool,
            &self.machine,
            self.secret.as_deref(),
            &self.token,
            &self.project,
            &frame,
            timeout,
        ) {
            Ok(ServerFrame::Captain { reply }) => Ok(reply),
            Ok(_) => Err(Error::Other("Update the server to use captain settings.".into())),
            Err(err) if err.to_string().contains("unknown variant") => {
                Err(Error::Other("Update the server to use captain settings.".into()))
            }
            Err(err) => Err(err),
        }
    }
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

/// Present a server's captain under the path this app knows.
fn localize(reply: &mut Value, home: &str) {
    if let Some(row) = reply.get_mut("captain") {
        row["home"] = json!(home);
        row["remote"] = json!(true);
    }
}

fn without_settings(req: &Value) -> Value {
    let mut copy = req.clone();
    if let Some(map) = copy.as_object_mut() {
        map.remove("settings");
    }
    copy
}

/// Local state plus whatever each reachable server reports.
fn list_all(state: &AppState, req: &Value) -> Result<Value> {
    let dir = &state.data_dir;
    let cursors = req.get("cursors").cloned().unwrap_or(json!({}));
    let since = |key: &str| cursors.get(key).and_then(Value::as_i64).unwrap_or(-1);
    let mut out = runtime::control(dir, "", &json!({ "op": "list", "since": since("local") }), &Default::default)?;
    let mut next = json!({ "local": out["latest"] });
    let rows = db::list(dir)?;
    let mut captains: Vec<Value> = rows.iter().map(serde_json::to_value).collect::<std::result::Result<_, _>>()?;
    let homes: HashMap<&str, &str> = rows.iter().filter(|c| c.remote).map(|c| (c.id.as_str(), c.home.as_str())).collect();
    let mut seen = HashSet::new();
    let mut servers = Vec::new();
    for row in rows.iter().filter(|c| c.remote) {
        if !seen.insert(row.home.clone()) {
            continue;
        }
        if let Ok(Some(remote)) = remote_for(state, &row.home) {
            if !servers.iter().any(|s: &Remote| s.server == remote.server) {
                servers.push(remote);
            }
        }
    }
    let replies: Vec<(String, Option<Value>)> = std::thread::scope(|scope| {
        let handles: Vec<_> = servers
            .iter()
            .map(|remote| {
                let ask = json!({ "op": "list", "since": since(&remote.server) });
                scope.spawn(move || (remote.server.clone(), remote.call(&ask, 6).ok()))
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    for (server, reply) in replies {
        let Some(reply) = reply else {
            if let Some(old) = cursors.get(&server) {
                next[&server] = old.clone();
            }
            continue;
        };
        next[&server] = reply["latest"].clone();
        for row in reply["captains"].as_array().into_iter().flatten() {
            if let Some(slot) = captains.iter_mut().find(|c| text(c, "id") == text(row, "id") && c["remote"] == true) {
                for key in ["settings", "busy", "needs_you", "activity", "seen"] {
                    slot[key] = row[key].clone();
                }
            }
        }
        for key in ["approvals", "members", "activity"] {
            let extra: Vec<Value> = reply[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| {
                    let home = homes.get(text(row, "captain_id"))?;
                    let mut row = row.clone();
                    if key == "activity" {
                        row["home"] = json!(home);
                    }
                    Some(row)
                })
                .collect();
            if let Some(list) = out[key].as_array_mut() {
                list.extend(extra);
            }
        }
    }
    out["captains"] = Value::Array(captains);
    out["cursors"] = next;
    Ok(out)
}

fn local_call(state: &AppState, home: &str, req: &Value) -> Result<Value> {
    Ok(runtime::control(&state.data_dir, home, req, &|| match folder(state, home) {
        Ok(root) => service_turn::available(&state.data_dir, &root, home),
        Err(_) => Default::default(),
    })?)
}

fn call_at(state: &AppState, home: &str, req: &Value) -> Result<Value> {
    match remote_for(state, home)? {
        Some(remote) => remote.call(req, 30),
        None => local_call(state, home, req),
    }
}

/// Carry memory and routines to another machine when a captain changes project.
fn carry(state: &AppState, id: &str, from: &str, to: &str) -> Result<()> {
    let old = remote_for(state, from)?;
    let new = remote_for(state, to)?;
    if old.as_ref().map(|r| &r.server) == new.as_ref().map(|r| &r.server) {
        if let Some(new) = new {
            new.call(&json!({ "op": "get", "id": id }), 30)?;
        }
        return Ok(());
    }
    let export = json!({ "op": "export", "id": id });
    let bundle = match &old {
        Some(old) => old.call(&export, 30).ok(),
        None => local_call(state, from, &export).ok(),
    };
    let Some(bundle) = bundle else {
        return Ok(());
    };
    match &new {
        Some(new) => {
            new.call(&json!({ "op": "adopt", "id": id, "bundle": bundle }), 30)?;
        }
        None => runtime::adopt(&state.data_dir, to, id, bundle)?,
    }
    if let Some(old) = &old {
        let _ = old.call(&json!({ "op": "delete", "id": id }), 30)?;
    } else {
        db::remove(&state.data_dir, id)?;
    }
    Ok(())
}

fn handle(state: &AppState, home: &str, req: &Value) -> Result<Value> {
    let dir = &state.data_dir;
    let id = text(req, "id");
    let is_remote = remote_project(dir, home)?.is_some();
    match text(req, "op") {
        "list" => list_all(state, req),
        "import" => {
            let mut req = req.clone();
            for row in req["captains"].as_array_mut().into_iter().flatten() {
                row["remote"] = json!(remote_project(dir, text(row, "home"))?.is_some());
            }
            local_call(state, home, &req)
        }
        "save" => {
            let from = text(req, "from");
            if !from.is_empty() && from != home {
                // The conversation already moved. Keep the profile in step and report after.
                if let Err(err) = carry(state, id, from, home) {
                    if !(is_remote || remote_project(dir, from)?.is_some()) {
                        return Err(err);
                    }
                    runtime::save_identity(dir, home, &without_settings(req), is_remote)?;
                    return Err(Error::Other(format!("Memory and routines were not moved: {err}")));
                }
            }
            if !is_remote {
                return local_call(state, home, req);
            }
            let pointer = runtime::save_identity(dir, home, &without_settings(req), true)?;
            let sent = remote_for(state, home).and_then(|r| match r {
                Some(r) => r.call(req, 30),
                None => Err(Error::Other("server not found".into())),
            });
            match sent {
                Ok(mut reply) => {
                    localize(&mut reply, home);
                    Ok(reply)
                }
                Err(err) if req.get("settings").is_some() => Err(err),
                Err(_) => Ok(json!({ "captain": pointer })),
            }
        }
        "delete" => {
            if is_remote {
                let _ = call_at(state, home, req);
            }
            local_call(state, home, req)
        }
        "adopt" | "export" => Err(Error::Other("unknown captain action".into())),
        op if is_remote => {
            if op == "get" && db::get(dir, id)?.is_none() {
                runtime::save_identity(dir, home, &without_settings(req), true)?;
            }
            let mut reply = call_at(state, home, req)?;
            localize(&mut reply, home);
            Ok(reply)
        }
        _ => local_call(state, home, req),
    }
}

/// Every captain action from the UI. `workspace` is the captain's home.
#[tauri::command(rename_all = "snake_case")]
pub async fn captain_control(app: AppHandle, workspace: String, request: Value) -> Result<Value> {
    crate::state::run_blocking(move || handle(&app.state::<AppState>(), workspace.trim(), &request)).await
}
