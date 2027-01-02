//! Ownership and the gateway inside `twanagent-server`. The desktop manages it
//! with `mobile` sync calls over its trusted socket.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::captains::{Captains, Platform};
use super::clean::Cleaner;
use super::crypto::{self, DeviceGrant, Signed, SigningKey};
use super::gateway::{lock, now_ms, Authority, Credentials, Gateway};
use super::net::{Bind, DEFAULT_PORT};
use super::proto::{Backend, Call, Host, RpcError};
use super::settings::{Offer, Place};

/// Removing this file wipes ownership. A running gateway notices and stops.
pub const FILE: &str = "mobile.json";
const MAX_DEVICES: usize = 100;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Stored {
    host_id: String,
    host_seed: String,
    owner: String,
    cert: Option<Signed>,
    enabled: bool,
    lan: bool,
    /// The only devices admitted, as the desktop last pushed them: id to key.
    devices: BTreeMap<String, String>,
    /// Devices that left through this server, kept until the desktop drops them.
    revoked: BTreeSet<String>,
    seen: BTreeMap<String, i64>,
    hosts: Vec<Host>,
    offer: Option<Offer>,
}

impl Stored {
    /// Unowned, with a new id and key, so certificates issued before are worthless.
    fn fresh() -> Self {
        Self { host_id: crypto::random_id("host"), host_seed: crypto::b64(&crypto::random::<32>()), ..Default::default() }
    }

    fn admits(&self, id: &str) -> bool {
        !self.owner.is_empty() && self.devices.contains_key(id) && !self.revoked.contains(id)
    }
}

/// What the desktop pushes on every sync.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Sync {
    pub owner: String,
    pub enabled: bool,
    pub lan: bool,
    /// Every paired device, id to key. Replaces the list held before.
    pub devices: BTreeMap<String, String>,
    pub hosts: Vec<Host>,
    /// Where phones may create captains. Absent from older desktops.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offer: Option<Offer>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Status {
    pub host_id: String,
    pub key: String,
    /// `none`, `owned`, or `other`.
    pub ownership: String,
    pub owner_fingerprint: String,
    pub cert: Option<Signed>,
    pub endpoints: Vec<String>,
    pub error: String,
    pub revoked: Vec<String>,
    pub seen: BTreeMap<String, i64>,
    /// Moves when a phone changes a captain here.
    #[serde(skip_serializing_if = "is_zero")]
    pub edits: i64,
}

fn is_zero(n: &i64) -> bool {
    *n == 0
}

/// Write a private file in one step.
pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension(format!("tmp{}", crypto::hex(&crypto::random::<4>())));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let result = (|| {
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Clear ownership from outside the running server.
pub(crate) fn wipe(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

struct Trust {
    path: PathBuf,
    stored: Mutex<Stored>,
    gateway: OnceLock<Gateway>,
}

impl Trust {
    fn load(dir: &Path) -> Result<Self, String> {
        let path = dir.join(FILE);
        let stored = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "The mobile ownership file on this server is damaged.".to_string())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Stored::default(),
            Err(e) => return Err(format!("Can't read mobile ownership: {e}")),
        };
        Ok(Self { path, stored: Mutex::new(stored), gateway: OnceLock::new() })
    }

    /// Forget everything held when the file was removed from outside.
    fn follow(&self, held: &mut Stored) -> bool {
        if held.host_seed.is_empty() || !matches!(self.path.try_exists(), Ok(false)) {
            return false;
        }
        *held = Stored::default();
        if let Some(g) = self.gateway.get() {
            g.stop();
        }
        true
    }

    fn check(&self) {
        self.follow(&mut lock(&self.stored));
    }

    fn read(&self) -> Stored {
        let mut held = lock(&self.stored);
        self.follow(&mut held);
        held.clone()
    }

    fn edit<T>(&self, f: impl FnOnce(&mut Stored) -> Result<T, String>) -> Result<T, String> {
        let mut held = lock(&self.stored);
        self.follow(&mut held);
        let mut next = held.clone();
        let out = f(&mut next)?;
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
        write_private(&self.path, &bytes).map_err(|e| format!("Can't save mobile ownership: {e}"))?;
        *held = next;
        Ok(out)
    }

    fn apply(&self) {
        let Some(g) = self.gateway.get() else { return };
        let s = self.read();
        if s.enabled && s.cert.is_some() {
            g.start(Bind::Auto { lan: s.lan }, DEFAULT_PORT);
        } else {
            g.stop();
        }
    }
}

fn host_key(s: &Stored) -> Option<SigningKey> {
    SigningKey::from_seed(&crypto::unb64_32(&s.host_seed)?)
}

fn fingerprint(owner: &str) -> String {
    crypto::fingerprint(&crypto::unb64(owner).unwrap_or_default())
}

fn mine(s: &Stored, owner: &str) -> Result<[u8; 32], String> {
    if s.owner.is_empty() || s.owner != owner {
        return Err("This server is not owned by this identity.".into());
    }
    crypto::unb64_32(owner).ok_or_else(|| "Invalid owner key.".into())
}

impl Authority for Trust {
    fn credentials(&self) -> Option<Credentials> {
        let s = self.read();
        Some(Credentials { owner: crypto::unb64_32(&s.owner)?, cert: s.cert.clone()?, key: host_key(&s)? })
    }
    fn revoked(&self, id: &str) -> bool {
        !self.read().admits(id)
    }
    fn admits(&self, d: &DeviceGrant) -> bool {
        let s = self.read();
        s.admits(&d.device_id) && s.devices.get(&d.device_id) == Some(&d.key)
    }
    fn leave(&self, id: &str) -> Result<(), String> {
        self.edit(|s| {
            if s.devices.remove(id).is_some() {
                s.revoked.insert(id.into());
            }
            s.seen.remove(id);
            Ok(())
        })
    }
    fn seen(&self, d: &DeviceGrant) {
        if !self.read().admits(&d.device_id) {
            return;
        }
        let _ = self.edit(|s| {
            if s.admits(&d.device_id) {
                s.seen.insert(d.device_id.clone(), now_ms());
            }
            Ok(())
        });
    }
    fn hosts(&self) -> Vec<Host> {
        let s = lock(&self.stored).clone();
        let Some(cert) = crypto::unb64_32(&s.owner).and_then(|o| s.cert.as_ref()?.host(&o)) else { return Vec::new() };
        let mut out = vec![Host {
            id: s.host_id.clone(),
            name: cert.name,
            kind: "server".into(),
            endpoints: self.gateway.get().map(Gateway::endpoints).unwrap_or_default(),
            relay: false,
            key: cert.key,
        }];
        out.extend(s.hosts.into_iter().filter(|h| h.id != s.host_id).map(|h| Host { relay: false, ..h }));
        out
    }
    fn tick(&self) {
        self.check();
    }
}

struct ServerPlatform {
    dir: PathBuf,
    trust: Arc<Trust>,
}

fn edits(dir: &Path) -> i64 {
    if !dir.join("app.db").is_file() {
        return 0;
    }
    crate::captain_db::phone_marks(dir).unwrap_or_default().values().map(|m| m.rev).max().unwrap_or(0)
}

/// The projects the desktop configured here. Without that list, those captains already use.
fn places(dir: &Path, offer: Option<Offer>) -> Vec<Place> {
    let all = match offer {
        Some(o) => o.projects,
        None => {
            let mut used: Vec<Place> = crate::captain_db::list(dir).unwrap_or_default().into_iter().filter(|o| !o.remote).map(|o| Place { home: o.home, name: String::new() }).collect();
            used.sort_by(|a, b| a.home.cmp(&b.home));
            used
        }
    };
    let mut seen = BTreeSet::new();
    all.into_iter()
        .filter(|p| {
            let path = Path::new(&p.home);
            path.is_absolute() && path.parent().is_some() && path.is_dir() && seen.insert(crate::project_store_dir(dir, path))
        })
        .collect()
}

impl Platform for ServerPlatform {
    fn cleaner(&self, cleaner: Cleaner) -> Cleaner {
        let file = crate::key_file(&self.dir);
        let k = crate::provider_keys_from_env(&file.load().unwrap_or_default());
        cleaner.with_secrets(file.auth_tokens().into_iter().chain([k.xai, k.anthropic, k.minimax, k.openai, k.deepseek]))
    }
    fn shell(&self, id: &str) -> Option<(String, String)> {
        lock(&crate::session::gate_for(id)?.pending).clone()
    }
    fn answer_shell(&self, id: &str, command: &str, allow: bool) -> bool {
        crate::session::gate_for(id).is_some_and(|g| g.answer_shell(command, allow))
    }
    fn offers_models(&self) -> bool {
        true
    }
    fn models(&self) -> Option<super::models::Catalog> {
        let keys = crate::provider_keys_from_env(&crate::key_file(&self.dir).load().unwrap_or_default());
        let used = crate::captain_db::list(&self.dir).unwrap_or_default().into_iter().flat_map(|o| [o.settings.model, o.settings.last_model]);
        Some(super::models::for_server(&keys, used))
    }
    fn project_name(&self, owner: &crate::captain_db::Captain, service: &crate::ProjectService) -> String {
        let named = lock(&self.trust.stored).offer.as_ref().and_then(|o| o.projects.iter().find(|p| p.home == owner.home && !p.name.trim().is_empty()).map(|p| p.name.clone()));
        named.unwrap_or_else(|| super::clean::base_name(&service.project.to_string_lossy()))
    }
    fn places(&self) -> Vec<Place> {
        let offer = lock(&self.trust.stored).offer.clone();
        places(&self.dir, offer)
    }
    fn start(&self) -> super::models::Start {
        lock(&self.trust.stored).offer.as_ref().map(|o| o.start.clone()).unwrap_or_default()
    }
    fn control(&self, _dir: &Path, _home: &str, service: &crate::ProjectService, req: &Value) -> crate::Result<Value> {
        crate::captain_runtime::server_control(service, req)
    }
    fn choose_model(&self, _dir: &Path, _owner: &crate::captain_db::Captain, service: &crate::ProjectService, req: &Value) -> Result<(), String> {
        crate::captain_runtime::server_control(service, req).map(|_| ()).map_err(|e| e.to_string())
    }
}

struct Server {
    dir: PathBuf,
    trust: Arc<Trust>,
    backend: Arc<dyn Backend>,
}

impl Server {
    fn open(dir: &Path) -> Result<Self, String> {
        let trust = Arc::new(Trust::load(dir)?);
        let backend: Arc<dyn Backend> = Arc::new(Captains::new(Box::new(ServerPlatform { dir: dir.into(), trust: trust.clone() })));
        let _ = trust.gateway.set(Gateway::new(trust.clone(), backend.clone()));
        Ok(Self { dir: dir.into(), trust, backend })
    }

    fn status(&self, owner: &str) -> Result<Value, String> {
        let s = self.trust.read();
        let key = host_key(&s).map(|k| k.public_b64()).unwrap_or_default();
        let mut out = Status { host_id: s.host_id.clone(), key, ownership: "none".into(), ..Default::default() };
        if !s.owner.is_empty() {
            out.owner_fingerprint = fingerprint(&s.owner);
            if s.owner == owner {
                out.ownership = "owned".into();
                out.cert = s.cert;
                out.revoked = s.revoked.into_iter().collect();
                out.seen = s.seen;
                out.edits = edits(&self.dir);
                if let Some(g) = self.trust.gateway.get() {
                    out.endpoints = g.endpoints();
                    out.error = g.error();
                }
            } else {
                out.ownership = "other".into();
            }
        }
        serde_json::to_value(out).map_err(|e| e.to_string())
    }

    fn control(&self, req: &Value) -> Result<Value, String> {
        let owner = req["owner"].as_str().unwrap_or("");
        match req["action"].as_str().unwrap_or("") {
            "status" => {
                if self.trust.read().host_seed.is_empty() {
                    self.trust.edit(|s| {
                        if s.host_seed.is_empty() {
                            *s = Stored::fresh();
                        }
                        Ok(())
                    })?;
                }
                self.status(owner)
            }
            "enroll" => {
                let key = crypto::unb64_32(owner).ok_or("Invalid owner key.")?;
                let cert: Signed = serde_json::from_value(req["cert"].clone()).map_err(|_| "Invalid certificate.")?;
                let body = cert.host(&key).ok_or("Invalid certificate.")?;
                self.trust.edit(|s| {
                    if !s.owner.is_empty() && s.owner != owner {
                        return Err("This server belongs to another owner.".into());
                    }
                    let own = host_key(s).ok_or("This server has no host key.")?;
                    if body.kind != "server" || body.host_id != s.host_id || body.key != own.public_b64() {
                        return Err("The certificate is for another host.".into());
                    }
                    s.owner = owner.into();
                    s.cert = Some(cert);
                    Ok(())
                })?;
                self.trust.apply();
                self.status(owner)
            }
            "sync" => {
                let sync: Sync = serde_json::from_value(req.clone()).map_err(|_| "Invalid sync.")?;
                let gone = self.trust.edit(|s| {
                    mine(s, &sync.owner)?;
                    s.enabled = sync.enabled;
                    s.lan = sync.lan;
                    s.hosts = sync.hosts.into_iter().take(64).collect();
                    if let Some(mut offer) = sync.offer {
                        offer.projects.truncate(500);
                        offer.start.models.truncate(8);
                        s.offer = Some(offer);
                    }
                    s.revoked.retain(|id| sync.devices.contains_key(id));
                    let next: BTreeMap<String, String> = sync
                        .devices
                        .into_iter()
                        .filter(|(id, key)| !s.revoked.contains(id) && crypto::unb64_32(key).is_some())
                        .take(MAX_DEVICES)
                        .collect();
                    let gone: Vec<String> = s.devices.iter().filter(|(id, key)| next.get(*id) != Some(*key)).map(|(id, _)| id.clone()).collect();
                    s.seen.retain(|id, _| next.contains_key(id));
                    s.devices = next;
                    Ok(gone)
                })?;
                if let Some(g) = self.trust.gateway.get() {
                    for id in gone {
                        g.drop_device(&id);
                    }
                }
                self.trust.apply();
                self.status(owner)
            }
            "release" => {
                // A release that waited may find the server claimed anew since.
                let only = req["host_id"].as_str().unwrap_or("");
                self.trust.edit(|s| {
                    mine(s, owner)?;
                    if !only.is_empty() && only != s.host_id {
                        return Err("This server was claimed again since.".into());
                    }
                    *s = Stored::fresh();
                    Ok(())
                })?;
                self.trust.apply();
                self.status(owner)
            }
            // Clears another owner's claim, named by the fingerprint the user confirmed.
            // The caller then enrolls with the new key this returns.
            "takeover" => {
                crypto::unb64_32(owner).ok_or("Invalid owner key.")?;
                let from = req["from"].as_str().unwrap_or("");
                self.trust.edit(|s| {
                    if s.owner.is_empty() || s.owner == owner || from.is_empty() || fingerprint(&s.owner) != from {
                        return Err("This server's owner changed. Check it again.".into());
                    }
                    *s = Stored::fresh();
                    Ok(())
                })?;
                self.trust.apply();
                self.status(owner)
            }
            "relay" => {
                let device = req["device"].as_str().unwrap_or("");
                let s = self.trust.read();
                mine(&s, owner)?;
                let outcome = if !s.enabled || !s.admits(device) {
                    Err(RpcError::forbidden("Mobile access to this server is off."))
                } else {
                    match serde_json::from_value::<Call>(req["call"].clone()) {
                        Ok(Call::Send { captain_id, text }) => {
                            let key: String = req["key"].as_str().unwrap_or("").chars().take(128).collect();
                            self.backend.send(captain_id, text, &key)
                        }
                        Ok(call) => self.backend.call(call),
                        Err(_) => Err(RpcError::forbidden("This method is not available on mobile.")),
                    }
                };
                Ok(match outcome {
                    Ok(reply) => json!({ "reply": reply }),
                    Err(e) => json!({ "failure": e }),
                })
            }
            _ => Err("Unknown mobile action.".into()),
        }
    }
}

fn server(dir: &Path) -> Result<Arc<Server>, String> {
    static ONE: Mutex<Option<(PathBuf, Arc<Server>)>> = Mutex::new(None);
    let mut one = lock(&ONE);
    if let Some((at, s)) = one.as_ref() {
        if at == dir {
            return Ok(s.clone());
        }
    }
    let s = Arc::new(Server::open(dir)?);
    *one = Some((dir.into(), s.clone()));
    Ok(s)
}

/// Bring the gateway back up when the resident server starts.
pub fn resume(dir: &Path) {
    if dir.join(FILE).is_file() {
        match server(dir) {
            Ok(s) => s.trust.apply(),
            Err(e) => eprintln!("mobile gateway: {e}"),
        }
    }
}

pub(crate) fn control(dir: &Path, req: &Value) -> Result<Value, String> {
    if !crate::captain_runtime::hosted(dir) {
        return Err("The server is still starting.".into());
    }
    server(dir)?.control(req)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::crypto::HostCert;

    fn cert(owner: &SigningKey, st: &Value) -> Signed {
        Signed::seal("host", &HostCert { v: 1, host_id: st["host_id"].as_str().unwrap().into(), name: "box".into(), kind: "server".into(), key: st["key"].as_str().unwrap().into(), issued_at: 1 }, owner)
    }

    fn key(n: u8) -> SigningKey {
        SigningKey::from_seed(&[n; 32]).unwrap()
    }

    fn owned(dir: &Path, a: &SigningKey) -> (Server, Value) {
        let s = Server::open(dir).unwrap();
        let st = s.control(&json!({"action":"status","owner":a.public_b64()})).unwrap();
        assert_eq!(s.control(&json!({"action":"enroll","owner":a.public_b64(),"cert":cert(a, &st)})).unwrap()["ownership"], "owned");
        (s, st)
    }

    #[test]
    fn ownership_is_kept_and_only_pushed_devices_enter() {
        let dir = tempfile::tempdir().unwrap();
        let s = Server::open(dir.path()).unwrap();
        let (a, b, d) = (key(1), key(2), key(3).public_b64());
        let st = s.control(&json!({"action":"status","owner":a.public_b64()})).unwrap();
        assert_eq!(st["ownership"], "none");
        assert!(s.control(&json!({"action":"enroll","owner":a.public_b64(),"cert":cert(&b, &st)})).is_err());
        assert_eq!(s.control(&json!({"action":"enroll","owner":a.public_b64(),"cert":cert(&a, &st)})).unwrap()["ownership"], "owned");
        assert_eq!(s.control(&json!({"action":"status","owner":b.public_b64()})).unwrap()["ownership"], "other");
        assert!(s.control(&json!({"action":"enroll","owner":b.public_b64(),"cert":cert(&b, &st)})).is_err());
        assert!(s.control(&json!({"action":"sync","owner":b.public_b64(),"enabled":true})).is_err());
        assert!(s.trust.revoked("d1"), "nothing enters before the desktop pushes it");
        let push = json!({"action":"sync","owner":a.public_b64(),"devices":{"d1":d,"d2":d}});
        s.control(&push).unwrap();
        let grant = |k: String| DeviceGrant { v: 1, device_id: "d1".into(), name: "p".into(), key: k, scope: "captains".into(), issued_at: 1 };
        assert!(s.trust.admits(&grant(d.clone())) && !s.trust.admits(&grant(b.public_b64())));
        s.trust.leave("d1").unwrap();
        assert_eq!(s.control(&push).unwrap()["revoked"], json!(["d1"]));
        let again = Server::open(dir.path()).unwrap();
        assert!(again.trust.revoked("d1") && !again.trust.revoked("d2"));
        assert_eq!(again.trust.hosts()[0].key, st["key"].as_str().unwrap());
        let r = again.control(&json!({"action":"relay","owner":a.public_b64(),"device":"d2","call":{"op":"captains"}})).unwrap();
        assert_eq!(r["failure"]["code"], "forbidden");
        lock(&again.trust.stored).enabled = true;
        let r = again.control(&json!({"action":"relay","owner":a.public_b64(),"device":"d2","call":{"op":"control","x":1}})).unwrap();
        assert_eq!(r["failure"]["code"], "forbidden");
        // A desktop that lost its records pushes an empty list.
        assert_eq!(again.control(&json!({"action":"sync","owner":a.public_b64()})).unwrap()["revoked"], json!([]));
        assert!(again.trust.revoked("d2"));
        std::fs::write(dir.path().join(FILE), "junk").unwrap();
        assert!(Server::open(dir.path()).is_err());
    }

    #[test]
    fn phones_create_captains_only_in_offered_projects() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let (a, d) = (key(1), key(3).public_b64());
        let (s, _) = owned(&data, &a);
        let (one, two) = (dir.path().join("one"), dir.path().join("two"));
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        let at = |p: &Path| p.to_string_lossy().into_owned();
        crate::captain_db::ensure(&data, "used", "Used", &at(&two)).unwrap();
        assert_eq!(places(&data, None), [Place { home: at(&two), name: String::new() }]);
        let offer = json!({"projects":[{"home":at(&one),"name":"One"},{"home":at(&dir.path().join("gone"))},{"home":"relative"}]});
        s.control(&json!({"action":"sync","owner":a.public_b64(),"devices":{"d1":d},"offer":offer})).unwrap();
        s.control(&json!({"action":"sync","owner":a.public_b64(),"devices":{"d1":d}})).unwrap();
        let again = Server::open(&data).unwrap();
        let kept = again.trust.read().offer;
        assert_eq!(places(&data, kept), [Place { home: at(&one), name: "One".into() }]);
        assert_eq!(s.status(&a.public_b64()).unwrap().get("edits"), None);
        crate::captain_db::bump_phone_mark(&data, "used", true, false).unwrap();
        assert!(s.status(&a.public_b64()).unwrap()["edits"].as_i64().unwrap() > 0);
    }

    #[test]
    fn release_takeover_and_wipe_end_access() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b, d) = (key(1), key(2), key(3).public_b64());
        let (s, st) = owned(dir.path(), &a);
        let push = json!({"action":"sync","owner":a.public_b64(),"devices":{"d1":d}});
        s.control(&push).unwrap();
        assert!(s.control(&json!({"action":"release","owner":a.public_b64(),"host_id":"older"})).is_err());
        let after = s.control(&json!({"action":"release","owner":a.public_b64(),"host_id":st["host_id"]})).unwrap();
        assert!(after["ownership"] == "none" && after["key"] != st["key"] && after["host_id"] != st["host_id"]);
        assert!(s.trust.revoked("d1") && s.trust.credentials().is_none());
        assert!(s.control(&json!({"action":"enroll","owner":a.public_b64(),"cert":cert(&a, &st)})).is_err());

        s.control(&json!({"action":"enroll","owner":a.public_b64(),"cert":cert(&a, &after)})).unwrap();
        s.control(&push).unwrap();
        lock(&s.trust.stored).enabled = true;
        assert!(s.control(&json!({"action":"takeover","owner":b.public_b64(),"from":"wrong"})).is_err());
        let taken = s.control(&json!({"action":"takeover","owner":b.public_b64(),"from":crypto::fingerprint(&a.public())})).unwrap();
        assert!(taken["ownership"] == "none" && taken["key"] != after["key"]);
        s.control(&json!({"action":"enroll","owner":b.public_b64(),"cert":cert(&b, &taken)})).unwrap();
        assert!(s.trust.revoked("d1") && !s.trust.read().enabled);

        wipe(dir.path()).unwrap();
        assert!(s.trust.credentials().is_none());
        assert!(s.control(&push).is_err());
        assert!(!dir.path().join(FILE).exists());
        wipe(dir.path()).unwrap();
    }
}
