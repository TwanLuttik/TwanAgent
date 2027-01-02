//! Enrolls servers and keeps their mobile settings in step.
//! While mobile access is on, servers are dialed in the background over the
//! app's live link. That dial only reaches servers already running: it never
//! installs, updates, starts, or restarts one, and never asks for credentials.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use twanagent_service::mobile::crypto;
use twanagent_service::mobile::proto::{Backend, Call, Host, Reply, RpcError, RpcResult};
use twanagent_service::mobile::server::{Status, Sync};
use twanagent_service::turn_stream::FEATURE_MOBILE;

use super::identity::{Known, Leaving};
use super::{certify, lock, Owner};
use crate::remote::config::Machine;
use crate::remote::{agent_server, config, hosted, socket, sync_link};

const EVERY: Duration = Duration::from_secs(3);
const RESYNC: Duration = Duration::from_secs(60);
const PEEK: Duration = Duration::from_secs(12);
const DIAL: Duration = Duration::from_secs(25);
/// How long removing a server waits for it to answer.
const LEAVE_DIAL: Duration = Duration::from_secs(12);
const FIRST_RETRY: Duration = Duration::from_secs(10);
const LAST_RETRY: Duration = Duration::from_secs(300);
/// A phone asking for an unreachable server may try sooner, but not this soon.
const WAKE_GAP: Duration = Duration::from_secs(8);
/// Starts the error shown before a server is removed without being released.
/// `src/lib/mobile-access.ts` matches it.
pub(super) const UNRELEASED: &str = "Mobile access is still on for";

#[derive(Clone, Default)]
pub(super) struct Link {
    name: String,
    machine: String,
    /// `offline`, `checking`, `unreachable`, `owned`, `unclaimed`, `other`, `needs_update`, `released`, or `error`.
    state: &'static str,
    detail: String,
    generation: u64,
    synced: Option<Instant>,
    busy: bool,
    /// Devices this server was last told about.
    pushed: BTreeSet<String>,
    /// Failed dials in a row, and when the last one ended.
    misses: u32,
    missed: Option<Instant>,
    /// The user asked for a fresh try.
    eager: bool,
    /// Being removed. Nothing syncs it meanwhile.
    removing: bool,
    /// When this server was last asked about changes phones made.
    peeked: Option<Instant>,
    /// One dial or sync at a time for this server.
    turn: Arc<Mutex<()>>,
}

fn backoff(misses: u32) -> Duration {
    FIRST_RETRY.saturating_mul(1 << misses.saturating_sub(1).min(8)).min(LAST_RETRY)
}

impl Link {
    fn due(&self, now: Instant) -> bool {
        self.eager || self.missed.is_none_or(|at| now.saturating_duration_since(at) >= backoff(self.misses))
    }

    fn miss(&mut self, why: String) {
        self.state = "unreachable";
        self.detail = why;
        self.misses = self.misses.saturating_add(1);
        self.missed = Some(Instant::now());
        self.synced = None;
    }

    fn settle(&mut self, generation: u64, outcome: Result<Done, String>) {
        self.generation = generation;
        self.misses = 0;
        self.missed = None;
        match outcome {
            Ok(done) => {
                self.state = done.state;
                self.detail = done.detail;
                self.pushed = done.pushed;
            }
            Err(e) => {
                self.state = "error";
                self.detail = e;
            }
        }
    }

    /// Whether the phone may ask this desktop to reach the server.
    fn relayable(&self) -> bool {
        !self.removing && !self.machine.is_empty() && matches!(self.state, "owned" | "offline" | "checking" | "error")
    }
}

trait Channel {
    fn call(&self, body: Value) -> Result<Value, String>;
}

/// The sync channel of a link that is already up. Using it opens nothing.
struct Wire<'a>(&'a str);

impl Channel for Wire<'_> {
    fn call(&self, body: Value) -> Result<Value, String> {
        let mut reply = sync_link::call_on(self.0, "", json!({ "op": "mobile", "mobile": body }), Duration::from_secs(15)).map_err(|e| e.to_string())?;
        Ok(reply["mobile"].take())
    }
}

fn status(ch: &dyn Channel, body: Value) -> Result<Status, String> {
    serde_json::from_value(ch.call(body)?).map_err(|_| "The server sent an unexpected answer.".to_string())
}

fn ask(owner: &Owner, ch: &dyn Channel) -> Result<Status, String> {
    status(ch, json!({ "action": "status", "owner": owner.keys.owner.public_b64() }))
}

fn machine_of<'a>(r: &agent_server::AgentServer, machines: &'a [Machine]) -> Option<&'a Machine> {
    r.machine_id
        .as_ref()
        .and_then(|m| machines.iter().find(|x| x.id == *m))
        .or_else(|| machines.iter().find(|m| m.host.eq_ignore_ascii_case(&r.host) && m.port == r.port))
}

/// Pick up servers added, renamed, or removed since the last look.
pub(super) fn discover(owner: &Owner) {
    let Ok(conn) = crate::appdb::open(&owner.dir) else { return };
    let Ok(rows) = agent_server::list_servers(&conn, |_| false) else { return };
    let machines = config::list_machines(&conn).unwrap_or_default();
    {
        let mut links = lock(&owner.servers);
        links.retain(|id, l| l.removing || rows.iter().any(|r| r.id == *id && r.paired));
        for r in rows.iter().filter(|r| r.paired) {
            let machine = machine_of(r, &machines).map(|m| m.id.clone()).unwrap_or_default();
            let link = links.entry(r.id.clone()).or_insert_with(|| Link { state: "offline", ..Default::default() });
            link.name = r.name.clone();
            link.machine = machine;
        }
    }
    // Whatever removed a server, one still owned is remembered until it is released.
    let gone: Vec<String> = lock(&owner.record).servers.keys().filter(|id| !rows.iter().any(|r| r.id == **id)).cloned().collect();
    if !gone.is_empty() {
        let _ = owner.edit(|r| {
            for id in gone {
                if let Some(k) = r.servers.remove(&id).filter(|k| !k.released) {
                    r.leaving.insert(crypto::random_id("left"), Leaving { host_id: k.host_id, name: k.name, machine: None });
                }
            }
        });
        (owner.notify)();
    }
}

/// Whether to dial this server without the user opening it.
fn wanted(owner: &Owner, id: &str) -> bool {
    let r = lock(&owner.record);
    let known = r.servers.get(id);
    if known.is_some_and(|k| k.released) {
        return false;
    }
    r.enabled || r.recovered || known.is_some_and(|k| k.owed)
}

fn explain(raw: &str) -> String {
    let low = raw.to_lowercase();
    if low.contains("pairing token") {
        "The server refused this desktop's pairing. Pair it again in Servers.".into()
    } else if low.contains("older protocol") {
        "TwanAgent isn't answering on this server. Open it once in Servers.".into()
    } else {
        "The server didn't answer. Check that it's on and reachable.".into()
    }
}

/// Bring the link up and learn what the server offers.
fn dial(owner: &Owner, id: &str, machine: &str) -> Result<(u64, Vec<String>), String> {
    dial_within(owner, id, machine, DIAL)
}

fn dial_within(owner: &Owner, id: &str, machine: &str, wait: Duration) -> Result<(u64, Vec<String>), String> {
    if let Ok(up) = sync_link::features(machine, Duration::ZERO) {
        return Ok(up);
    }
    if machine.is_empty() {
        return Err("Sign in to this server again in Servers.".into());
    }
    let conn = crate::appdb::open(&owner.dir).map_err(|e| e.to_string())?;
    let row = config::machine_by_id(&conn, machine).ok().flatten().ok_or("Sign in to this server again in Servers.")?;
    let token = hosted::server_token_for(&conn, id).map_err(|_| "This desktop has no pairing for the server. Pair it again in Servers.".to_string())?;
    drop(conn);
    open(row, token, wait)
}

fn open(machine: Machine, token: String, wait: Duration) -> Result<(u64, Vec<String>), String> {
    // The tunnel uses key or agent login in batch mode, so no SSH secret is read.
    let id = machine.id.clone();
    let target = socket::Target { machine, secret: None, token };
    let started = Instant::now();
    socket::open_quietly(&target, wait).map_err(|e| explain(&e))?;
    sync_link::features(&id, wait.saturating_sub(started.elapsed()).max(Duration::from_secs(5))).map_err(|e| explain(&e.to_string()))
}

fn supported(features: &[String]) -> bool {
    features.iter().any(|f| f == FEATURE_MOBILE)
}

/// Dial if needed and bring the server in step. Returns the link's state.
fn reach(owner: &Owner, id: &str) -> &'static str {
    let Some((turn, before)) = lock(&owner.servers).get(id).map(|l| (l.turn.clone(), l.misses)) else { return "offline" };
    let _one = lock(&turn);
    let Some(link) = lock(&owner.servers).get(id).cloned() else { return "offline" };
    if link.removing {
        return "offline";
    }
    if link.misses > before {
        // The dial this one waited behind just failed.
        return link.state;
    }
    let reached = dial(owner, id, &link.machine);
    let outcome = match reached {
        Ok((generation, features)) => {
            let outcome = if supported(&features) {
                sync(owner, id, &link.name, &Wire(&link.machine))
            } else {
                Ok(done("needs_update", String::new()))
            };
            Ok((generation, outcome))
        }
        Err(why) => Err(why),
    };
    let mut links = lock(&owner.servers);
    let Some(l) = links.get_mut(id) else { return "offline" };
    match outcome {
        Ok((generation, outcome)) => l.settle(generation, outcome),
        Err(why) => l.miss(why),
    }
    l.state
}

pub(super) fn run(owner: Arc<Owner>) {
    // Read the list before the gateway answers a phone, since that list is authoritative.
    discover(&owner);
    owner.apply();
    let mut looked: Option<Instant> = Some(Instant::now());
    let mut forced = true;
    loop {
        if forced || looked.is_none_or(|t| t.elapsed() > Duration::from_secs(15)) {
            discover(&owner);
            looked = Some(Instant::now());
        }
        let eager = owner.take_eager();
        let up = sync_link::connected();
        let mut jobs = Vec::new();
        let mut peeks = Vec::new();
        let mut changed = false;
        let phones = {
            let r = lock(&owner.record);
            r.enabled && !r.devices.is_empty()
        };
        for (id, link) in lock(&owner.servers).iter_mut() {
            if forced {
                link.synced = None;
            }
            link.eager |= eager;
            if link.busy || link.removing {
                continue;
            }
            let now = up.get(&link.machine);
            match now {
                None => {
                    if !wanted(&owner, id) {
                        link.eager = false;
                        if link.state != "offline" {
                            link.state = "offline";
                            link.detail.clear();
                            link.synced = None;
                            link.misses = 0;
                            link.missed = None;
                            changed = true;
                        }
                        continue;
                    }
                    if !link.due(Instant::now()) {
                        continue;
                    }
                    // A dropped link keeps its state while it is redialed, so relay stays offered.
                    if link.state == "offline" || (link.eager && link.state == "unreachable") {
                        link.state = "checking";
                        link.detail.clear();
                        changed = true;
                    }
                }
                Some((generation, features)) => {
                    if !supported(features) {
                        link.eager = false;
                        changed |= link.state != "needs_update";
                        link.state = "needs_update";
                        link.detail.clear();
                        continue;
                    }
                    let wait = if link.state == "error" { Duration::from_secs(10) } else { RESYNC };
                    if link.generation == *generation && link.synced.is_some_and(|t| t.elapsed() < wait) {
                        link.eager = false;
                        if phones && link.state == "owned" && link.peeked.or(link.synced).is_some_and(|t| t.elapsed() >= PEEK) {
                            link.peeked = Some(Instant::now());
                            peeks.push(link.machine.clone());
                        }
                        continue;
                    }
                    if matches!(link.state, "offline" | "unreachable") {
                        link.state = "checking";
                        link.detail.clear();
                        changed = true;
                    }
                }
            }
            link.eager = false;
            link.busy = true;
            link.synced = Some(Instant::now());
            jobs.push(id.clone());
        }
        if changed {
            (owner.notify)();
        }
        for id in jobs {
            let owner = owner.clone();
            std::thread::spawn(move || {
                reach(&owner, &id);
                if let Some(l) = lock(&owner.servers).get_mut(&id) {
                    l.busy = false;
                }
                (owner.notify)();
            });
        }
        for machine in peeks {
            let owner = owner.clone();
            std::thread::spawn(move || {
                if let Ok(st) = ask(&owner, &Wire(&machine)) {
                    noticed(&machine, st.edits);
                }
            });
        }
        recovered(&owner);
        retry_leaving(&owner, eager);
        forced = owner.rest(EVERY);
    }
}

/// Recovery ends once every configured server has answered.
fn recovered(owner: &Owner) {
    if !lock(&owner.record).recovered {
        return;
    }
    let all = lock(&owner.servers).values().all(|l| !l.busy && matches!(l.state, "owned" | "unclaimed" | "other" | "released" | "needs_update"));
    if all {
        let _ = owner.edit(|r| r.recovered = false);
    }
}

struct Done {
    state: &'static str,
    detail: String,
    pushed: BTreeSet<String>,
}

fn done(state: &'static str, detail: String) -> Done {
    Done { state, detail, pushed: BTreeSet::new() }
}

fn sync(owner: &Owner, id: &str, name: &str, ch: &dyn Channel) -> Result<Done, String> {
    let public = owner.keys.owner.public_b64();
    let mut st = ask(owner, ch)?;
    let (released, enabled) = {
        let r = lock(&owner.record);
        (r.servers.get(id).is_some_and(|k| k.released), r.enabled)
    };
    settle_leaving(owner, &st);
    if st.ownership == "other" {
        owner.edit(|r| r.servers.remove(id))?;
        return Ok(done("other", st.owner_fingerprint));
    }
    if released && st.ownership == "none" {
        return Ok(done("released", String::new()));
    }
    if st.ownership == "none" && !enabled {
        // Only turning mobile access on claims a server.
        owner.edit(|r| r.servers.remove(id))?;
        return Ok(done("unclaimed", String::new()));
    }
    let current = st.cert.as_ref().and_then(|c| c.host(&owner.keys.owner.public()));
    let fits = current.is_some_and(|c| c.name == name && c.host_id == st.host_id && c.key == st.key && c.kind == "server");
    if st.ownership == "none" || !fits {
        // Noted first, so a claim whose answer got lost is still released later.
        owner.edit(|r| {
            r.servers.entry(id.into()).or_insert_with(|| Known { host_id: st.host_id.clone(), name: name.into(), owed: true, ..Default::default() });
        })?;
        let cert = certify(&owner.keys, &st.host_id, name, "server", &st.key);
        st = status(ch, json!({ "action": "enroll", "owner": public, "cert": cert }))?;
    }
    absorb(owner, &st)?;
    let mut directory = vec![owner.me()];
    directory.extend(hosts(owner).into_iter().map(|h| Host { relay: false, ..h }));
    let machine = lock(&owner.servers).get(id).map(|l| l.machine.clone()).unwrap_or_default();
    let offer = if machine.is_empty() { None } else { super::phone::offer(&owner.dir, &machine) };
    let body = {
        let r = lock(&owner.record);
        Sync { owner: public, enabled: r.enabled, lan: r.lan, devices: r.allowed(), hosts: directory, offer }
    };
    let (enabled, sent) = (body.enabled, body.devices.clone());
    let mut body = serde_json::to_value(body).map_err(|e| e.to_string())?;
    body["action"] = json!("sync");
    let st = status(ch, body)?;
    absorb(owner, &st)?;
    noticed(&machine, st.edits);
    let moved = owner.edit(|r| {
        // Something that changed during this sync is still owed.
        let owed = r.enabled != enabled || r.allowed() != sent;
        let known = Known { host_id: st.host_id.clone(), key: st.key.clone(), name: name.into(), endpoints: st.endpoints.clone(), released: false, owed };
        let was = r.servers.insert(id.into(), known.clone());
        was.map(|k| Known { owed, ..k }) != Some(known)
    })?;
    if moved {
        // The other servers' directories are now out of date.
        owner.kick();
    }
    Ok(Done { state: "owned", detail: st.error, pushed: sent.into_keys().collect() })
}

fn noticed(machine: &str, edits: i64) {
    if super::phone::server_edited(machine, edits) {
        super::nudge_captains();
    }
}

/// Take in revocations and sightings the server learned on its own.
fn absorb(owner: &Owner, st: &Status) -> Result<(), String> {
    let mut gone = Vec::new();
    owner.edit(|r| {
        for id in &st.revoked {
            if r.devices.iter().any(|d| d.id == *id) {
                r.devices.retain(|d| d.id != *id);
                gone.push(id.clone());
            }
        }
        if !gone.is_empty() {
            owe(r);
        }
        for d in &mut r.devices {
            if let Some(at) = st.seen.get(&d.id) {
                d.last_seen = d.last_seen.max(*at);
            }
        }
    })?;
    for id in gone {
        if let Some(g) = owner.gateway.get() {
            g.drop_device(&id);
        }
        owner.push();
    }
    Ok(())
}

/// Every owned server must hear about this change, even with access off.
pub(super) fn owe(r: &mut super::identity::Record) {
    for k in r.servers.values_mut().filter(|k| !k.released) {
        k.owed = true;
    }
}

/// Give connected servers a moment to learn of a new device before its phone dials them.
pub(super) fn await_push(owner: &Owner, device: &str, wait: Duration) {
    let until = Instant::now() + wait;
    while Instant::now() < until && lock(&owner.servers).values().any(|l| l.state == "owned" && !l.pushed.contains(device)) {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Give up ownership. A server this identity no longer owns counts as released.
fn let_go(owner: &Owner, ch: &dyn Channel, only: &str) -> Result<(), String> {
    let st = ask(owner, ch)?;
    if st.ownership != "owned" || (!only.is_empty() && only != st.host_id) {
        return Ok(());
    }
    absorb(owner, &st)?;
    status(ch, json!({ "action": "release", "owner": owner.keys.owner.public_b64(), "host_id": st.host_id }))?;
    Ok(())
}

fn let_go_over(owner: &Owner, machine: &str, features: &[String], only: &str) -> Result<(), String> {
    if !supported(features) {
        return Err("This server needs an update before it can be released.".into());
    }
    let_go(owner, &Wire(machine), only)
}

pub(super) fn release(owner: &Owner, id: &str) -> Result<(), String> {
    let link = lock(&owner.servers).get(id).cloned().ok_or("Server not found.")?;
    if link.state != "owned" {
        return Err("Connect to this server first.".into());
    }
    let _one = lock(&link.turn);
    let (_, features) = dial(owner, id, &link.machine)?;
    let_go_over(owner, &link.machine, &features, "")?;
    owner.edit(|r| r.servers.insert(id.into(), Known { name: link.name.clone(), released: true, ..Default::default() }))?;
    if let Some(l) = lock(&owner.servers).get_mut(id) {
        l.state = "released";
        l.detail.clear();
    }
    owner.kick();
    Ok(())
}

fn must_be_on(owner: &Owner) -> Result<(), String> {
    if lock(&owner.record).enabled { Ok(()) } else { Err("Turn on mobile access first.".into()) }
}

pub(super) fn claim(owner: &Owner, id: &str) -> Result<(), String> {
    must_be_on(owner)?;
    owner.edit(|r| r.servers.remove(id))?;
    if let Some(l) = lock(&owner.servers).get_mut(id) {
        l.state = "checking";
    }
    owner.push();
    Ok(())
}

/// Clear the claim of the owner whose fingerprint the user confirmed, then claim.
pub(super) fn takeover(owner: &Owner, id: &str, from: &str) -> Result<(), String> {
    must_be_on(owner)?;
    let link = lock(&owner.servers).get(id).cloned().ok_or("Server not found.")?;
    if link.state != "other" || from.is_empty() || link.detail != from {
        return Err("This server's owner changed. Check it again.".into());
    }
    let _one = lock(&link.turn);
    let (generation, features) = dial(owner, id, &link.machine)?;
    if !supported(&features) {
        return Err("Update this server first.".into());
    }
    let outcome = take_over(owner, id, &link.name, from, &Wire(&link.machine));
    let failed = outcome.as_ref().err().cloned();
    if let Some(l) = lock(&owner.servers).get_mut(id) {
        match outcome {
            Ok(d) => l.settle(generation, Ok(d)),
            Err(_) => l.synced = None,
        }
    }
    owner.kick();
    failed.map_or(Ok(()), Err)
}

fn take_over(owner: &Owner, id: &str, name: &str, from: &str, ch: &dyn Channel) -> Result<Done, String> {
    status(ch, json!({ "action": "takeover", "owner": owner.keys.owner.public_b64(), "from": from }))?;
    owner.edit(|r| r.servers.remove(id))?;
    sync(owner, id, name, ch)
}

// ---------- Removing servers ----------

fn token_key(key: &str) -> String {
    format!("{}:{key}", super::identity::FILE)
}

fn keep_token(key: &str, token: &str) -> bool {
    !cfg!(test) && crate::secrets::set_agent_token(&token_key(key), token).is_ok()
}

fn kept_token(key: &str) -> Option<String> {
    if cfg!(test) { None } else { crate::secrets::get_agent_token(&token_key(key)) }
}

pub(super) fn forget_leaving(owner: &Owner, key: &str) -> Result<(), String> {
    let was = owner.edit(|r| r.leaving.remove(key))?;
    lock(&owner.leaving).remove(key);
    if was.is_some_and(|l| l.machine.is_some()) && !cfg!(test) {
        let _ = crate::secrets::delete_agent_token(&token_key(key));
    }
    Ok(())
}

/// The same server is configured again, so this sync settles what was owed to it.
fn settle_leaving(owner: &Owner, st: &Status) {
    let keys: Vec<String> = lock(&owner.record).leaving.iter().filter(|(_, l)| !l.host_id.is_empty() && l.host_id == st.host_id).map(|(k, _)| k.clone()).collect();
    for key in keys {
        let _ = forget_leaving(owner, &key);
    }
}

fn retry_leaving(owner: &Arc<Owner>, eager: bool) {
    let due: Vec<(String, Leaving)> = lock(&owner.record).leaving.iter().filter(|(_, l)| l.machine.is_some()).map(|(k, l)| (k.clone(), l.clone())).collect();
    for (key, left) in due {
        {
            let mut tries = lock(&owner.leaving);
            let t = tries.entry(key.clone()).or_default();
            t.eager |= eager;
            if t.busy || !t.due(Instant::now()) {
                continue;
            }
            t.busy = true;
            t.eager = false;
        }
        let owner = owner.clone();
        std::thread::spawn(move || {
            let outcome = (|| {
                let machine = left.machine.clone().ok_or("No address is left for this server.")?;
                let token = kept_token(&key).ok_or("This desktop no longer has a login for this server.")?;
                let id = machine.id.clone();
                let got = open(machine, token, DIAL).and_then(|(_, f)| let_go_over(&owner, &id, &f, &left.host_id));
                socket::close_quietly(&id);
                got?;
                forget_leaving(&owner, &key)
            })();
            if let Err(why) = outcome {
                if let Some(t) = lock(&owner.leaving).get_mut(&key) {
                    t.miss(why);
                    t.busy = false;
                }
            }
            (owner.notify)();
        });
    }
}

/// What a removal does to the server's ownership.
#[derive(Clone, Copy, PartialEq)]
pub enum Removal {
    /// The server row goes away.
    Forget,
    /// The row stays but loses its login, so it must not be claimed again on its own.
    Unlink,
    /// The row moves to another machine. The user already confirmed that.
    Move,
}

/// Release `id` before `work` removes it. `wiped` runs before `work` and reports
/// whether it cleared the server's mobile state itself.
pub(super) fn removing<T>(
    owner: &Owner,
    id: &str,
    how: Removal,
    force: bool,
    wiped: Option<&mut dyn FnMut() -> bool>,
    work: impl FnOnce() -> crate::error::Result<T>,
) -> crate::error::Result<T> {
    use crate::error::Error;
    discover(owner);
    let (turn, down) = {
        let mut links = lock(&owner.servers);
        match links.get_mut(id) {
            Some(l) => {
                l.removing = true;
                (Some(l.turn.clone()), l.missed.is_some_and(|at| at.elapsed() < Duration::from_secs(60)))
            }
            None => (None, false),
        }
    };
    let _one = turn.as_ref().map(|t| lock(t));
    let resume = |gone: bool, why: &str| {
        let mut links = lock(&owner.servers);
        if gone {
            links.remove(id);
        } else if let Some(l) = links.get_mut(id) {
            l.removing = false;
            l.synced = None;
            if !why.is_empty() {
                l.miss(why.into());
            }
        }
        drop(links);
        owner.kick();
        (owner.notify)();
    };

    let (known, recovered) = {
        let r = lock(&owner.record);
        (r.servers.get(id).cloned(), r.recovered)
    };
    let conn = crate::appdb::open(&owner.dir);
    let found = conn.as_ref().ok().and_then(|conn| {
        let row = agent_server::list_servers(conn, |_| false).ok()?.into_iter().find(|r| r.id == id)?;
        let machines = config::list_machines(conn).unwrap_or_default();
        let machine = machine_of(&row, &machines).cloned();
        let token = hosted::server_token_for(conn, id).ok();
        Some((row, machine, token))
    });
    drop(conn);
    let owned = known.as_ref().is_some_and(|k| !k.released);
    let maybe = known.is_none() && recovered && found.as_ref().is_some_and(|(_, _, t)| t.is_some());
    let name = found.as_ref().map(|(r, _, _)| r.name.clone()).or_else(|| known.as_ref().map(|k| k.name.clone())).unwrap_or_else(|| "this server".into());
    let (machine, token) = found.map(|(_, m, t)| (m, t)).unwrap_or_default();

    let mut released = !(owned || maybe);
    let mut why = String::new();
    let at = machine.as_ref().map(|m| m.id.as_str()).unwrap_or("");
    // The user just saw it fail and chose to go on, so the retry happens later.
    let skip = force && down && sync_link::features(at, Duration::ZERO).is_err();
    if !released && !skip {
        let tried = match dial_within(owner, id, at, LEAVE_DIAL) {
            Ok((_, f)) if maybe && !supported(&f) => Ok(()),
            Ok((_, f)) => let_go_over(owner, at, &f, ""),
            Err(e) => Err(e),
        };
        match tried {
            Ok(()) => released = true,
            Err(e) => why = e,
        }
    }
    if let Some(wipe) = wiped {
        released |= wipe();
    }
    if !released && !force && how != Removal::Move {
        resume(false, &why);
        let next = if machine.is_some() && token.is_some() {
            "If you continue, TwanAgent keeps this server's login and keeps trying to release it in the background."
        } else {
            "If you continue, you'll need to add the server again to release it."
        };
        return Err(Error::Conflict(format!("{UNRELEASED} {name}. {why} Until it's released, your paired phones can keep using it. {next}")));
    }

    let mut left = None;
    if !released {
        let key = crypto::random_id("left");
        let kept = match (machine, token) {
            (Some(m), Some(t)) if keep_token(&key, &t) => Some(Machine { id: key.clone(), secret_account: None, ..m }),
            _ => None,
        };
        let host_id = known.as_ref().map(|k| k.host_id.clone()).unwrap_or_default();
        // Saved before the row goes, so a crash in between can't orphan the server.
        if let Err(e) = owner.edit(|r| r.leaving.insert(key.clone(), Leaving { host_id, name: name.clone(), machine: kept })) {
            if !cfg!(test) {
                let _ = crate::secrets::delete_agent_token(&token_key(&key));
            }
            resume(false, "");
            return Err(Error::Other(e));
        }
        left = Some(key);
    }
    let out = work();
    match (&out, left) {
        (Err(_), Some(key)) => {
            let _ = forget_leaving(owner, &key);
        }
        (Ok(_), _) if known.is_some() || maybe => {
            let _ = owner.edit(|r| {
                if how == Removal::Unlink {
                    r.servers.insert(id.into(), Known { name: name.clone(), released: true, ..Default::default() });
                } else {
                    r.servers.remove(id);
                }
            });
        }
        _ => {}
    }
    resume(out.is_ok(), "");
    out
}

/// Servers reached through this machine.
pub(super) fn on_machine(owner: &Owner, machine: &str) -> Vec<String> {
    let Ok(conn) = crate::appdb::open(&owner.dir) else { return Vec::new() };
    let rows = agent_server::list_servers(&conn, |_| false).unwrap_or_default();
    let machines = config::list_machines(&conn).unwrap_or_default();
    rows.into_iter().filter(|r| machine_of(r, &machines).is_some_and(|m| m.id == machine)).map(|r| r.id).collect()
}

pub(super) fn hosts(owner: &Owner) -> Vec<Host> {
    let links = lock(&owner.servers).clone();
    let r = lock(&owner.record);
    let mut out: Vec<Host> = r
        .servers
        .iter()
        .filter(|(_, k)| !k.released && !k.host_id.is_empty() && !k.key.is_empty())
        .filter_map(|(id, k)| {
            let link = links.get(id)?;
            Some(Host { id: k.host_id.clone(), name: k.name.clone(), kind: "server".into(), endpoints: k.endpoints.clone(), relay: link.relayable(), key: k.key.clone() })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    out.dedup_by(|a, b| a.id == b.id);
    out
}

pub(super) fn view(owner: &Owner) -> Vec<Value> {
    let links = lock(&owner.servers).clone();
    let tries = lock(&owner.leaving).clone();
    let r = lock(&owner.record);
    let mut rows: Vec<_> = links.into_iter().collect();
    rows.sort_by_key(|(id, l)| (l.name.to_lowercase(), id.clone()));
    let mut out: Vec<Value> = rows
        .into_iter()
        .map(|(id, l)| {
            let known = r.servers.get(&id);
            let owned = known.is_some_and(|k| !k.released);
            let released = known.is_some_and(|k| k.released) && l.state == "offline";
            json!({
                "id": id,
                "name": l.name,
                "state": if released { "released" } else { l.state },
                "detail": l.detail,
                "owned": owned,
                "direct": known.is_some_and(|k| !k.endpoints.is_empty()),
                "pending": if l.state == "owned" { l.pushed.iter().any(|d| !r.devices.iter().any(|x| x.id == *d)) } else { known.is_some_and(|k| k.owed) },
            })
        })
        .collect();
    for (key, l) in &r.leaving {
        let t = tries.get(key);
        out.push(json!({
            "id": key,
            "name": l.name,
            "state": "leaving",
            "detail": t.map(|t| t.detail.as_str()).unwrap_or(""),
            "owned": true,
            "direct": false,
            "pending": true,
            "retrying": l.machine.is_some(),
        }));
    }
    out
}

/// The way to one server for relayed calls.
trait Route: Send + std::marker::Sync {
    /// The machine whose link is up and in step, waking it if it dropped.
    fn wake(&self) -> RpcResult<String>;
    fn ask(&self, machine: &str, body: Value) -> Result<Value, String>;
    /// A phone changed a captain there.
    fn edited(&self, _machine: &str) {}
}

struct Live {
    owner: Weak<Owner>,
    id: String,
    device: String,
}

fn away() -> RpcError {
    RpcError::unavailable("The desktop can't reach this server right now.")
}

impl Route for Live {
    fn wake(&self) -> RpcResult<String> {
        let owner = self.owner.upgrade().ok_or_else(away)?;
        let link = lock(&owner.servers).get(&self.id).cloned().ok_or_else(away)?;
        if link.removing {
            return Err(away());
        }
        let current = link.pushed.contains(&self.device);
        if current && link.state == "owned" && sync_link::features(&link.machine, Duration::ZERO).is_ok_and(|(g, _)| g == link.generation) {
            return Ok(link.machine);
        }
        if link.missed.is_some_and(|at| at.elapsed() < WAKE_GAP) {
            return Err(away());
        }
        let state = reach(&owner, &self.id);
        (owner.notify)();
        match state {
            "owned" => Ok(link.machine),
            "other" | "released" | "unclaimed" | "needs_update" => Err(RpcError::forbidden("This host can't be reached through here.")),
            _ => Err(away()),
        }
    }

    fn ask(&self, machine: &str, body: Value) -> Result<Value, String> {
        Wire(machine).call(body)
    }

    fn edited(&self, machine: &str) {
        noticed(machine, super::now_ms());
    }
}

struct Relay {
    route: Box<dyn Route>,
    owner: String,
    device: String,
}

impl Relay {
    fn forward(&self, call: Call, key: &str) -> RpcResult<Reply> {
        let mut body = json!({ "action": "relay", "owner": self.owner, "device": self.device, "call": call });
        if !key.is_empty() {
            body["key"] = json!(key);
        }
        let edits = matches!(&call, Call::Settings { ask } if !ask.reads());
        let again = match call {
            Call::Captains | Call::View { .. } | Call::Live { .. } | Call::Member { .. } | Call::Seen { .. } | Call::Models { .. } | Call::Doc { .. } => true,
            Call::Send { .. } => !key.is_empty(),
            Call::Settings { ask } => ask.repeatable(),
            _ => false,
        };
        let machine = self.route.wake()?;
        let mut got = self.route.ask(&machine, body.clone());
        if got.is_err() && again {
            // The link may have died under this call.
            got = self.route.ask(&self.route.wake()?, body);
        }
        let mut v = got.map_err(|_| away())?;
        if !v["failure"].is_null() {
            return Err(serde_json::from_value(v["failure"].take()).unwrap_or_else(|_| RpcError::internal()));
        }
        if edits {
            self.route.edited(&machine);
        }
        serde_json::from_value(v["reply"].take()).map_err(|_| RpcError::internal())
    }
}

impl Backend for Relay {
    fn call(&self, call: Call) -> RpcResult<Reply> {
        self.forward(call, "")
    }

    fn send(&self, captain_id: String, text: String, key: &str) -> RpcResult<Reply> {
        self.forward(Call::Send { captain_id, text }, key)
    }
}

pub(super) fn relay(owner: &Owner, host: &str, device: &str) -> Option<Arc<dyn Backend>> {
    let ids: Vec<String> = lock(&owner.record).servers.iter().filter(|(_, k)| k.host_id == host && !k.released).map(|(id, _)| id.clone()).collect();
    let id = {
        let links = lock(&owner.servers);
        // An unreachable server is still tried, so a phone holding an older list can wake it.
        ids.into_iter().find(|id| links.get(id).is_some_and(|l| l.relayable() || l.state == "unreachable"))?
    };
    let route = Box::new(Live { owner: owner.me_ref.clone(), id, device: device.into() });
    Some(Arc::new(Relay { route, owner: owner.keys.owner.public_b64(), device: device.into() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use twanagent_service::mobile::crypto::SigningKey;

    struct Fake(RefCell<Status>, RefCell<Vec<Value>>);
    impl Fake {
        fn new(ownership: &str) -> Self {
            let key = SigningKey::from_seed(&[5; 32]).unwrap().public_b64();
            let owner_fingerprint = if ownership == "other" { "abcd".into() } else { String::new() };
            Fake(RefCell::new(Status { host_id: "h1".into(), key, ownership: ownership.into(), owner_fingerprint, ..Default::default() }), RefCell::default())
        }
        fn count(&self, action: &str) -> usize {
            self.1.borrow().iter().filter(|b| b["action"] == action).count()
        }
        fn devices(&self) -> Vec<String> {
            let all = self.1.borrow();
            let last = all.iter().rev().find(|b| b["action"] == "sync").unwrap();
            serde_json::from_value::<BTreeMap<String, String>>(last["devices"].clone()).unwrap().into_keys().collect()
        }
    }
    impl Channel for Fake {
        fn call(&self, body: Value) -> Result<Value, String> {
            self.1.borrow_mut().push(body.clone());
            let mut st = self.0.borrow_mut();
            match body["action"].as_str().unwrap() {
                "enroll" => {
                    st.ownership = "owned".into();
                    st.cert = serde_json::from_value(body["cert"].clone()).unwrap();
                }
                "release" | "takeover" => {
                    st.ownership = "none".into();
                    st.cert = None;
                }
                _ => {}
            }
            Ok(serde_json::to_value(&*st).unwrap())
        }
    }

    fn device(o: &Owner, id: &str) {
        o.edit(|r| r.devices.push(super::super::identity::Device { id: id.into(), key: "k".into(), ..Default::default() })).unwrap();
    }

    #[test]
    fn servers_are_enrolled_once_and_foreign_ones_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let o = super::super::tests::owner(dir.path());
        let fake = Fake::new("none");
        assert!(!wanted(&o, "s1"));
        assert_eq!(sync(&o, "s1", "Box", &fake).unwrap().state, "unclaimed");
        assert_eq!(fake.count("enroll"), 0);
        assert!(claim(&o, "s1").is_err());
        o.edit(|r| r.enabled = true).unwrap();
        device(&o, "d1");
        device(&o, "d2");
        assert_eq!(sync(&o, "s1", "Box", &fake).unwrap().state, "owned");
        assert_eq!(fake.devices(), ["d1", "d2"]);
        o.edit(|r| r.enabled = false).unwrap();
        o.forget("d1").unwrap();
        assert!(wanted(&o, "s1"), "a revocation is owed even with access off");
        assert_eq!(sync(&o, "s1", "Box", &fake).unwrap().pushed.len(), 1);
        assert_eq!(fake.devices(), ["d2"]);
        assert!(!wanted(&o, "s1"));
        assert_eq!(fake.count("enroll"), 1);
        lock(&o.servers).insert("s1".into(), Link { state: "offline", machine: "m1".into(), ..Default::default() });
        assert!(hosts(&o)[0].relay, "a link that isn't up yet can be woken");
        assert_eq!(hosts(&o)[0].key, fake.0.borrow().key);
        assert!(relay(&o, "h1", "d").is_some());
        lock(&o.servers).get_mut("s1").unwrap().miss("down".into());
        assert!(!hosts(&o)[0].relay);
        assert_eq!(view(&o)[0]["state"], "unreachable");
        assert_eq!(relay(&o, "h1", "d").unwrap().call(Call::Captains).unwrap_err().code, "unavailable");

        o.edit(|r| r.enabled = true).unwrap();
        assert!(wanted(&o, "s1") && wanted(&o, "new"));
        let other = Fake::new("other");
        assert_eq!(sync(&o, "s2", "Box", &other).unwrap().state, "other");
        assert_eq!(other.1.borrow().len(), 1);
        assert!(takeover(&o, "s2", "abcd").is_err());
        assert_eq!(take_over(&o, "s2", "Box", "abcd", &other).unwrap().state, "owned");
        o.edit(|r| r.servers.insert("s3".into(), Known { released: true, ..Default::default() })).unwrap();
        assert!(!wanted(&o, "s3"));
    }

    #[test]
    fn a_recreated_record_clears_old_devices_with_access_off() {
        let dir = tempfile::tempdir().unwrap();
        let o = super::super::tests::owner(dir.path());
        o.edit(|r| r.recovered = true).unwrap();
        assert!(wanted(&o, "s1"));
        lock(&o.servers).insert("s1".into(), Link { state: "offline", ..Default::default() });
        recovered(&o);
        assert!(wanted(&o, "s1"));
        let fake = Fake::new("owned");
        let d = sync(&o, "s1", "Box", &fake).unwrap();
        assert!(fake.devices().is_empty());
        lock(&o.servers).get_mut("s1").unwrap().settle(1, Ok(d));
        recovered(&o);
        assert!(!wanted(&o, "s1"));
    }

    #[test]
    fn removing_an_unreachable_server_warns_and_remembers() {
        let dir = tempfile::tempdir().unwrap();
        let o = super::super::tests::owner(dir.path());
        let fake = Fake::new("owned");
        let_go(&o, &fake, "older").unwrap();
        assert_eq!(fake.count("release"), 0);
        let_go(&o, &fake, "h1").unwrap();
        assert_eq!(fake.count("release"), 1);

        assert_eq!(removing(&o, "free", Removal::Forget, false, None, || Ok(1)).unwrap(), 1);
        let conn = crate::appdb::open(dir.path()).unwrap();
        let row = agent_server::insert_server(&conn, agent_server::NewAgentServer { name: "Box".into(), user: "me".into(), host: "box.invalid".into(), port: 22, machine_id: None }).unwrap();
        let own = || o.edit(|r| r.servers.insert(row.id.clone(), Known { host_id: "h1".into(), key: "k".into(), name: "Box".into(), ..Default::default() })).unwrap();
        own();
        let err = removing(&o, &row.id, Removal::Forget, false, None, || -> crate::error::Result<()> { panic!("removed") }).unwrap_err();
        assert!(err.to_string().starts_with(UNRELEASED));
        assert!(lock(&o.record).servers.contains_key(&row.id));

        removing(&o, &row.id, Removal::Forget, false, Some(&mut || true), || Ok(())).unwrap();
        assert!(lock(&o.record).servers.is_empty() && lock(&o.record).leaving.is_empty());

        own();
        removing(&o, &row.id, Removal::Forget, true, None, || agent_server::delete_server(&conn, &row.id)).unwrap();
        assert_eq!(view(&o)[0]["state"], "leaving");
        let saved: super::super::identity::Record = serde_json::from_slice(&std::fs::read(dir.path().join(super::super::identity::FILE)).unwrap()).unwrap();
        assert_eq!(saved.leaving.len(), 1);
        // Added again, the same server is simply synced.
        sync(&o, "again", "Box", &Fake::new("owned")).unwrap();
        assert!(lock(&o.record).leaving.is_empty());
        // A row that vanished some other way isn't dropped silently.
        discover(&o);
        assert_eq!(lock(&o.record).leaving.len(), 1);
    }

    #[test]
    fn failed_dials_back_off_until_the_user_asks() {
        assert_eq!(backoff(1), FIRST_RETRY);
        assert_eq!(backoff(2), FIRST_RETRY * 2);
        assert_eq!(backoff(40), LAST_RETRY);
        let mut l = Link::default();
        assert!(l.due(Instant::now()));
        l.miss("x".into());
        let at = l.missed.unwrap();
        assert!(!l.due(at + Duration::from_secs(5)));
        assert!(l.due(at + FIRST_RETRY));
        l.eager = true;
        assert!(l.due(at));
        l.settle(1, Ok(done("owned", String::new())));
        assert_eq!(l.misses, 0);
    }

    struct Flaky(Arc<AtomicUsize>, Arc<AtomicUsize>);
    impl Route for Flaky {
        fn wake(&self) -> RpcResult<String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok("m".into())
        }
        fn ask(&self, _: &str, body: Value) -> Result<Value, String> {
            if self.1.fetch_add(1, Ordering::SeqCst) % 2 == 0 {
                return Err("the live socket closed".into());
            }
            assert_eq!(body["key"], "k");
            Ok(json!({ "reply": Reply::Sent { queued: false } }))
        }
    }

    #[test]
    fn relay_wakes_a_dropped_link_and_retries_only_safe_calls() {
        let (wakes, asks) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let r = Relay { route: Box::new(Flaky(wakes.clone(), asks.clone())), owner: "o".into(), device: "d".into() };
        assert_eq!(r.send("c".into(), "hi".into(), "k").unwrap(), Reply::Sent { queued: false });
        assert_eq!(wakes.load(Ordering::SeqCst), 2);
        assert_eq!(r.call(Call::Stop { captain_id: "c".into(), member_id: None }).unwrap_err().code, "unavailable");
        assert_eq!(asks.load(Ordering::SeqCst), 3);
    }
}
