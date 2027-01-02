//! Captains that paired phones create and edit, here and on servers.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use twanagent_service::captain_db::PhoneMark;
use twanagent_service::mobile::models::Start;
use twanagent_service::mobile::settings::{Offer, Place};

use super::*;
use crate::remote::config::{self, RemoteProject};

const START_KEY: &str = "captains.phone_start";
const LOOK: [&str; 4] = ["name", "avatar", "color", "seed"];

fn held<T: Default>(cell: &'static OnceLock<Mutex<T>>) -> MutexGuard<'static, T> {
    cell.get_or_init(Default::default).lock().unwrap_or_else(|err| err.into_inner())
}

/// Machines whose server reported changes from a phone.
fn edited() -> MutexGuard<'static, HashMap<String, i64>> {
    static EDITED: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    held(&EDITED)
}

/// Server captains this app deleted, so a list read before that doesn't bring them back.
fn dropped() -> MutexGuard<'static, HashSet<String>> {
    static DROPPED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    held(&DROPPED)
}

/// Saves on their way to a server, and a count that moves around each one.
#[derive(Default)]
struct Saving {
    open: HashMap<String, usize>,
    epoch: HashMap<String, u64>,
}

fn saving() -> MutexGuard<'static, Saving> {
    static SAVING: OnceLock<Mutex<Saving>> = OnceLock::new();
    held(&SAVING)
}

pub(super) struct InFlight(String);

impl InFlight {
    pub(super) fn begin(id: &str) -> Self {
        let mut s = saving();
        *s.open.entry(id.into()).or_default() += 1;
        *s.epoch.entry(id.into()).or_default() += 1;
        Self(id.into())
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut s = saving();
        if let Some(n) = s.open.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                s.open.remove(&self.0);
            }
        }
        *s.epoch.entry(self.0.clone()).or_default() += 1;
    }
}

/// Taken before servers are asked for their lists.
pub(super) fn before_read() -> HashMap<String, u64> {
    saving().epoch.clone()
}

pub(super) fn forget(id: &str) {
    dropped().insert(id.into());
}

/// Note what a server says phones changed there. True when that is news.
pub(crate) fn server_edited(machine: &str, edits: i64) -> bool {
    if edits <= 0 || machine.is_empty() {
        return false;
    }
    edited().insert(machine.into(), edits) != Some(edits)
}

/// A project on each server that reported changes, so one without captains here is asked too.
pub(super) fn edited_homes(dir: &Path, known: &[&str]) -> Vec<String> {
    let wanted: Vec<String> = edited().keys().filter(|m| !known.contains(&m.as_str())).cloned().collect();
    if wanted.is_empty() {
        return Vec::new();
    }
    let all = server_projects(dir).unwrap_or_default();
    wanted.iter().filter_map(|m| all.iter().find(|(p, _)| p.machine_id == *m).map(|(_, home)| home.clone())).collect()
}

fn key(path: &str) -> String {
    crate::appdb::project_key_public(path)
}

fn usable(row: &crate::workspace::FolderSuggestion) -> bool {
    let path = row.path.trim();
    !row.missing && !path.is_empty() && !row.name.trim().is_empty() && !path.starts_with("twanagent://")
}

/// Whether `path` lies in the mounts folder, given as named and as resolved.
/// `is_under` sees past the `\\?\` prefix Windows puts on a resolved path.
fn in_mounts(path: &Path, folder: &Path, real: &Path) -> bool {
    crate::paths::is_under(path, folder) || crate::paths::is_under(path, real)
}

/// Saved projects on this machine that `CreateCaptainDialog` offers.
pub(crate) fn local_places(dir: &Path) -> Vec<Place> {
    let read = || -> Result<_> {
        let conn = crate::appdb::open(dir)?;
        Ok((crate::appdb::list_projects(&conn)?, config::list_remote_projects(&conn)?))
    };
    let Ok((rows, remotes)) = read() else { return Vec::new() };
    let mounts: HashSet<String> = remotes.iter().map(|r| key(&r.mount_path)).collect();
    let folder = dir.join("mounts");
    let real = std::fs::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
    rows.into_iter()
        .filter(usable)
        .filter(|row| {
            let path = Path::new(&row.path);
            // A mount left behind by a removed server is no local project.
            !mounts.contains(&key(&row.path)) && !in_mounts(path, &folder, &real) && path.is_dir()
        })
        .map(|row| Place { home: row.path, name: row.name })
        .collect()
}

/// Server projects still in the sidebar, with the path this app lists them under.
fn server_projects(dir: &Path) -> Result<Vec<(RemoteProject, String)>> {
    let conn = crate::appdb::open(dir)?;
    let remotes: HashMap<String, RemoteProject> = config::list_remote_projects(&conn)?.into_iter().map(|r| (key(&r.mount_path), r)).collect();
    if remotes.is_empty() {
        return Ok(Vec::new());
    }
    Ok(crate::appdb::list_projects(&conn)?
        .into_iter()
        .filter(|row| !row.missing)
        .filter_map(|row| remotes.get(&key(&row.path)).map(|r| (r.clone(), row.path)))
        .collect())
}

/// Where phones may create captains on one server. None when that can't be read.
pub(crate) fn offer(dir: &Path, machine: &str) -> Option<Offer> {
    let projects = server_projects(dir)
        .ok()?
        .into_iter()
        .filter(|(r, _)| r.machine_id == machine)
        .map(|(r, _)| Place { home: r.remote_path, name: r.name })
        .collect();
    Some(Offer { projects, start: start(dir) })
}

pub(crate) fn start(dir: &Path) -> Start {
    crate::appdb::open(dir)
        .and_then(|conn| crate::appdb::get_setting(&conn, START_KEY))
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Remember the window's default for new captains.
pub(super) fn keep_start(dir: &Path, req: &Value) -> Result<Value> {
    let mut next: Start = serde_json::from_value(req["start"].clone())?;
    next.models.retain(|m| !m.trim().is_empty());
    next.models.truncate(8);
    if next != start(dir) {
        let conn = crate::appdb::open(dir)?;
        crate::appdb::set_setting(&conn, START_KEY, &serde_json::to_string(&next)?)?;
    }
    Ok(json!({ "ok": true }))
}

/// A captain call from a paired phone, for a local captain only.
pub(crate) fn control(app: &AppHandle, home: &str, req: &Value) -> twanagent_service::Result<Value> {
    let gone = || twanagent_service::Error::NotFound("captain not found".into());
    let state = app.try_state::<AppState>().ok_or_else(gone)?;
    if !matches!(remote_project(&state.data_dir, home), Ok(None)) {
        return Err(gone());
    }
    runtime::control(&state.data_dir, home, req, &|| match folder(&state, home) {
        Ok(root) => service_turn::available(&state.data_dir, &root, home),
        Err(_) => Default::default(),
    })
}

/// Whether a captain can be created in this local project.
pub(crate) fn ready(app: &AppHandle, home: &str) -> bool {
    let Some(state) = app.try_state::<AppState>() else { return false };
    if folder(&state, home).is_err() {
        return false;
    }
    // Writing a chat before this import would hide the older ones.
    crate::workspace::conv::import_conversations_json(&state.data_dir, home).is_ok()
}

/// Tell a server which phone change this app has seen.
pub(super) fn guarded(dir: &Path, req: Value) -> Value {
    let mut req = req;
    let seen = db::phone_mark(dir, text(&req, "id")).unwrap_or_default().look;
    req["seen_look"] = json!(seen);
    req
}

fn look_of(id: &str, row: &Value) -> Value {
    let mut out = json!({ "id": id });
    for k in LOOK {
        if let Some(v) = row.get(k).filter(|v| !v.is_null()) {
            out[k] = v.clone();
        }
    }
    out
}

pub(super) fn retitle(dir: &Path, owner: &Captain, row: Option<Conversation>) {
    let Some(mut row) = row.or_else(|| cached(dir, &owner.home, &owner.id)).or_else(|| placeholder(owner)) else { return };
    row.kind = "captain".into();
    row.title = owner.name.clone();
    cache(dir, &owner.home, &row);
}

/// After a save reached the server, keep what the server now holds.
pub(super) fn saved(dir: &Path, pointer: Captain, reply: &Value) -> Result<Captain> {
    let Ok(mark) = serde_json::from_value::<PhoneMark>(reply["phone"].clone()) else { return Ok(pointer) };
    let _one = saving();
    let mine = db::phone_mark(dir, &pointer.id)?;
    let mut pointer = pointer;
    if mark.look > mine.look {
        pointer = runtime::save_identity(dir, &pointer.home, &look_of(&pointer.id, &reply["captain"]), true)?;
    }
    db::put_phone_mark(dir, &pointer.id, PhoneMark { rev: mine.rev, look: mark.look.max(mine.look), made: mark.made })?;
    Ok(pointer)
}

/// Take in captains a phone created on this server and changes it made to known ones.
/// `fetch` reads a conversation in the project at a mount.
pub(super) fn follow(
    dir: &Path,
    machine: &str,
    reply: &Value,
    before: &HashMap<String, u64>,
    captains: &mut Vec<Value>,
    homes: &mut HashMap<String, String>,
    fetch: &dyn Fn(&str, &str) -> Option<Conversation>,
) -> Result<()> {
    let Ok(marks) = serde_json::from_value::<BTreeMap<String, PhoneMark>>(reply["phone"].clone()) else { return Ok(()) };
    let mine = db::phone_marks(dir)?;
    let mut mounts: Option<Vec<(RemoteProject, String)>> = None;
    for row in reply["captains"].as_array().into_iter().flatten() {
        let id = text(row, "id");
        let Some(mark) = marks.get(id).copied() else { continue };
        let old = mine.get(id).copied().unwrap_or_default();
        if let Some(home) = homes.get(id).cloned() {
            if old == mark || !remote_project(dir, &home)?.is_some_and(|p| p.machine_id == machine) {
                continue;
            }
            let s = saving();
            if s.open.contains_key(id) || s.epoch.get(id) != before.get(id) {
                continue;
            }
            let Some(now) = remote_owner(dir, id) else { continue };
            if mark.look > old.look {
                let next = runtime::save_identity(dir, &now.home, &look_of(id, row), true)?;
                retitle(dir, &next, None);
                if let Some(slot) = captains.iter_mut().find(|c| text(c, "id") == id) {
                    for k in LOOK {
                        slot[k] = look_of(id, &serde_json::to_value(&next)?)[k].clone();
                    }
                }
            }
            db::put_phone_mark(dir, id, PhoneMark { look: mark.look.max(old.look), ..mark })?;
            continue;
        }
        if !mark.made || row.get("child").is_some_and(|c| c.is_object()) || dropped().contains(id) || db::get(dir, id)?.is_some() {
            continue;
        }
        let mounts = match &mut mounts {
            Some(m) => m,
            slot => slot.insert(server_projects(dir)?.into_iter().filter(|(r, _)| r.machine_id == machine).collect()),
        };
        let at = text(row, "home");
        let Some((_, home)) = mounts.iter().find(|(r, _)| config::same_remote_path(&r.remote_path, at)) else { continue };
        let Ok(mut made) = serde_json::from_value::<Captain>(row.clone()) else { continue };
        let chat = fetch(home, id);
        if dropped().contains(id) {
            continue;
        }
        made.home = home.clone();
        made.remote = true;
        made.settings = Default::default();
        let Ok(owner) = db::save(dir, &made) else { continue };
        db::put_phone_mark(dir, id, mark)?;
        retitle(dir, &owner, chat);
        confirmed().insert(id.into());
        homes.insert(id.into(), home.clone());
        captains.insert(0, serde_json::to_value(owner)?);
    }
    Ok(())
}

/// Tell the window which captains phones touched.
pub(super) fn stamp(dir: &Path, captains: &mut [Value]) {
    let marks = db::phone_marks(dir).unwrap_or_default();
    if marks.is_empty() {
        return;
    }
    for row in captains {
        if let Some(mark) = marks.get(text(row, "id")) {
            row["phone"] = json!(mark);
        }
    }
}

/// A local save that left the name alone keeps the stored one on the conversation.
pub(super) fn keep_title(dir: &Path, home: &str, req: &Value, reply: &Value) {
    let (id, name) = (text(req, "id"), text(&reply["captain"], "name"));
    if req["partial"].as_bool() != Some(true) || name.is_empty() {
        return;
    }
    let store = crate::workspace::conv::conv_store_dir(dir, home);
    let _ = twanagent_service::store::with_conn(&store, |conn| twanagent_service::store::set_conversation_title(conn, id, name));
    let _ = crate::workspace::conv::index_saved_conversation(dir, home, id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(root: &Path) -> (PathBuf, String, String) {
        let dir = std::fs::canonicalize(root).unwrap().join("data");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = crate::appdb::open(&dir).unwrap();
        let machine = config::insert_machine(
            &conn,
            config::NewMachine { name: "Box".into(), user: "dev".into(), host: "example.com".into(), port: 22, auth: config::AuthMethod::Agent, key_path: None },
        )
        .unwrap();
        let mount = config::mount_point(&dir, "m1");
        std::fs::create_dir_all(&mount).unwrap();
        let home = crate::appdb::add_project_named(&conn, &mount, Some("Shop")).unwrap().path;
        config::insert_remote_project(&conn, &machine.id, "Shop", "/srv/shop", Path::new(&home)).unwrap();
        (dir, machine.id, home)
    }

    #[test]
    fn phones_get_the_saved_projects_of_each_host() {
        let root = tempfile::tempdir().unwrap();
        let (dir, machine, _) = setup(root.path());
        let conn = crate::appdb::open(&dir).unwrap();
        for name in ["site", "gone", "data/mounts/orphan"] {
            let at = root.path().join(name);
            std::fs::create_dir_all(&at).unwrap();
            crate::appdb::add_project(&conn, &at).unwrap();
        }
        std::fs::remove_dir(root.path().join("gone")).unwrap();
        assert_eq!(local_places(&dir).into_iter().map(|p| p.name).collect::<Vec<_>>(), ["site"]);
        keep_start(&dir, &json!({ "start": { "models": ["", "grok-4.7"], "effort": "high" } })).unwrap();
        let sent = offer(&dir, &machine).unwrap();
        assert_eq!(sent.projects, [Place { home: "/srv/shop".into(), name: "Shop".into() }]);
        assert_eq!((sent.start.models, sent.start.effort.as_str()), (vec!["grok-4.7".to_string()], "high"));
        assert!(offer(&dir, "other").unwrap().projects.is_empty());
    }

    #[test]
    fn mounts_match_with_or_without_the_windows_prefix() {
        let real = Path::new(r"\\?\C:\Users\dev\data\mounts");
        let plain = Path::new(r"C:\Users\dev\data\mounts");
        let named = Path::new(r"C:\Users\DEV~1\data\mounts");
        let orphan = Path::new(r"C:\Users\dev\data\mounts\orphan");
        assert!(in_mounts(orphan, real, real));
        assert!(in_mounts(orphan, named, real));
        assert!(in_mounts(Path::new(r"\\?\C:\Users\dev\data\mounts\orphan"), plain, plain));
        assert!(!in_mounts(Path::new(r"C:\Users\dev\data\mounts-old\site"), real, real));
    }

    #[test]
    fn server_changes_from_a_phone_are_followed_once() {
        let root = tempfile::tempdir().unwrap();
        let (dir, machine, home) = setup(root.path());
        assert!(server_edited(&machine, 5) && !server_edited(&machine, 5));
        assert_eq!(edited_homes(&dir, &[]), [home.clone()]);
        let reply = |name: &str, look: i64| json!({
            "captains": [
                { "id": "ph-new", "name": name, "color": "rose", "seed": 4, "home": "/srv/shop" },
                { "id": "ph-far", "name": "Far", "home": "/srv/else" },
                { "id": "ph-stray", "name": "Stray", "home": "/srv/shop" },
            ],
            "phone": { "ph-new": { "rev": look, "look": look, "made": true }, "ph-far": { "rev": 1, "look": 1, "made": true } },
        });
        let poll = |reply: &Value, before: &HashMap<String, u64>| {
            let rows = db::list(&dir).unwrap();
            let mut captains: Vec<Value> = rows.iter().map(|c| serde_json::to_value(c).unwrap()).collect();
            let mut homes = rows.into_iter().map(|c| (c.id, c.home)).collect();
            follow(&dir, &machine, reply, before, &mut captains, &mut homes, &|_, _| None).unwrap();
            stamp(&dir, &mut captains);
            captains
        };
        let rows = poll(&reply("Ada", 10), &before_read());
        assert_eq!(rows.len(), 1);
        assert_eq!((&rows[0]["home"], &rows[0]["remote"], &rows[0]["phone"]["made"]), (&json!(home), &json!(true), &json!(true)));
        assert_eq!(cached(&dir, &home, "ph-new").unwrap().title, "Ada");

        let rows = poll(&reply("Grace", 20), &before_read());
        assert_eq!(rows[0]["name"], "Grace");
        assert_eq!(cached(&dir, &home, "ph-new").unwrap().title, "Grace");
        assert_eq!(guarded(&dir, json!({ "id": "ph-new" }))["seen_look"], 20);

        // A list read across a save from here is left for the next poll.
        let early = before_read();
        drop(InFlight::begin("ph-new"));
        assert_eq!(poll(&reply("Stale", 30), &early)[0]["name"], "Grace");

        db::remove(&dir, "ph-new").unwrap();
        forget("ph-new");
        assert!(poll(&reply("Grace", 20), &before_read()).is_empty());
    }
}
