//! The side channel for turn streams and incremental reads on a machine's socket.
//!
//! Each connection asks which features the server has. A plain hello frame
//! follows that question. The server reads in order and answers the question
//! at once, so a hello reply that comes first means an older server.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;

use super::socket::Target;
use crate::error::{Error, Result};

const PROBE: &str = "sync-probe";
const PING_EVERY: Duration = Duration::from_secs(15);
const SILENT_LIMIT: Duration = Duration::from_secs(50);

#[derive(Default)]
struct Link {
    out: Option<UnboundedSender<String>>,
    /// `None` while the question is open.
    features: Option<Vec<String>>,
    /// What the last connection offered. Kept across a drop.
    known: Option<Vec<String>>,
    generation: u64,
    /// The socket never came up. Later callers fall back at once for a while.
    missed: Option<Instant>,
    pending: HashMap<String, Sender<Value>>,
    subs: Vec<(u64, Sender<Value>)>,
}

#[derive(Default)]
struct Links {
    next: u64,
    map: HashMap<String, Link>,
}

fn links() -> &'static (Mutex<Links>, Condvar) {
    static LINKS: OnceLock<(Mutex<Links>, Condvar)> = OnceLock::new();
    LINKS.get_or_init(Default::default)
}

fn lock() -> MutexGuard<'static, Links> {
    links().0.lock().unwrap_or_else(|err| err.into_inner())
}

/// Whether this server offers `feature`. `None` when it could not be asked in time.
pub fn supports(target: &Target, feature: &str, wait: Duration) -> Option<bool> {
    super::socket::open_for_sync(target);
    let until = Instant::now() + wait;
    let mut all = lock();
    loop {
        if let Some(link) = all.map.get(&target.machine.id) {
            // A reconnect in progress keeps what the last connection said.
            if let Some(list) = link.features.as_ref().or(link.known.as_ref()) {
                return Some(list.iter().any(|f| f == feature));
            }
            if link.missed.is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
                return None;
            }
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            all.map.entry(target.machine.id.clone()).or_default().missed = Some(Instant::now());
            links().1.notify_all();
            return None;
        }
        all = links().1.wait_timeout(all, left).unwrap_or_else(|err| err.into_inner()).0;
    }
}

/// Machines whose link is up now, with its generation and features. Opens nothing.
pub fn connected() -> HashMap<String, (u64, Vec<String>)> {
    lock()
        .map
        .iter()
        .filter(|(_, link)| link.out.is_some())
        .filter_map(|(id, link)| Some((id.clone(), (link.generation, link.features.clone()?))))
        .collect()
}

fn wait_up(machine: &str, wait: Duration) -> Result<()> {
    let until = Instant::now() + wait;
    let mut all = lock();
    loop {
        if all.map.get(machine).is_some_and(|link| link.out.is_some() && link.features.is_some()) {
            return Ok(());
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Error::Other("the server did not answer".into()));
        }
        all = links().1.wait_timeout(all, left).unwrap_or_else(|err| err.into_inner()).0;
    }
}

pub fn send(machine: &str, value: &Value) -> bool {
    lock()
        .map
        .get(machine)
        .and_then(|link| link.out.as_ref())
        .is_some_and(|out| out.send(value.to_string()).is_ok())
}

pub fn call(target: &Target, project: &str, body: Value, wait: Duration) -> Result<Value> {
    super::socket::open_for_sync(target);
    call_on(&target.machine.id, project, body, wait)
}

/// The features of a link that is coming up. Opens nothing.
pub fn features(machine: &str, wait: Duration) -> Result<(u64, Vec<String>)> {
    wait_up(machine, wait)?;
    let all = lock();
    all.map
        .get(machine)
        .filter(|link| link.out.is_some())
        .and_then(|link| Some((link.generation, link.features.clone()?)))
        .ok_or_else(|| Error::Other("the live socket closed".into()))
}

/// Like `call`, over a link someone else opened. Opens nothing.
pub fn call_on(machine: &str, project: &str, mut body: Value, wait: Duration) -> Result<Value> {
    let started = Instant::now();
    wait_up(machine, wait.min(Duration::from_secs(15)))?;
    let req = uuid::Uuid::new_v4().to_string();
    body["type"] = json!("sync_call");
    body["req"] = json!(req);
    body["project"] = json!(project);
    let (tx, rx) = mpsc::channel();
    {
        let mut all = lock();
        let link = all.map.entry(machine.to_string()).or_default();
        let sent = link.out.as_ref().is_some_and(|out| out.send(body.to_string()).is_ok());
        if !sent {
            return Err(Error::Other("the live socket closed".into()));
        }
        link.pending.insert(req.clone(), tx);
    }
    let got = rx.recv_timeout(wait.saturating_sub(started.elapsed()).max(Duration::from_secs(1)));
    if let Some(link) = lock().map.get_mut(machine) {
        link.pending.remove(&req);
    }
    match got {
        Ok(reply) => match reply.get("error").and_then(Value::as_str) {
            Some(err) => Err(Error::Other(err.to_string())),
            None => Ok(reply),
        },
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(Error::Other("the live socket closed".into())),
        Err(_) => Err(Error::Other("the server did not answer".into())),
    }
}

/// Pushes for one machine, plus `link_up` and `link_down`.
pub struct Sub {
    machine: String,
    id: u64,
    pub rx: Receiver<Value>,
    /// The connection that was ready when this subscribed.
    pub up: bool,
}

pub fn subscribe(machine: &str) -> Sub {
    let (tx, rx) = mpsc::channel();
    let mut all = lock();
    all.next += 1;
    let id = all.next;
    let link = all.map.entry(machine.to_string()).or_default();
    link.subs.push((id, tx));
    let up = link.out.is_some() && link.features.is_some();
    Sub { machine: machine.to_string(), id, rx, up }
}

impl Drop for Sub {
    fn drop(&mut self) {
        if let Some(link) = lock().map.get_mut(&self.machine) {
            link.subs.retain(|(id, _)| *id != self.id);
        }
    }
}

fn fan(link: &Link, value: &Value) {
    for (_, tx) in &link.subs {
        let _ = tx.send(value.clone());
    }
}

/// One connection's share of this channel, owned by the socket loop.
pub(super) struct Feed {
    machine: String,
    generation: u64,
    out: UnboundedSender<String>,
    live: bool,
    heard: Instant,
    tick: tokio::time::Interval,
}

impl Feed {
    pub(super) fn open(machine: &str, out: &UnboundedSender<String>) -> Self {
        let generation = {
            let mut all = lock();
            let link = all.map.entry(machine.to_string()).or_default();
            link.generation += 1;
            link.out = Some(out.clone());
            link.features = None;
            link.generation
        };
        // `quiet`: older frames only for chats this desktop subscribed to by name.
        let _ = out.send(json!({ "type": "sync_hello", "quiet": true }).to_string());
        let probe = json!({
            "id": PROBE,
            "project": "",
            "frame": twanagent_service::ClientFrame::Hello { version: twanagent_service::PROTOCOL_VERSION },
        });
        let _ = out.send(probe.to_string());
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self { machine: machine.to_string(), generation, out: out.clone(), live: false, heard: Instant::now(), tick }
    }

    pub(super) async fn ready(&mut self) {
        self.tick.tick().await;
    }

    /// False when a server that answers pings has gone silent.
    pub(super) fn step(&mut self) -> bool {
        if !self.live {
            return true;
        }
        if self.heard.elapsed() > SILENT_LIMIT {
            return false;
        }
        self.out.send(json!({ "type": "turn_ping" }).to_string()).is_ok()
    }

    fn settle(&mut self, features: Vec<String>) {
        let mut all = lock();
        let Some(link) = all.map.get_mut(&self.machine) else {
            return;
        };
        if link.features.is_some() || link.generation != self.generation {
            return;
        }
        self.live = !features.is_empty();
        fan(link, &json!({ "type": "link_up", "features": features }));
        link.known = Some(features.clone());
        link.features = Some(features);
        links().1.notify_all();
    }

    pub(super) fn take(&mut self, text: &str) -> bool {
        self.heard = Instant::now();
        let ours = text.contains("\"sync_") || text.contains("\"turn_") || text.contains(PROBE);
        if !ours {
            return false;
        }
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return false;
        };
        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        if kind.is_empty() {
            if value.get("id").and_then(Value::as_str) == Some(PROBE) {
                self.settle(Vec::new());
                return true;
            }
            return false;
        }
        match kind {
            "sync_hello" => {
                let list = value.get("features").cloned().and_then(|v| serde_json::from_value(v).ok());
                self.settle(list.unwrap_or_default());
            }
            "sync_reply" => {
                let req = value.get("req").and_then(Value::as_str).unwrap_or("");
                let waiter = lock().map.get_mut(&self.machine).and_then(|link| link.pending.remove(req));
                if let Some(waiter) = waiter {
                    let _ = waiter.send(value);
                }
            }
            "turn_pong" => {}
            "turn_snapshot" | "turn_event" | "turn_started" | "turn_ended" => {
                if let Some(link) = lock().map.get(&self.machine) {
                    fan(link, &value);
                }
            }
            _ => return false,
        }
        true
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        let mut all = lock();
        if let Some(link) = all.map.get_mut(&self.machine) {
            if link.generation == self.generation {
                link.out = None;
                link.features = None;
                link.pending.clear();
                fan(link, &json!({ "type": "link_down" }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(body: impl FnOnce()) {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async { body() });
    }

    fn known(machine: &str) -> Option<Vec<String>> {
        lock().map.get(machine).and_then(|l| l.features.clone())
    }

    #[test]
    fn an_older_server_offers_nothing() {
        run(|| {
            let (out, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let mut feed = Feed::open("old-link", &out);
            assert!(rx.try_recv().unwrap().contains("sync_hello"));
            assert!(feed.take(r#"{"id":"sync-probe","frame":{"type":"error","message":"project is empty"}}"#));
            assert_eq!(known("old-link"), Some(vec![]));
            assert!(!feed.take(r#"{"type":"delta","text":"\"turn_x\"","watch":"c"}"#));
            feed.heard = Instant::now() - SILENT_LIMIT * 2;
            assert!(feed.step());
        });
    }

    #[test]
    fn a_newer_server_keeps_its_features_and_reports_drops() {
        run(|| {
            let sub = subscribe("new-link");
            assert!(!sub.up);
            let (out, _rx) = tokio::sync::mpsc::unbounded_channel();
            let mut feed = Feed::open("new-link", &out);
            assert!(feed.take(r#"{"type":"sync_hello","features":["turn_stream"]}"#));
            assert!(feed.take(r#"{"id":"sync-probe","frame":{"type":"ok"}}"#));
            assert_eq!(known("new-link"), Some(vec!["turn_stream".to_string()]));
            assert_eq!(sub.rx.try_recv().unwrap()["type"], "link_up");
            assert!(feed.take(r#"{"type":"turn_event","watch":"c"}"#));
            assert_eq!(sub.rx.try_recv().unwrap()["watch"], "c");
            feed.heard = Instant::now() - SILENT_LIMIT * 2;
            assert!(!feed.step());
            drop(feed);
            assert_eq!(sub.rx.try_recv().unwrap()["type"], "link_down");
        });
    }
}
