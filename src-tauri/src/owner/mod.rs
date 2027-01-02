//! Owner identity, server ownership, and the desktop's mobile gateway.

mod identity;
mod models;
mod servers;
mod usage;
mod usage_accounts;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use twanagent_service::mobile::captains::{Captains, Platform};
use twanagent_service::mobile::clean::{base_name, Cleaner};
use twanagent_service::mobile::crypto::{self, DeviceGrant, HostCert, Signed};
use twanagent_service::mobile::gateway::{clean_name, now_ms, Authority, Credentials, Gateway};
use twanagent_service::mobile::net::{Bind, DEFAULT_PORT};
use twanagent_service::mobile::proto::{Backend, Host};
use twanagent_service::captain_db::Captain;
use twanagent_service::ProjectService;

use crate::error::{Error, Result};
use crate::workspace::local_turn;
use local_turn::captains::phone;
use identity::{Device, Keys, Record};
pub use servers::Removal;

const EVENT: &str = "dev-mobile";
const MAX_DEVICES: usize = 20;
/// Debug builds listen one port up, so they run beside an installed release.
const PORT: u16 = if cfg!(debug_assertions) { DEFAULT_PORT + 1 } else { DEFAULT_PORT };

/// What to type on a phone. The default port is left out.
fn typed(ip: std::net::IpAddr) -> String {
    if PORT == DEFAULT_PORT { ip.to_string() } else { std::net::SocketAddr::new(ip, PORT).to_string() }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct Owner {
    me_ref: Weak<Owner>,
    eager: AtomicBool,
    dir: PathBuf,
    keys: Keys,
    record: Mutex<Record>,
    cert: Signed,
    gateway: OnceLock<Gateway>,
    usage: OnceLock<Arc<usage::DesktopUsage>>,
    servers: Mutex<HashMap<String, servers::Link>>,
    /// Retry state of releases still owed.
    leaving: Mutex<HashMap<String, servers::Link>>,
    wake: (Mutex<bool>, Condvar),
    notify: Box<dyn Fn() + Send + Sync>,
}

#[derive(Default)]
struct Slot {
    owner: Option<Arc<Owner>>,
    error: String,
}

fn slot() -> MutexGuard<'static, Slot> {
    static SLOT: OnceLock<Mutex<Slot>> = OnceLock::new();
    lock(SLOT.get_or_init(Default::default))
}

fn host_name() -> String {
    let raw = sysinfo::System::host_name().unwrap_or_default();
    clean_name(raw.trim_end_matches(".local"), "Desktop")
}

fn certify(keys: &Keys, host_id: &str, name: &str, kind: &str, key: &str) -> Signed {
    Signed::seal("host", &HostCert { v: crypto::VERSION, host_id: host_id.into(), name: name.into(), kind: kind.into(), key: key.into(), issued_at: now_ms() }, &keys.owner)
}

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Load or create the owner identity off the startup path.
pub fn start(app: &AppHandle, dir: &Path) {
    let _ = APP.set(app.clone());
    let (app, dir) = (app.clone(), dir.to_path_buf());
    let _ = std::thread::Builder::new().name("twanagent-owner".into()).spawn(move || {
        let _ = load(&app, dir);
    });
}

fn load(app: &AppHandle, dir: PathBuf) -> std::result::Result<Arc<Owner>, String> {
    static LOADING: Mutex<()> = Mutex::new(());
    let _one = lock(&LOADING);
    if let Some(o) = slot().owner.clone() {
        return Ok(o);
    }
    let (keys, record) = match identity::ensure(&dir, &identity::Keychain) {
        Ok(v) => v,
        Err(e) => {
            slot().error = e.clone();
            let _ = app.emit(EVENT, ());
            return Err(e);
        }
    };
    let handle = app.clone();
    let owner = Owner::new(dir, keys, record, &host_name(), Box::new(move || {
        let _ = handle.emit(EVENT, ());
    }));
    let _ = owner.usage.set(Arc::new(usage::DesktopUsage::new(app.clone(), owner.dir.clone(), owner.keys.owner.public().to_vec())));
    owner.attach(Arc::new(Captains::new(Box::new(Desktop))));
    *slot() = Slot { owner: Some(owner.clone()), error: String::new() };
    (owner.notify)();
    let runner = owner.clone();
    let _ = std::thread::Builder::new().name("twanagent-owner-sync".into()).spawn(move || servers::run(runner));
    Ok(owner)
}

struct Desktop;

impl Platform for Desktop {
    fn project_name(&self, _owner: &Captain, service: &ProjectService) -> String {
        crate::workspace::group::layout(&service.project).map(|g| g.name).unwrap_or_else(|| base_name(&service.project.to_string_lossy()))
    }
    fn cleaner(&self, cleaner: Cleaner) -> Cleaner {
        cleaner.with_extra(crate::credentials::redact_seen)
    }
    fn shell(&self, id: &str) -> Option<(String, String)> {
        local_turn::waiting_shell(id).map(|c| (c, String::new()))
    }
    fn answer_shell(&self, id: &str, command: &str, allow: bool) -> bool {
        local_turn::local_turn_shell(id.into(), command.into(), allow).is_ok()
    }
    fn desktop_only(&self, id: &str) -> Vec<(String, String)> {
        local_turn::credentials::waiting_in(id)
    }
    fn offers_models(&self) -> bool {
        true
    }
    fn models(&self) -> Option<twanagent_service::mobile::models::Catalog> {
        models::catalog(APP.get()?)
    }
    fn choose_model(&self, _dir: &Path, owner: &Captain, _service: &ProjectService, req: &Value) -> std::result::Result<(), String> {
        models::choose(APP.get().ok_or("the app is starting")?, &owner.home, req)
    }
    fn places(&self) -> Vec<twanagent_service::mobile::settings::Place> {
        let (Some(app), Some(owner)) = (APP.get(), slot().owner.clone()) else { return Vec::new() };
        phone::local_places(&owner.dir).into_iter().filter(|p| phone::ready(app, &p.home)).collect()
    }
    fn start(&self) -> twanagent_service::mobile::models::Start {
        let owner = slot().owner.clone();
        owner.map(|o| phone::start(&o.dir)).unwrap_or_default()
    }
    fn control(&self, _dir: &Path, home: &str, _service: &ProjectService, req: &Value) -> twanagent_service::Result<Value> {
        phone::control(APP.get().ok_or_else(|| twanagent_service::Error::Other("the app is starting".into()))?, home, req)
    }
}

/// Have the window read captains again.
fn nudge_captains() {
    if let Some(app) = APP.get() {
        let _ = app.emit("dev-captains", "");
    }
}

impl Owner {
    fn new(dir: PathBuf, keys: Keys, record: Record, name: &str, notify: Box<dyn Fn() + Send + Sync>) -> Arc<Self> {
        let cert = certify(&keys, &record.host_id, name, "desktop", &keys.host().public_b64());
        Arc::new_cyclic(|me| Self { me_ref: me.clone(), eager: AtomicBool::new(false), dir, keys, record: Mutex::new(record), cert, gateway: OnceLock::new(), usage: OnceLock::new(), servers: Mutex::default(), leaving: Mutex::default(), wake: Default::default(), notify })
    }

    fn attach(self: &Arc<Self>, backend: Arc<dyn Backend>) {
        let _ = self.gateway.set(Gateway::new(self.clone(), backend));
    }

    fn gateway(&self) -> &Gateway {
        self.gateway.get().expect("gateway attached")
    }

    fn edit<T>(&self, f: impl FnOnce(&mut Record) -> T) -> std::result::Result<T, String> {
        let mut held = lock(&self.record);
        let mut next = held.clone();
        let out = f(&mut next);
        if next != *held {
            identity::save(&self.dir, &next)?;
            *held = next;
        }
        Ok(out)
    }

    fn apply(&self) {
        let (on, lan) = {
            let r = lock(&self.record);
            (r.enabled, r.lan)
        };
        if on {
            self.gateway().start(Bind::Auto { lan }, PORT);
        } else {
            self.gateway().stop();
        }
    }

    fn kick(&self) {
        *lock(&self.wake.0) = true;
        self.wake.1.notify_all();
    }

    /// Like `kick`, and servers that couldn't be reached are tried again now.
    fn push(&self) {
        self.eager.store(true, Ordering::SeqCst);
        self.kick();
    }

    fn take_eager(&self) -> bool {
        self.eager.swap(false, Ordering::SeqCst)
    }

    fn rest(&self, max: Duration) -> bool {
        let guard = lock(&self.wake.0);
        let mut guard = self.wake.1.wait_timeout_while(guard, max, |w| !*w).unwrap_or_else(|e| e.into_inner()).0;
        std::mem::take(&mut *guard)
    }

    fn forget(&self, id: &str) -> std::result::Result<(), String> {
        self.edit(|r| {
            r.devices.retain(|d| d.id != id);
            servers::owe(r);
        })?;
        self.push();
        (self.notify)();
        Ok(())
    }

    fn me(&self) -> Host {
        let cert = self.cert.host(&self.keys.owner.public()).expect("own certificate");
        let endpoints = self.gateway.get().map(Gateway::endpoints).unwrap_or_default();
        Host { id: cert.host_id, name: cert.name, kind: cert.kind, endpoints, relay: false, key: cert.key }
    }

    fn view(&self) -> Value {
        let r = lock(&self.record).clone();
        let g = self.gateway();
        let devices: Vec<Value> = r
            .devices
            .iter()
            .map(|d| json!({ "id": d.id, "name": d.name, "platform": d.platform, "paired_at": d.paired_at, "last_seen": d.last_seen, "online": g.connected(&d.id) }))
            .collect();
        json!({
            "ready": true,
            "name": r.name,
            "fingerprint": crypto::fingerprint(&self.keys.owner.public()),
            "enabled": r.enabled,
            "lan": r.lan,
            "endpoints": g.endpoints(),
            "gateway_error": g.error(),
            "pairing": g.offering(),
            "tailscale": twanagent_service::mobile::net::tailscale().into_iter().map(typed).collect::<Vec<_>>(),
            "request": g.join_request(),
            "devices": devices,
            "servers": servers::view(self),
        })
    }

    fn act(&self, req: &Value) -> std::result::Result<Value, String> {
        let text = |k: &str| req[k].as_str().unwrap_or("").trim().to_string();
        let flag = req["on"].as_bool().unwrap_or(false);
        match text("op").as_str() {
            "status" => {}
            "rename" => {
                let name = text("name");
                if name.is_empty() {
                    return Err("Give your identity a name.".into());
                }
                self.edit(|r| r.name = clean_name(&name, identity::DEFAULT_NAME))?;
            }
            "enable" => {
                self.edit(|r| {
                    if r.enabled && !flag {
                        servers::owe(r);
                    }
                    r.enabled = flag;
                })?;
                self.apply();
                self.push();
            }
            "lan" => {
                self.edit(|r| r.lan = flag)?;
                self.gateway().cancel_offer();
                self.apply();
                self.push();
            }
            "pair" => {
                if !lock(&self.record).enabled {
                    self.edit(|r| r.enabled = true)?;
                    self.apply();
                    (self.notify)();
                }
                self.push();
                let name = lock(&self.record).name.clone();
                let offer = self.gateway().offer(&name)?;
                let (size, path) = qr(&offer.link)?;
                return Ok(json!({ "link": offer.link, "expires_at": offer.expires_at, "qr_size": size, "qr_path": path }));
            }
            "cancel_pair" => self.gateway().cancel_offer(),
            "answer_pair" => self.gateway().answer_join(&text("id"), flag)?,
            "revoke" => {
                let id = text("id");
                if !lock(&self.record).devices.iter().any(|d| d.id == id) {
                    return Err("That device is no longer paired.".into());
                }
                self.forget(&id)?;
                self.gateway().drop_device(&id);
            }
            "refresh" => {
                servers::discover(self);
                self.push();
            }
            "release" => servers::release(self, &text("id"))?,
            "claim" => servers::claim(self, &text("id"))?,
            "takeover" => servers::takeover(self, &text("id"), &text("from"))?,
            "dismiss" => servers::forget_leaving(self, &text("id"))?,
            other => return Err(format!("unknown mobile action {other}")),
        }
        Ok(self.view())
    }
}

/// The QR code as one SVG path, one unit per module.
fn qr(text: &str) -> std::result::Result<(usize, String), String> {
    use std::fmt::Write;
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::L).map_err(|e| e.to_string())?;
    let size = code.width();
    let cells = code.to_colors();
    let mut path = String::new();
    for (y, row) in cells.chunks(size).enumerate() {
        let mut x = 0;
        while x < size {
            if row[x] != qrcode::Color::Dark {
                x += 1;
                continue;
            }
            let from = x;
            while x < size && row[x] == qrcode::Color::Dark {
                x += 1;
            }
            let _ = write!(path, "M{from} {y}h{}v1h-{}z", x - from, x - from);
        }
    }
    Ok((size, path))
}

impl Authority for Owner {
    fn credentials(&self) -> Option<Credentials> {
        Some(Credentials { owner: self.keys.owner.public(), cert: self.cert.clone(), key: self.keys.host() })
    }

    fn revoked(&self, id: &str) -> bool {
        // This desktop issued every grant, so one it doesn't list is refused.
        !lock(&self.record).devices.iter().any(|d| d.id == id)
    }

    fn admits(&self, device: &DeviceGrant) -> bool {
        lock(&self.record).devices.iter().any(|d| d.id == device.device_id && d.key == device.key)
    }

    fn leave(&self, id: &str) -> std::result::Result<(), String> {
        self.forget(id)
    }

    fn seen(&self, device: &DeviceGrant) {
        let _ = self.edit(|r| {
            if let Some(d) = r.devices.iter_mut().find(|d| d.id == device.device_id) {
                d.last_seen = now_ms();
            }
        });
        (self.notify)();
    }

    fn hosts(&self) -> Vec<Host> {
        let mut out = vec![self.me()];
        out.extend(servers::hosts(self));
        out
    }

    fn pairs(&self) -> bool {
        true
    }

    fn grant(&self, key: &str, name: &str, platform: &str) -> std::result::Result<Signed, String> {
        if lock(&self.record).devices.len() >= MAX_DEVICES {
            return Err("Too many paired devices.".into());
        }
        let id = crypto::random_id("dev");
        let at = now_ms();
        self.edit(|r| r.devices.push(Device { id: id.clone(), name: name.into(), platform: platform.into(), key: key.into(), paired_at: at, last_seen: at }))?;
        self.push();
        (self.notify)();
        servers::await_push(self, &id, Duration::from_secs(3));
        Ok(Signed::seal("device", &DeviceGrant { v: crypto::VERSION, device_id: id, name: name.into(), key: key.into(), scope: crypto::SCOPE.into(), issued_at: at }, &self.keys.owner))
    }

    fn relay(&self, host: &str, device: &str) -> Option<Arc<dyn Backend>> {
        servers::relay(self, host, device)
    }

    fn usage(&self) -> Option<Arc<dyn twanagent_service::mobile::usage::Usage>> {
        self.usage.get().map(|u| u.clone() as Arc<dyn twanagent_service::mobile::usage::Usage>)
    }

    fn endpoints_changed(&self) {
        self.kick();
        (self.notify)();
    }

    fn join_changed(&self) {
        (self.notify)();
    }
}

/// The owner, for code about to remove a server. `None` when there is no owner state at all.
fn current(dir: &Path) -> std::result::Result<Option<Arc<Owner>>, String> {
    if let Some(o) = slot().owner.clone() {
        return Ok(Some(o));
    }
    let Some(app) = APP.get() else { return Ok(None) };
    if !dir.join(identity::FILE).exists() {
        return Ok(None);
    }
    load(app, dir.into()).map(Some)
}

fn unloadable(why: String, force: bool) -> Result<()> {
    if force {
        return Ok(());
    }
    Err(Error::Conflict(format!("{} any server you claimed, and it can't be checked now. {why} If you continue, paired phones may keep using it.", servers::UNRELEASED)))
}

/// Run `work`, which removes server `id`, after releasing its mobile access.
/// `wiped` runs first and says whether it cleared that state on the server.
pub fn removing<T>(dir: &Path, id: &str, how: Removal, force: bool, wiped: Option<&mut dyn FnMut() -> bool>, work: impl FnOnce() -> Result<T>) -> Result<T> {
    match current(dir) {
        Ok(Some(o)) => servers::removing(&o, id, how, force, wiped, work),
        other => {
            let cleared = wiped.is_some_and(|w| w());
            if let Err(why) = other {
                unloadable(why, force || cleared || how == Removal::Move)?;
            }
            work()
        }
    }
}

/// Like `removing`, for every server reached through `machine`.
pub fn unlinking<T>(dir: &Path, machine: &str, force: bool, work: impl FnOnce() -> Result<T>) -> Result<T> {
    fn each<T>(o: &Owner, ids: &[String], force: bool, work: impl FnOnce() -> Result<T>) -> Result<T> {
        match ids.split_first() {
            Some((id, rest)) => servers::removing(o, id, Removal::Unlink, force, None, || each(o, rest, force, work)),
            None => work(),
        }
    }
    match current(dir) {
        Ok(Some(o)) => each(&o, &servers::on_machine(&o, machine), force, work),
        Ok(None) => work(),
        Err(why) => {
            unloadable(why, force)?;
            work()
        }
    }
}

/// Every mobile access action from the settings screen.
#[tauri::command(rename_all = "snake_case")]
pub async fn mobile_control(app: AppHandle, webview: tauri::Webview, request: Value) -> Result<Value> {
    use tauri::Manager;
    if webview.label() != "main" {
        return Err(Error::Other("Mobile access is only available in the main window.".into()));
    }
    crate::state::run_blocking(move || {
        let dir = app.state::<crate::state::AppState>().data_dir.clone();
        let (owner, error) = {
            let s = slot();
            (s.owner.clone(), s.error.clone())
        };
        let owner = match owner {
            Some(o) => o,
            None if !error.is_empty() && request["op"] == "status" => return Ok(json!({ "ready": false, "error": error })),
            None => match load(&app, dir) {
                Ok(o) => o,
                Err(e) => return Ok(json!({ "ready": false, "error": e })),
            },
        };
        if request["op"] == "status" {
            servers::discover(&owner);
        }
        owner.act(&request).map_err(Error::Other)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn owner(dir: &std::path::Path) -> Arc<Owner> {
        let (keys, record) = identity::ensure(dir, &identity::tests::Memory::default()).unwrap();
        Owner::new(dir.into(), keys, record, "Desk", Box::new(|| {}))
    }

    #[test]
    fn debug_builds_listen_beside_the_release() {
        assert_eq!(PORT, if cfg!(debug_assertions) { 8743 } else { 8742 });
        assert_eq!(typed([100, 64, 0, 1].into()), if cfg!(debug_assertions) { "100.64.0.1:8743" } else { "100.64.0.1" });
    }

    #[test]
    fn grants_are_signed_and_revocation_persists() {
        let dir = tempfile::tempdir().unwrap();
        let o = owner(dir.path());
        let grant = o.grant(&o.keys.host().public_b64(), "Phone", "ios").unwrap();
        let d = grant.device(&o.keys.owner.public()).unwrap();
        assert!(!o.revoked(&d.device_id));
        assert!(o.revoked("stranger"));
        o.leave(&d.device_id).unwrap();
        assert!(o.revoked(&d.device_id));
        let saved: Record = serde_json::from_slice(&std::fs::read(dir.path().join(identity::FILE)).unwrap()).unwrap();
        assert!(saved.devices.is_empty());
        let (size, path) = qr(&"x".repeat(500)).unwrap();
        assert!(size > 21 && path.starts_with('M'));
    }
}
