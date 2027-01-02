//! Desktop side of captain autonomy: runs background turns and routes the UI's
//! captain calls to this machine or to the server that owns the project.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use twanagent_service::captain_db::{self as db, Captain, Child};
use twanagent_service::captain_macros as macros;
use twanagent_service::captain_runtime::{self as runtime, Host};
use twanagent_service::{ClientFrame, Conversation, ProjectService, ServerFrame};

use super::{emit, service_turn, LocalTurnStart};
use crate::error::{Error, Result};
use crate::state::AppState;

pub mod analytics;
pub(crate) mod phone;

const EVENT: &str = "dev-captains";
const MACROS_EVENT: &str = "dev-macros";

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

    fn start_member(
        &self,
        captain: &Captain,
        parent: &Conversation,
        service: ProjectService,
        child: Conversation,
        cancel: Arc<std::sync::atomic::AtomicBool>,
    ) -> twanagent_service::Result<()> {
        service_turn::resume_member(&self.app, captain, parent, service, child, cancel);
        Ok(())
    }

    fn changed(&self, id: &str) {
        let _ = self.app.emit(EVENT, id);
    }

    fn recorded(&self, c: &Conversation) {
        emit(&self.app, &c.id, "channel", None, None, Some(json!({ "id": c.id, "messages": c.messages })));
    }

    fn complete(&self, call: macros::ModelCall) -> twanagent_service::Result<macros::ModelReply> {
        let root = folder(&self.app.state::<AppState>(), &call.project).map_err(|err| twanagent_service::Error::Other(err.to_string()))?;
        let store = super::super::conv::conv_store_dir(&self.dir, &call.project);
        let account = if call.captain_id.is_empty() {
            String::new()
        } else {
            crate::store::with_conn(&store, |conn| crate::store::get_conversation(conn, &call.captain_id)).ok().and_then(|row| row.provider_account).unwrap_or_default()
        };
        service_turn::macro_round(&self.app, &self.dir, &root, &account, call)
    }

    fn commit_all(&self, root: &Path, message: &str) -> Option<twanagent_service::Result<String>> {
        let mut args = serde_json::Map::new();
        args.insert("message".into(), json!(message));
        Some(super::tools::commit_files(root, &self.dir, &args).map_err(|err| twanagent_service::Error::Other(err.to_string())))
    }

    fn group_members(&self, root: &Path) -> Option<Vec<(String, PathBuf)>> {
        let layout = super::super::group::layout(root)?;
        Some(layout.members.into_iter().map(|m| (m.alias, m.path)).collect())
    }

    fn macro_progress(&self, run: &macros::MacroRun) {
        let _ = self.app.emit(MACROS_EVENT, json!({ "run": run }));
    }

    fn macros_changed(&self, id: &str) {
        let _ = self.app.emit(MACROS_EVENT, json!({ "changed": id }));
    }

    fn created(&self, captain: &Captain) {
        // The window lists conversations from the index as soon as it hears of this one.
        let _ = super::super::conv::index_saved_conversation(&self.dir, &captain.home, &captain.id);
    }
}

/// One paired server, reached through a project on it.
struct Remote {
    server: String,
    dir: PathBuf,
    scope: crate::remote::conv_cache::Scope,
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
    crate::remote::conv_cache::note_secret(secret.as_deref().unwrap_or(""));
    Ok(Some(Remote {
        server: machine.id.clone(),
        dir: state.data_dir.clone(),
        scope: crate::remote::conv_cache::Scope {
            server: server.id.clone(),
            machine: machine.id.clone(),
            project: project.remote_path.clone(),
            mount: project.mount_path.clone(),
        },
        project: project.remote_path,
        pool: state.ssh_pool.clone(),
        machine,
        secret,
        token,
    }))
}

impl Remote {
    /// Over the socket. A transcript is too large for the command line.
    fn frame(&self, frame: &ClientFrame, timeout: u64) -> Result<ServerFrame> {
        crate::remote::hosted::exec_resident_frame(
            &self.pool,
            &self.machine,
            self.secret.as_deref(),
            &self.token,
            &self.project,
            frame,
            timeout,
        )
    }

    fn conversation(&self, id: &str) -> Result<Option<Conversation>> {
        use crate::remote::conv_cache::{load, Loaded};
        let target = crate::remote::socket::Target {
            machine: self.machine.clone(),
            secret: self.secret.clone(),
            token: self.token.clone(),
        };
        match load(&self.dir, &self.scope, &target, id, std::time::Duration::from_secs(30)) {
            Ok(Loaded::Found(row)) => return Ok(Some(*row)),
            Ok(Loaded::Missing) => return Ok(None),
            Ok(Loaded::Unsupported) | Err(_) => {}
        }
        match self.frame(&ClientFrame::GetConversation { id: id.into() }, 30) {
            Ok(ServerFrame::Conversation(row)) => Ok(Some(row)),
            Ok(_) => Err(Error::Other("the server did not send this captain's conversation".into())),
            Err(err) if missing(&err) => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn put(&self, row: &Conversation) -> Result<()> {
        self.frame(&ClientFrame::SaveConversation(row.clone()), 60).map(|_| ())
    }

    fn drop_conversation(&self, id: &str) -> Result<()> {
        if let Ok(conn) = crate::appdb::open(&self.dir) {
            crate::remote::conv_cache::forget(&conn, &self.scope, id);
        }
        match self.frame(&ClientFrame::DeleteConversation { id: id.into() }, 30) {
            Err(err) if !missing(&err) => Err(err),
            _ => Ok(()),
        }
    }

    fn call(&self, request: &Value, timeout: u64) -> Result<Value> {
        let frame = ClientFrame::Captain { request: request.clone() };
        match self.frame(&frame, timeout) {
            Ok(ServerFrame::Captain { reply }) => Ok(reply),
            Ok(_) => Err(Error::Other("Update the server to use captain settings.".into())),
            Err(err) if err.to_string().contains("unknown variant") => {
                Err(Error::Other("Update the server to use captain settings.".into()))
            }
            Err(err) => Err(err),
        }
    }
}

fn missing(err: &Error) -> bool {
    matches!(err, Error::NotFound(_)) || err.to_string().contains("conversation not found")
}

/// Remote captains this process already confirmed with their server.
fn confirmed() -> std::sync::MutexGuard<'static, HashSet<String>> {
    static SEEN: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    SEEN.get_or_init(Default::default).lock().unwrap_or_else(|err| err.into_inner())
}

fn identity(row: &Captain) -> Value {
    json!({ "op": "save", "id": row.id, "name": row.name, "avatar": row.avatar, "color": row.color, "seed": row.seed })
}

/// Send a profile the server never received, such as one imported from an older app.
fn introduce(remote: &Remote, row: &Captain) {
    if !confirmed().insert(row.id.clone()) {
        return;
    }
    let _saving = phone::InFlight::begin(&row.id);
    let fresh = db::get(&remote.dir, &row.id).ok().flatten();
    let row = fresh.as_ref().unwrap_or(row);
    match remote.call(&phone::guarded(&remote.dir, identity(row)), 10) {
        Ok(reply) => {
            if let Ok(now) = phone::saved(&remote.dir, row.clone(), &reply) {
                if now.name != row.name {
                    phone::retitle(&remote.dir, &now, None);
                }
            }
        }
        Err(_) => {
            confirmed().remove(&row.id);
        }
    }
}

/// Before a prompt goes to a server, make sure that server knows this captain.
pub(crate) fn introduce_before_turn(state: &AppState, home: &str, id: &str) {
    if confirmed().contains(id) {
        return;
    }
    let Ok(Some(row)) = db::get(&state.data_dir, id) else {
        return;
    };
    if !row.remote {
        return;
    }
    if let Ok(Some(remote)) = remote_for(state, if row.home.is_empty() { home } else { &row.home }) {
        introduce(&remote, &row);
    }
}

fn summary_of(row: &Conversation) -> Result<crate::workspace::ConversationSummary> {
    let mut value = serde_json::to_value(row)?;
    if let Some(map) = value.as_object_mut() {
        map.remove("messages");
    }
    Ok(serde_json::from_value(value)?)
}

/// Keep a copy of a server captain, so it opens and takes a first message at once.
fn cache(dir: &Path, home: &str, row: &Conversation) {
    let Ok(conn) = crate::appdb::open(dir) else {
        return;
    };
    crate::remote::conv_cache::keep_copy(&conn, home, row, true);
    if let Ok(mut summary) = summary_of(row) {
        let known = crate::appdb::sidebar_for(&conn, home).unwrap_or_default().0;
        if let Some(old) = known.into_iter().find(|item| item.id == row.id) {
            summary.preview = old.preview;
            summary.sort_order = old.sort_order;
        }
        let _ = crate::appdb::upsert_sidebar_conversation(&conn, home, &summary);
    }
}

/// The copy of a server captain this machine still has.
fn cached(dir: &Path, home: &str, id: &str) -> Option<Conversation> {
    let conn = crate::appdb::open(dir).ok()?;
    crate::remote::conv_cache::for_mount(&conn, home, id)
        .or_else(|| crate::appdb::sidebar_transcript(&conn, home, id).ok().flatten())
        .or_else(|| crate::appdb::sidebar_transcript_by_id(&conn, id).ok().flatten())
        .or_else(|| {
            let store = super::super::conv::conv_store_dir(dir, home);
            store.is_dir().then(|| crate::store::with_conn(&store, |conn| crate::store::get_conversation(conn, id)).ok()).flatten()
        })
}

fn uncache(dir: &Path, home: &str, id: &str) {
    let store = super::super::conv::conv_store_dir(dir, home);
    if store.is_dir() {
        let _ = crate::store::with_conn(&store, |conn| crate::store::delete_conversation(conn, id));
    }
    if let Ok(conn) = crate::appdb::open(dir) {
        let _ = crate::appdb::forget_sidebar_conversation(&conn, home, id);
        crate::remote::conv_cache::forget_at(&conn, home, id);
    }
}

fn blank(id: &str, name: &str) -> Result<Conversation> {
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    Ok(serde_json::from_value(json!({ "id": id, "title": name, "created_at": now, "updated_at": now, "kind": "captain" }))?)
}

fn remote_owner(dir: &Path, id: &str) -> Option<Captain> {
    if id.is_empty() {
        return None;
    }
    db::get(dir, id).ok().flatten().filter(|owner| owner.remote)
}

fn plain_chat(kind: &str) -> bool {
    matches!(kind.trim(), "" | "chat")
}

/// A captain this app knows on a server stays a captain, even when an older
/// server or an older cache calls it an ordinary chat.
pub(crate) fn mark_captain(dir: &Path, row: &mut Conversation) {
    if !plain_chat(&row.kind) {
        return;
    }
    if let Some(owner) = remote_owner(dir, &row.id) {
        row.kind = "captain".into();
        row.title = owner.name;
    }
}

pub(crate) fn mark_captain_value(dir: &Path, row: &mut Value) {
    if !plain_chat(text(row, "kind")) {
        return;
    }
    if let Some(owner) = remote_owner(dir, text(row, "id")) {
        row["kind"] = json!("captain");
        row["title"] = json!(owner.name);
    }
}

fn placeholder(owner: &Captain) -> Option<Conversation> {
    let mut row = blank(&owner.id, &owner.name).ok()?;
    if let Some(at) = chrono::DateTime::from_timestamp_millis(owner.created_at).filter(|_| owner.created_at > 0) {
        row.created_at = at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        row.updated_at = row.created_at.clone();
    }
    Some(row)
}

/// The cached copy of a server chat. A server captain always has one.
pub(crate) fn cached_captain(dir: &Path, id: &str, row: Option<Conversation>) -> Option<Conversation> {
    match row {
        Some(mut row) => {
            mark_captain(dir, &mut row);
            Some(row)
        }
        None => {
            let owner = remote_owner(dir, id)?;
            let mut row = cached(dir, &owner.home, id).or_else(|| placeholder(&owner))?;
            mark_captain(dir, &mut row);
            Some(row)
        }
    }
}

/// The same for a server project's list. Captains the server has not created yet stay listed.
pub(crate) fn mark_captains(dir: &Path, home: &str, rows: &mut Vec<crate::workspace::ConversationSummary>) {
    let key = crate::appdb::project_key_public;
    for owner in db::list(dir).unwrap_or_default().into_iter().filter(|owner| owner.remote) {
        if let Some(row) = rows.iter_mut().find(|row| row.id == owner.id) {
            if plain_chat(&row.kind) {
                row.kind = "captain".into();
                row.title = owner.name;
            }
        } else if key(&owner.home) == key(home) {
            if let Some(row) = placeholder(&owner).and_then(|row| summary_of(&row).ok()) {
                rows.push(row);
            }
        }
    }
}

/// One side of a move.
struct Side<'a> {
    dir: &'a Path,
    home: &'a str,
    remote: Option<Remote>,
}

impl Side<'_> {
    fn read(&self, id: &str) -> Result<Option<Conversation>> {
        if let Some(remote) = &self.remote {
            return Ok(remote.conversation(id)?.or_else(|| cached(self.dir, self.home, id)));
        }
        let _ = super::super::conv::import_conversations_json(self.dir, self.home);
        match super::super::conv::with_store(self.dir, self.home, |conn| crate::store::get_conversation(conn, id)) {
            Ok(row) => Ok(Some(row)),
            Err(Error::NotFound(_)) if self.home.starts_with("twanagent://") => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn write(&self, row: &Conversation) -> Result<()> {
        if let Some(remote) = &self.remote {
            remote.put(row)?;
            cache(self.dir, self.home, row);
            return Ok(());
        }
        super::super::conv::with_store(self.dir, self.home, |conn| crate::store::save_conversation(conn, row))?;
        let _ = super::super::conv::index_saved_conversation(self.dir, self.home, &row.id);
        Ok(())
    }

    fn remove(&self, id: &str) -> Result<()> {
        if let Some(remote) = &self.remote {
            remote.drop_conversation(id)?;
            uncache(self.dir, self.home, id);
            return Ok(());
        }
        match super::super::conv::with_store(self.dir, self.home, |conn| crate::store::delete_conversation(conn, id)) {
            Ok(()) | Err(Error::NotFound(_)) => {}
            Err(err) => return Err(err),
        }
        super::super::conv::refresh_sidebar(self.dir, self.home);
        Ok(())
    }
}

/// Move a captain's conversation and profile when a server is on either side.
/// `handled: false` leaves a move between two local projects to the caller.
fn relocate(state: &AppState, to: &str, req: &Value) -> Result<Value> {
    let dir = state.data_dir.as_path();
    let (id, from, name) = (text(req, "id"), text(req, "from"), text(req, "name"));
    if id.is_empty() || from.is_empty() || to.is_empty() || from == to {
        return Err(Error::Other("choose another project for this captain".into()));
    }
    if remote_project(dir, from)?.is_none() && remote_project(dir, to)?.is_none() {
        return Ok(json!({ "handled": false }));
    }
    let source = Side { dir, home: from, remote: remote_for(state, from)? };
    let target = Side { dir, home: to, remote: remote_for(state, to)? };
    let mut row = match source.read(id)? {
        Some(row) => row,
        None => blank(id, name)?,
    };
    row.kind = "captain".into();
    if !name.is_empty() {
        row.title = name.into();
    }
    row.journey_id = None;
    let same = matches!((&source.remote, &target.remote), (Some(a), Some(b)) if a.server == b.server);
    if !same {
        // A named login exists only on the machine it was added to.
        row.provider_account = None;
    }
    target.write(&row)?;
    // Keeps a poll from sending the profile back to the old server meanwhile.
    confirmed().insert(id.to_string());
    let _saving = phone::InFlight::begin(id);

    // The server recreates a missing conversation while the profile points there,
    // so the profile leaves before the old conversation does.
    let mut warning = String::new();
    let mut parked: Option<Value> = None;
    if same {
        if let Err(err) = carry(state, id, from, to) {
            let _ = target.remove(id);
            return Err(err);
        }
    } else if let Some(old) = &source.remote {
        parked = match old.call(&json!({ "op": "export", "id": id }), 30) {
            Ok(bundle) => Some(bundle),
            Err(err) if err.to_string().contains("captain not found") || err.to_string().starts_with("Update the server") => None,
            Err(err) => {
                let _ = target.remove(id);
                return Err(err);
            }
        };
        if parked.is_some() {
            if let Err(err) = old.call(&json!({ "op": "delete", "id": id }), 30) {
                let _ = target.remove(id);
                return Err(err);
            }
        }
    }
    if let Err(err) = source.remove(id) {
        if let (Some(old), Some(bundle)) = (&source.remote, &parked) {
            let _ = old.call(&json!({ "op": "adopt", "id": id, "bundle": bundle }), 30);
        }
        if same {
            let _ = carry(state, id, to, from);
        }
        let _ = target.remove(id);
        return Err(err);
    }
    // The pointer saved below has to remember that this is a child.
    let link = match (&target.remote, &parked) {
        (Some(_), Some(bundle)) => serde_json::from_value::<Child>(bundle["captain"]["child"].clone()).ok(),
        (Some(_), None) if !same => db::get(dir, id)?.and_then(|row| row.child),
        _ => None,
    }
    .map(|mut link| {
        if link.phase == db::CHILD_ACTIVE {
            link.phase = db::CHILD_PAUSED.into();
        }
        link
    });
    let carried = match parked {
        Some(bundle) => match &target.remote {
            Some(new) => new.call(&json!({ "op": "adopt", "id": id, "bundle": bundle }), 30).map(|_| ()),
            None => runtime::adopt(dir, to, id, bundle).map_err(Error::from),
        },
        None if same || source.remote.is_some() => Ok(()),
        None => carry(state, id, from, to),
    };
    if let Err(err) = carried {
        warning = format!("Memory and routines were not moved: {err}");
    }
    runtime::save_identity(dir, to, &without_settings(req), target.remote.is_some())?;
    if !same {
        // Marks belong to the machine the captain left.
        let _ = db::put_phone_mark(dir, id, Default::default());
    }
    if let Some(link) = link {
        mirror_child(dir, id, &json!({ "child": link }))?;
    }
    confirmed().remove(id);
    Ok(json!({ "handled": true, "conversation": summary_of(&row)?, "warning": warning }))
}

/// Delete a server captain's conversation and its team there.
fn remove_remote(state: &AppState, home: &str, id: &str) -> Result<Value> {
    let dir = state.data_dir.as_path();
    if remote_project(dir, home)?.is_none() {
        return Ok(json!({ "handled": false }));
    }
    // A server that is no longer paired cannot be asked. The captain still leaves this app.
    let remote = remote_for(state, home).ok().flatten();
    remove_family(dir, home, id, remote.as_ref().map(|r| r as &dyn Removal))?;
    Ok(json!({ "handled": true }))
}

/// What deleting a captain needs from its server.
trait Removal {
    fn control(&self, request: &Value) -> Result<Value>;
    /// (id, parent_id) of every conversation in the project.
    fn rows(&self) -> Vec<(String, String)>;
    fn forget(&self, id: &str) -> Result<()>;
}

impl Removal for Remote {
    fn control(&self, request: &Value) -> Result<Value> {
        self.call(request, 30)
    }

    fn rows(&self) -> Vec<(String, String)> {
        match self.frame(&ClientFrame::ListConversations, 30) {
            Ok(ServerFrame::Conversations { rows }) => rows.into_iter().map(|row| (row.id, row.parent_id.unwrap_or_default())).collect(),
            _ => Vec::new(),
        }
    }

    fn forget(&self, id: &str) -> Result<()> {
        self.drop_conversation(id)
    }
}

fn outdated(err: &Error) -> bool {
    err.to_string().starts_with("Update the server")
}

/// Delete a captain with its team, and its child captains with theirs.
fn remove_family(dir: &Path, home: &str, id: &str, remote: Option<&dyn Removal>) -> Result<()> {
    let mut kids: Vec<(String, String)> = db::children(dir, id)?.into_iter().filter(|c| c.remote).map(|c| (c.id, c.home)).collect();
    phone::forget(id);
    let delete = |remote: &dyn Removal, id: &str| match remote.control(&json!({ "op": "delete", "id": id })) {
        Err(err) if !outdated(&err) => Err(err),
        _ => Ok(()),
    };
    if let Some(remote) = remote {
        // The parent goes first, so it can't start another child meanwhile.
        delete(remote, id)?;
        match remote.control(&json!({ "op": "list", "since": -1 })) {
            Ok(reply) => {
                for row in reply["captains"].as_array().into_iter().flatten() {
                    let kid = text(row, "id");
                    if text(&row["child"], "parent_captain_id") == id && !kid.is_empty() && !kids.iter().any(|(known, _)| known == kid) {
                        kids.push((kid.into(), home.into()));
                    }
                }
            }
            Err(err) if !outdated(&err) => return Err(err),
            Err(_) => {}
        }
        for (kid, _) in &kids {
            delete(remote, kid)?;
        }
        let rows = remote.rows();
        for (owner, at) in kids.iter().map(|(kid, at)| (kid.as_str(), at.as_str())).chain([(id, home)]) {
            for (member, _) in rows.iter().filter(|(_, parent)| parent == owner) {
                let _ = remote.forget(member);
                uncache(dir, at, member);
            }
            remote.forget(owner)?;
            uncache(dir, at, owner);
            db::remove(dir, owner)?;
            confirmed().remove(owner);
        }
        return Ok(());
    }
    for (owner, at) in kids.iter().map(|(kid, at)| (kid.as_str(), at.as_str())).chain([(id, home)]) {
        uncache(dir, at, owner);
        db::remove(dir, owner)?;
        confirmed().remove(owner);
    }
    Ok(())
}

/// The server's copy of a captain channel, background work included.
fn remote_transcript(state: &AppState, home: &str, id: &str, req: &Value) -> Result<Value> {
    let remote = remote_for(state, home)?.ok_or_else(|| Error::Other("this captain is not on a server".into()))?;
    introduce_before_turn(state, home, id);
    let member = text(req, "member_id");
    let id = if member.is_empty() { id } else { member };
    let Some(mut row) = remote.conversation(id)? else {
        return Ok(json!({ "messages": [] }));
    };
    mark_captain(&state.data_dir, &mut row);
    // The captain may have moved or been deleted while this was read.
    let key = crate::appdb::project_key_public;
    if remote_owner(&state.data_dir, id).is_some_and(|owner| key(&owner.home) == key(home)) {
        cache(&state.data_dir, home, &row);
    }
    for message in &mut row.messages {
        if let Some(map) = message.as_object_mut() {
            for key in ["reasoning_items", "thinking", "content_blocks"] {
                map.remove(key);
            }
        }
    }
    Ok(json!({ "messages": row.messages }))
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

/// A server answers for one project. Name it the way this app does.
fn localize_macros(reply: &mut Value, home: &str) {
    let Some(map) = reply.as_object_mut() else { return };
    for (key, value) in map.iter_mut() {
        match value {
            _ if key == "params" || key == "vars" || key == "steps" => {}
            Value::String(path) if key == "project" && !path.is_empty() => *path = home.into(),
            Value::Array(rows) => rows.iter_mut().for_each(|row| localize_macros(row, home)),
            Value::Object(_) => localize_macros(value, home),
            _ => {}
        }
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
    let mut homes: HashMap<String, String> = rows.iter().filter(|c| c.remote).map(|c| (c.id.clone(), c.home.clone())).collect();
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
    let known: Vec<&str> = servers.iter().map(|s| s.server.as_str()).collect();
    for home in phone::edited_homes(dir, &known) {
        if let Ok(Some(remote)) = remote_for(state, &home) {
            servers.push(remote);
        }
    }
    let before = phone::before_read();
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
        if let Some(stamp) = reply["macros"].as_str() {
            out["macros"] = json!(format!("{}|{server}={stamp}", text(&out, "macros")));
        }
        let listed: HashSet<&str> = reply["captains"].as_array().into_iter().flatten().map(|row| text(row, "id")).collect();
        for row in rows.iter().filter(|c| c.remote && !listed.contains(c.id.as_str())) {
            if row.child.is_some() {
                // Only the server makes children. One it no longer has was deleted there.
                if reply["captains"].is_array()
                    && db::get(dir, &row.id)?.is_some_and(|now| now.remote && now.home == row.home)
                    && remote_project(dir, &row.home)?.is_some_and(|p| p.machine_id == server)
                {
                    uncache(dir, &row.home, &row.id);
                    db::remove(dir, &row.id)?;
                    homes.remove(&row.id);
                    captains.retain(|c| text(c, "id") != row.id);
                }
                continue;
            }
            if confirmed().contains(&row.id) || !remote_project(dir, &row.home)?.is_some_and(|p| p.machine_id == server) {
                continue;
            }
            if let Ok(Some(remote)) = remote_for(state, &row.home) {
                introduce(&remote, row);
            }
        }
        let here = |home: &str| remote_project(dir, home).ok().flatten().is_some_and(|p| p.machine_id == server);
        let fetch = |home: &str, id: &str| remote_for(state, home).ok().flatten()?.conversation(id).ok().flatten();
        if let Err(err) = phone::follow(dir, &server, &reply, &before, &mut captains, &mut homes, &fetch) {
            eprintln!("captain changes from a phone were not read: {err}");
        }
        merge_server(dir, &reply, &mut captains, &mut homes, &here)?;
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
    phone::stamp(dir, &mut captains);
    out["captains"] = Value::Array(captains);
    out["cursors"] = next;
    Ok(out)
}

/// Keep this machine's pointer to a server child in step with that server.
fn mirror_child(dir: &Path, id: &str, row: &Value) -> Result<Option<Child>> {
    let Some(link) = row.get("child").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let Ok(link) = serde_json::from_value::<Child>(link.clone()) else {
        return Ok(None);
    };
    let Some(known) = remote_owner(dir, id) else {
        return Ok(None);
    };
    if known.child.as_ref() != Some(&link) && db::put_child(dir, id, &link).is_err() {
        return Ok(None);
    }
    Ok(Some(link))
}

/// Lay one server's live state over the captains this app knows there. Children
/// that server started for a known captain are taken in; other strangers are not.
fn merge_server(
    dir: &Path,
    reply: &Value,
    captains: &mut Vec<Value>,
    homes: &mut HashMap<String, String>,
    here: &dyn Fn(&str) -> bool,
) -> Result<()> {
    for row in reply["captains"].as_array().into_iter().flatten() {
        let id = text(row, "id");
        let parent = text(&row["child"], "parent_captain_id");
        if !id.is_empty() && !parent.is_empty() && !captains.iter().any(|c| text(c, "id") == id) {
            let top = captains.iter().any(|c| text(c, "id") == parent && c.get("child").is_none());
            if let Some(home) = homes.get(parent).filter(|home| top && here(home)).cloned() {
                if let (Ok(mut kid), Ok(link)) = (serde_json::from_value::<Captain>(row.clone()), serde_json::from_value::<Child>(row["child"].clone())) {
                    if db::get(dir, id)?.is_none() {
                        kid.home = home.clone();
                        kid.remote = true;
                        kid.settings = Default::default();
                        if let Ok(saved) = db::save(dir, &kid) {
                            if db::put_child(dir, id, &link).is_err() {
                                db::remove(dir, id)?;
                                continue;
                            }
                            confirmed().insert(id.to_string());
                            homes.insert(id.to_string(), home);
                            captains.insert(0, serde_json::to_value(Captain { child: Some(link), ..saved })?);
                        }
                    }
                }
            }
        }
        if let Some(slot) = captains.iter_mut().find(|c| text(c, "id") == id && c["remote"] == true) {
            for key in ["settings", "busy", "needs_you", "activity", "seen"] {
                slot[key] = row[key].clone();
            }
            if let Some(link) = mirror_child(dir, id, row)? {
                slot["child"] = serde_json::to_value(link)?;
            }
            slot["features"] = if reply["features"].is_array() { reply["features"].clone() } else { json!([]) };
        }
    }
    Ok(())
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

/// Set the model on a captain's conversation, here or on its server.
fn choose_model(state: &AppState, home: &str, req: &Value) -> Result<Value> {
    let dir = state.data_dir.as_path();
    let id = text(req, "id");
    let choice = runtime::ModelChoice::read(req)?;
    let Some(remote) = remote_for(state, home)? else {
        let _ = super::super::conv::import_conversations_json(dir, home);
        let store = super::super::conv::conv_store_dir(dir, home);
        let reply = runtime::choose_model(dir, &store, id, req)?;
        let _ = super::super::conv::index_saved_conversation(dir, home, id);
        return Ok(reply);
    };
    crate::model_providers::custom::check_server_route(&choice.model)?;
    introduce_before_turn(state, home, id);
    let reply = match remote.call(req, 30) {
        Ok(reply) => reply,
        Err(err) if err.to_string().contains("unknown captain action") => {
            // An older server takes the whole conversation.
            let mut row = remote.conversation(id)?.ok_or_else(|| Error::NotFound("conversation not found".into()))?;
            let detail = remote.call(&json!({ "op": "get", "id": id }), 30)?;
            let owner: Captain = serde_json::from_value(detail["captain"].clone())?;
            let now = runtime::current_model(&owner, &row);
            if req["if_missing"].as_bool() == Some(true) && !now.model.is_empty() {
                now.reply()
            } else {
                choice.put(&mut row);
                remote.put(&row)?;
                if !owner.settings.model.is_empty() {
                    remote.call(&json!({ "op": "save", "id": id, "settings": { "model": "" } }), 30)?;
                }
                choice.reply()
            }
        }
        Err(err) => return Err(err),
    };
    if let (Some(mut row), Ok(now)) = (cached(dir, home, id), runtime::ModelChoice::read(&reply)) {
        now.put(&mut row);
        mark_captain(dir, &mut row);
        cache(dir, home, &row);
    }
    Ok(reply)
}

fn handle(state: &AppState, home: &str, req: &Value) -> Result<Value> {
    let dir = &state.data_dir;
    let id = text(req, "id");
    let stored = match text(req, "op") {
        "child_close" | "child_reopen" if home.is_empty() => remote_owner(dir, id).map(|row| row.home).unwrap_or_default(),
        _ => String::new(),
    };
    let home = if stored.is_empty() { home } else { stored.as_str() };
    let is_remote = remote_project(dir, home)?.is_some();
    match text(req, "op") {
        "list" => list_all(state, req),
        "phone_start" => phone::keep_start(dir, req),
        "relocate" => relocate(state, home, req),
        "remove" => remove_remote(state, home, id),
        "transcript" => remote_transcript(state, home, id, req),
        "model_set" => choose_model(state, home, req),
        "team_summary" if !is_remote => {
            let store = super::super::conv::conv_store_dir(dir, home);
            Ok(twanagent_service::captain_summary::team_summary(&store, id, req)?)
        }
        "import" => {
            let mut req = req.clone();
            for row in req["captains"].as_array_mut().into_iter().flatten() {
                row["remote"] = json!(remote_project(dir, text(row, "home"))?.is_some());
            }
            local_call(state, home, &req)
        }
        "save" => {
            let from = text(req, "from");
            // `relocate` already carried the profile.
            let arrived = !from.is_empty()
                && (is_remote || remote_project(dir, from)?.is_some())
                && db::get(dir, id)?.is_some_and(|row| row.home == home);
            let link = if is_remote { db::get(dir, id)?.and_then(|row| row.child) } else { None };
            if !from.is_empty() && from != home && !arrived {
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
                let reply = local_call(state, home, req)?;
                phone::keep_title(dir, home, req, &reply);
                return Ok(reply);
            }
            let _saving = phone::InFlight::begin(id);
            let mut pointer = runtime::save_identity(dir, home, &without_settings(req), true)?;
            if let (None, Some(link)) = (&pointer.child, link) {
                pointer.child = mirror_child(dir, id, &json!({ "child": link }))?;
            }
            let sent = remote_for(state, home).and_then(|r| match r {
                Some(r) => r.call(req, 30),
                None => Err(Error::Other("server not found".into())),
            });
            if let Ok(reply) = &sent {
                pointer = phone::saved(dir, pointer, reply)?;
            }
            let fetched = if sent.is_ok() {
                remote_for(state, home).ok().flatten().and_then(|r| r.conversation(id).ok().flatten())
            } else {
                None
            };
            let mut row = match fetched.or_else(|| cached(dir, home, id)) {
                Some(row) => row,
                None => blank(id, &pointer.name)?,
            };
            row.kind = "captain".into();
            row.title = pointer.name.clone();
            cache(dir, home, &row);
            match sent {
                Ok(mut reply) => {
                    confirmed().insert(id.to_string());
                    mirror_child(dir, id, &reply["captain"])?;
                    localize(&mut reply, home);
                    Ok(reply)
                }
                Err(err) if req.get("settings").is_some() => Err(err),
                Err(_) => Ok(json!({ "captain": pointer })),
            }
        }
        "delete" => {
            if is_remote {
                phone::forget(id);
                let _ = call_at(state, home, req);
            }
            local_call(state, home, req)
        }
        "adopt" | "export" => Err(Error::Other("unknown captain action".into())),
        op if is_remote && op.starts_with("macro_") => {
            introduce_before_turn(state, home, id);
            let mut reply = call_at(state, home, req).map_err(|err| {
                if err.to_string().contains("unknown captain action") { Error::Other("Update the server to use macros.".into()) } else { err }
            })?;
            localize_macros(&mut reply, home);
            Ok(reply)
        }
        op if is_remote => {
            if op == "get" && db::get(dir, id)?.is_none() {
                runtime::save_identity(dir, home, &without_settings(req), true)?;
            }
            let mut reply = call_at(state, home, req)?;
            mirror_child(dir, id, &reply["captain"])?;
            localize(&mut reply, home);
            Ok(reply)
        }
        _ => local_call(state, home, req),
    }
}

/// `model_set` for a local captain, asked from a paired phone.
pub(crate) fn choose_local_model(app: &AppHandle, home: &str, req: &Value) -> Result<Value> {
    let state = app.state::<AppState>();
    if remote_for(&state, home)?.is_some() {
        return Err(Error::NotFound("captain not found".into()));
    }
    choose_model(&state, home, req)
}

/// Every captain action from the UI. `workspace` is the captain's home.
#[tauri::command(rename_all = "snake_case")]
pub async fn captain_control(app: AppHandle, workspace: String, request: Value) -> Result<Value> {
    crate::state::run_blocking(move || handle(&app.state::<AppState>(), workspace.trim(), &request)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(id: &str) -> Conversation {
        let mut row = blank(id, "first prompt").unwrap();
        row.kind = "chat".into();
        row.messages = vec![json!({ "role": "user", "content": "first prompt" })];
        row
    }

    #[test]
    fn server_captains_stay_captains_in_older_copies() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let home = "/mounts/server";
        runtime::save_identity(dir, home, &json!({ "id": "cap", "name": "Ada" }), true).unwrap();
        runtime::save_identity(dir, home, &json!({ "id": "new", "name": "Grace" }), true).unwrap();
        runtime::save_identity(dir, "/local", &json!({ "id": "here", "name": "Local" }), false).unwrap();

        let mut rows = vec![summary_of(&plain("cap")).unwrap(), summary_of(&plain("other")).unwrap()];
        mark_captains(dir, home, &mut rows);
        let seen: Vec<_> = rows.iter().map(|row| (row.id.as_str(), row.kind.as_str(), row.title.as_str())).collect();
        assert!(seen.contains(&("cap", "captain", "Ada")));
        assert!(seen.contains(&("other", "chat", "first prompt")));
        assert!(seen.contains(&("new", "captain", "Grace")));
        assert_eq!(rows.len(), 3);

        let row = cached_captain(dir, "cap", Some(plain("cap"))).unwrap();
        assert_eq!((row.kind.as_str(), row.messages.len()), ("captain", 1));
        // A captain that was never opened here still takes its first message.
        assert_eq!(cached_captain(dir, "new", None).unwrap().kind, "captain");
        assert!(cached_captain(dir, "here", None).is_none());
        assert!(cached_captain(dir, "other", None).is_none());

        let mut value = serde_json::to_value(plain("cap")).unwrap();
        mark_captain_value(dir, &mut value);
        assert_eq!(value["kind"], "captain");
    }

    #[test]
    fn a_cached_server_captain_can_be_forgotten() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        cache(dir, "/mounts/server", &blank("cap", "Ada").unwrap());
        let conn = crate::appdb::open(dir).unwrap();
        assert_eq!(crate::appdb::sidebar_for(&conn, "/mounts/server").unwrap().0[0].kind, "captain");
        assert!(cached(dir, "/mounts/server", "cap").is_some());
        uncache(dir, "/mounts/server", "cap");
        assert!(crate::appdb::sidebar_for(&conn, "/mounts/server").unwrap().0.is_empty());
        assert!(cached(dir, "/mounts/server", "cap").is_none());
    }

    #[test]
    fn a_captain_with_a_credential_is_cached_in_memory_only() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let mut row = blank("cap-with-key", "Ada").unwrap();
        row.messages = vec![json!({ "role": "user", "content": format!("ghp_{}", "a".repeat(36)) })];
        cache(dir, "/mounts/server", &row);
        let conn = crate::appdb::open(dir).unwrap();
        let disk = crate::appdb::sidebar_transcript(&conn, "/mounts/server", "cap-with-key").unwrap().unwrap();
        assert!(disk.messages.is_empty());
        assert_eq!(cached(dir, "/mounts/server", "cap-with-key"), Some(row));
        uncache(dir, "/mounts/server", "cap-with-key");
        assert!(cached(dir, "/mounts/server", "cap-with-key").is_none());
    }

    fn link(parent: &str, phase: &str) -> Child {
        Child { parent_captain_id: parent.into(), phase: phase.into(), summary: String::new() }
    }

    fn listed(dir: &Path) -> (Vec<Value>, HashMap<String, String>) {
        let rows = db::list(dir).unwrap();
        (
            rows.iter().map(|c| serde_json::to_value(c).unwrap()).collect(),
            rows.into_iter().filter(|c| c.remote).map(|c| (c.id, c.home)).collect(),
        )
    }

    #[test]
    fn children_a_server_started_are_taken_in_and_kept_current() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let home = "/mounts/server";
        runtime::save_identity(dir, home, &json!({ "id": "top", "name": "Ada" }), true).unwrap();
        let reply = |phase: &str| json!({ "features": ["child_captains"], "captains": [
            { "id": "kid", "name": "Kid", "home": "/srv/app", "seed": 7, "child": link("top", phase) },
            { "id": "stray", "name": "Stray", "child": link("nobody", "active") },
            { "id": "other", "name": "Other" },
            { "id": "top", "name": "Ada", "home": "/srv/app" },
        ] });
        let (mut captains, mut homes) = listed(dir);
        merge_server(dir, &reply("active"), &mut captains, &mut homes, &|_| false).unwrap();
        assert_eq!(captains.len(), 1);

        merge_server(dir, &reply("active"), &mut captains, &mut homes, &|_| true).unwrap();
        assert_eq!(captains.len(), 2);
        let kid = captains.iter().find(|c| c["id"] == "kid").unwrap();
        assert_eq!((&kid["home"], &kid["remote"], &kid["child"]["phase"]), (&json!(home), &json!(true), &json!("active")));
        assert_eq!(kid["features"][0], "child_captains");
        assert_eq!(homes["kid"], home);
        assert!(captains.iter().find(|c| c["id"] == "top").unwrap().get("child").is_none());

        let (mut captains, mut homes) = listed(dir);
        merge_server(dir, &reply("done"), &mut captains, &mut homes, &|_| true).unwrap();
        assert_eq!(captains.iter().find(|c| c["id"] == "kid").unwrap()["child"]["phase"], "done");
        let saved = runtime::save_identity(dir, home, &json!({ "id": "kid", "name": "Renamed" }), true).unwrap();
        assert_eq!(saved.child, Some(link("top", "done")));

        let mut rows = Vec::new();
        mark_captains(dir, home, &mut rows);
        assert!(rows.iter().any(|row| row.id == "kid" && row.kind == "captain"));
    }

    #[derive(Default)]
    struct Server {
        captains: Value,
        rows: Vec<(String, String)>,
        gone: std::cell::RefCell<Vec<String>>,
    }

    impl Removal for Server {
        fn control(&self, request: &Value) -> Result<Value> {
            if request["op"] == "list" {
                return Ok(json!({ "captains": self.captains }));
            }
            self.gone.borrow_mut().push(format!("profile {}", text(request, "id")));
            Ok(json!({ "ok": true }))
        }
        fn rows(&self) -> Vec<(String, String)> {
            self.rows.clone()
        }
        fn forget(&self, id: &str) -> Result<()> {
            self.gone.borrow_mut().push(id.into());
            Ok(())
        }
    }

    #[test]
    fn removing_a_server_captain_removes_its_children_and_their_teams() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let home = "/mounts/server";
        for id in ["top", "kid", "other", "theirs"] {
            runtime::save_identity(dir, home, &json!({ "id": id, "name": id }), true).unwrap();
            cache(dir, home, &blank(id, id).unwrap());
        }
        db::put_child(dir, "kid", &link("top", "active")).unwrap();
        db::put_child(dir, "theirs", &link("other", "active")).unwrap();
        let server = Server {
            captains: json!([{ "id": "unseen", "child": link("top", "active") }, { "id": "theirs", "child": link("other", "active") }]),
            rows: [("top", ""), ("m1", "top"), ("kid", ""), ("m2", "kid"), ("unseen", ""), ("m3", "unseen"), ("m4", "theirs")]
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .to_vec(),
            ..Server::default()
        };
        remove_family(dir, home, "top", Some(&server)).unwrap();
        let mut gone = server.gone.take();
        gone.sort();
        assert_eq!(gone, ["kid", "m1", "m2", "m3", "profile kid", "profile top", "profile unseen", "top", "unseen"]);
        assert!(cached(dir, home, "kid").is_none());
        assert_eq!(db::list(dir).unwrap().len(), 2);

        // Without the server, the children still leave this app.
        remove_family(dir, home, "other", None).unwrap();
        assert!(db::list(dir).unwrap().is_empty());
    }

    #[test]
    fn the_local_side_of_a_move_keeps_the_transcript() {
        let root = tempfile::tempdir().unwrap();
        let side = Side { dir: root.path(), home: "/local/project", remote: None };
        let mut row = plain("cap");
        row.kind = "captain".into();
        side.write(&row).unwrap();
        let read = side.read("cap").unwrap().unwrap();
        assert_eq!((read.kind.as_str(), read.messages.len()), ("captain", 1));
        side.remove("cap").unwrap();
        side.remove("cap").unwrap();
        assert!(side.read("cap").is_err());
        let global = Side { dir: root.path(), home: "twanagent://captains", remote: None };
        assert!(global.read("cap").unwrap().is_none());
    }
}
