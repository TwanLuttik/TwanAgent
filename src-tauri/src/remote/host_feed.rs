//! Live host readings for the screens that show them.
//!
//! Each open screen holds a watch. While a machine has one, its socket asks the
//! server for changes only and merges them back into whole readings. A server
//! that does not answer that request keeps pushing whole readings as before.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::Notify;
use twanagent_service::host::{HostDetails, HostSample};
use twanagent_service::host_stream::{self, Decoder};

use super::socket::Target;

/// A watch the window stopped renewing, as after a reload, ends here.
const LEASE: Duration = Duration::from_secs(180);
const TICK: Duration = Duration::from_millis(500);
/// A little past the server's beat, so a real change usually lands first.
const FILL_AFTER: Duration = Duration::from_millis(2_500);
/// Past this silence the held reading is no longer vouched for.
const FILL_UNTIL: Duration = Duration::from_millis(12_000);
/// Heartbeats come every six seconds. This long without any traffic is a dead socket.
const DEAD_AFTER: Duration = Duration::from_secs(30);

/// One whole reading for the UI.
pub struct Reading {
    pub machine_id: String,
    pub port: u16,
    pub sample: HostSample,
    pub details: Option<HostDetails>,
    /// Names one unbroken change stream. `None` for servers that push whole readings.
    pub feed: Option<u64>,
    /// The frame as it arrived. `None` when the reading was repeated locally.
    pub wire: Option<String>,
}

type Sink = Arc<dyn Fn(Reading) + Send + Sync>;

struct Watch {
    server: String,
    until: Instant,
}

#[derive(Default)]
struct Registry {
    watches: HashMap<String, Watch>,
    /// Where each server's socket goes, learned when its history was read.
    servers: HashMap<String, Target>,
    wakes: HashMap<String, Arc<Notify>>,
    sink: Option<Sink>,
}

impl Registry {
    fn wanted(&self, machine_id: &str, now: Instant) -> bool {
        self.watches.values().any(|watch| {
            watch.until > now
                && self
                    .servers
                    .get(&watch.server)
                    .is_some_and(|target| target.machine.id == machine_id)
        })
    }

    fn set(&mut self, watcher: &str, server: &str, on: bool, now: Instant) {
        self.watches.retain(|_, watch| watch.until > now);
        if on {
            self.watches.insert(
                watcher.to_string(),
                Watch {
                    server: server.to_string(),
                    until: now + LEASE,
                },
            );
        } else {
            self.watches.remove(watcher);
        }
        for wake in self.wakes.values() {
            wake.notify_one();
        }
    }
}

fn registry() -> MutexGuard<'static, Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

/// Start, renew, or end one screen's watch on a server.
pub fn watch(watcher: &str, server: &str, on: bool) {
    let target = {
        let mut reg = registry();
        reg.set(watcher, server, on, Instant::now());
        reg.servers.get(server).filter(|_| on).cloned()
    };
    if let Some(target) = target {
        super::socket::open_for_host(&target);
    }
}

/// Remember how to reach a server, and where readings go.
pub fn know(server: &str, target: Target, sink: impl Fn(Reading) + Send + Sync + 'static) {
    let wanted = {
        let mut reg = registry();
        reg.sink.get_or_insert_with(|| Arc::new(sink));
        reg.servers.insert(server.to_string(), target.clone());
        for wake in reg.wakes.values() {
            wake.notify_one();
        }
        reg.wanted(&target.machine.id, Instant::now())
    };
    if wanted {
        super::socket::open_for_host(&target);
    }
}

fn emit(reading: Reading) {
    let sink = registry().sink.clone();
    if let Some(sink) = sink {
        sink(reading);
    }
}

struct Held {
    sample: HostSample,
    details: HostDetails,
    /// When `sample` arrived.
    heard: Instant,
    shown: Instant,
    shown_at: i64,
}

enum Phase {
    /// Asked, no answer yet. An older server never answers.
    Asking,
    Streaming {
        feed: u64,
        held: Option<Box<Held>>,
    },
}

/// The host stream of one connection. A reconnect builds a new one, so it
/// starts over from a full snapshot.
pub(super) struct Feed {
    machine_id: String,
    port: u16,
    out: UnboundedSender<String>,
    wake: Arc<Notify>,
    tick: tokio::time::Interval,
    watching: bool,
    phase: Phase,
    decoder: Decoder,
    /// Last traffic of any kind on this socket.
    traffic: Instant,
    sink: Box<dyn Fn(Reading) + Send>,
}

impl Feed {
    pub(super) fn open(machine_id: &str, port: u16, out: &UnboundedSender<String>) -> Self {
        let now = Instant::now();
        let (wake, watching) = {
            let mut reg = registry();
            let wake = Arc::new(Notify::new());
            reg.wakes.insert(machine_id.to_string(), wake.clone());
            (wake, reg.wanted(machine_id, now))
        };
        Self::start(
            machine_id,
            port,
            out.clone(),
            wake,
            watching,
            Box::new(emit),
            now,
        )
    }

    fn start(
        machine_id: &str,
        port: u16,
        out: UnboundedSender<String>,
        wake: Arc<Notify>,
        watching: bool,
        sink: Box<dyn Fn(Reading) + Send>,
        now: Instant,
    ) -> Self {
        let _ = out.send(host_stream::watch_text(watching));
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self {
            machine_id: machine_id.to_string(),
            port,
            out,
            wake,
            tick,
            watching,
            phase: Phase::Asking,
            decoder: Decoder::default(),
            traffic: now,
            sink,
        }
    }

    /// Resolves when `step` should run. Safe to drop inside `select!`.
    pub(super) async fn ready(&mut self) {
        tokio::select! {
            _ = self.wake.notified() => {}
            _ = self.tick.tick() => {}
        }
    }

    /// `false` when the socket looks dead and should be reopened.
    pub(super) fn step(&mut self) -> bool {
        let now = Instant::now();
        let wanted = registry().wanted(&self.machine_id, now);
        self.advance(wanted, now)
    }

    fn advance(&mut self, wanted: bool, now: Instant) -> bool {
        if wanted != self.watching {
            self.watching = wanted;
            if let Phase::Streaming { feed, held } = &mut self.phase {
                *feed = next_feed();
                *held = None;
                self.decoder = Decoder::default();
            }
            self.traffic = now;
            if self.out.send(host_stream::watch_text(wanted)).is_err() {
                return false;
            }
        }
        let Phase::Streaming { feed, held } = &mut self.phase else {
            return true;
        };
        if !self.watching {
            return true;
        }
        let Some(held) = held else { return true };
        if now.duration_since(self.traffic) >= DEAD_AFTER {
            return false;
        }
        let quiet = now.duration_since(held.heard);
        if quiet >= FILL_UNTIL || now.duration_since(held.shown) < FILL_AFTER {
            return true;
        }
        let mut sample = held.sample.clone();
        sample.at = (held.sample.at + quiet.as_millis() as i64).max(held.shown_at + 1);
        held.shown = now;
        held.shown_at = sample.at;
        (self.sink)(Reading {
            machine_id: self.machine_id.clone(),
            port: self.port,
            sample,
            details: Some(held.details.clone()),
            feed: Some(*feed),
            wire: None,
        });
        true
    }

    /// `true` when the frame was a host frame and has been handled.
    pub(super) fn take(&mut self, text: &str) -> bool {
        self.receive(text, Instant::now())
    }

    fn receive(&mut self, text: &str, now: Instant) -> bool {
        self.traffic = now;
        if !text.contains("\"host") {
            return false;
        }
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return false;
        };
        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "host_watch" => {
                if matches!(self.phase, Phase::Asking) && host_stream::accepted(&value) {
                    self.phase = Phase::Streaming {
                        feed: next_feed(),
                        held: None,
                    };
                }
                true
            }
            "host" | "host_delta" => {
                self.read(kind, &value, text, now);
                true
            }
            _ => false,
        }
    }

    fn read(&mut self, kind: &str, value: &Value, text: &str, now: Instant) {
        let Phase::Streaming { feed, held } = &mut self.phase else {
            // Older server, or a frame sent before this one heard the request.
            if kind == "host" && self.watching {
                if let Ok(sample) = serde_json::from_value::<HostSample>(value.clone()) {
                    (self.sink)(Reading {
                        machine_id: self.machine_id.clone(),
                        port: self.port,
                        sample,
                        details: value
                            .get("details")
                            .and_then(|item| serde_json::from_value(item.clone()).ok()),
                        feed: None,
                        wire: Some(text.to_string()),
                    });
                }
            }
            return;
        };
        if !self.watching {
            return;
        }
        let Some((sample, details)) = self.decoder.take(value) else {
            *held = None;
            self.decoder = Decoder::default();
            if kind == "host_delta" {
                let _ = self.out.send(host_stream::watch_text(true));
            }
            return;
        };
        let mut shown = sample.clone();
        // A repeated reading may sit just past this one. The UI drops older ones.
        if let Some(before) = held {
            if shown.at <= before.shown_at && before.shown_at - shown.at < 10_000 {
                shown.at = before.shown_at + 1;
            }
        }
        *held = Some(Box::new(Held {
            sample,
            details: details.clone(),
            heard: now,
            shown: now,
            shown_at: shown.at,
        }));
        (self.sink)(Reading {
            machine_id: self.machine_id.clone(),
            port: self.port,
            sample: shown,
            details: Some(details),
            feed: Some(*feed),
            wire: Some(text.to_string()),
        });
    }
}

fn next_feed() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
    use twanagent_service::host_stream::Encoder;

    struct Rig {
        feed: Feed,
        sent: UnboundedReceiver<String>,
        seen: Arc<Mutex<Vec<Reading>>>,
        t0: Instant,
    }

    impl Rig {
        fn new(watching: bool) -> Self {
            let (tx, sent) = unbounded_channel();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let into = seen.clone();
            let t0 = Instant::now();
            let sink = Box::new(move |reading| into.lock().unwrap().push(reading));
            let feed = Feed::start("m", 1, tx, Arc::new(Notify::new()), watching, sink, t0);
            Self {
                feed,
                sent,
                seen,
                t0,
            }
        }
        fn at(&self, ms: u64) -> Instant {
            self.t0 + Duration::from_millis(ms)
        }
        fn asked(&mut self) -> Option<bool> {
            let text = self.sent.try_recv().ok()?;
            serde_json::from_str::<Value>(&text).unwrap()["on"].as_bool()
        }
        fn hear(&mut self, text: &str, ms: u64) -> bool {
            let now = self.at(ms);
            self.feed.receive(text, now)
        }
        fn step(&mut self, wanted: bool, ms: u64) -> bool {
            let now = self.at(ms);
            self.feed.advance(wanted, now)
        }
        fn count(&self) -> usize {
            self.seen.lock().unwrap().len()
        }
    }

    const ACK: &str = r#"{"type":"host_watch","host_delta":1}"#;

    fn sample(at: i64, cpu_pct: u8) -> HostSample {
        HostSample {
            at,
            cpu_pct,
            mem_used: 4,
            mem_total: 8,
            disk_used: 1,
            disk_total: 9,
        }
    }

    fn details() -> HostDetails {
        HostDetails {
            cpu_brand: "Example CPU".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn an_older_server_keeps_working_and_is_never_timed_out() {
        let mut rig = Rig::new(true);
        assert_eq!(rig.asked(), Some(true));
        let mut frame = serde_json::to_value(sample(5, 40)).unwrap();
        frame["type"] = "host".into();
        assert!(rig.hear(&frame.to_string(), 0));
        assert!(!rig.hear(r#"{"type":"delta","text":"host"}"#, 0));
        assert!(rig.step(true, 120_000));
        let seen = rig.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].sample.cpu_pct, 40);
        assert!(seen[0].feed.is_none() && seen[0].details.is_none());
    }

    #[tokio::test]
    async fn changes_merge_and_quiet_spells_repeat_locally() {
        let mut rig = Rig::new(true);
        let mut enc = Encoder::default();
        rig.hear(ACK, 0);
        rig.hear(&enc.next(&sample(1_000, 10), &details()).unwrap(), 0);
        assert!(rig.step(true, 2_000));
        assert_eq!(rig.count(), 1);
        assert!(rig.step(true, 2_500));
        let delta = enc.next(&sample(3_000, 50), &details()).unwrap();
        rig.hear(&delta, 2_600);
        let seen = rig.seen.lock().unwrap();
        assert_eq!(seen.len(), 3);
        assert!(seen[1].wire.is_none());
        assert_eq!(seen[1].sample.at, 3_500);
        assert_eq!(seen[2].sample.cpu_pct, 50);
        assert!(seen[2].sample.at > seen[1].sample.at);
        assert_eq!(seen[2].details, Some(details()));
        assert_eq!(seen[2].wire.as_deref(), Some(delta.as_str()));
    }

    #[tokio::test]
    async fn silence_stops_repeats_and_then_drops_the_socket() {
        let mut rig = Rig::new(true);
        rig.hear(ACK, 0);
        rig.hear(
            &Encoder::default()
                .next(&sample(1_000, 10), &details())
                .unwrap(),
            0,
        );
        assert!(rig.step(true, 13_000));
        assert_eq!(rig.count(), 1);
        assert!(!rig.step(true, 30_000));
    }

    #[tokio::test]
    async fn watching_follows_the_screens() {
        let mut rig = Rig::new(false);
        assert_eq!(rig.asked(), Some(false));
        rig.hear(ACK, 0);
        assert!(rig.step(false, 60_000));
        assert!(rig.step(true, 60_000));
        assert_eq!(rig.asked(), Some(true));
        let first = Encoder::default()
            .next(&sample(1_000, 10), &details())
            .unwrap();
        rig.hear(&first, 60_000);
        assert!(rig.step(false, 61_000));
        assert_eq!(rig.asked(), Some(false));
        rig.hear(
            &json!({ "type": "host_delta", "at": 3_000, "cpu_pct": 90 }).to_string(),
            61_000,
        );
        assert!(rig.step(false, 200_000));
        assert_eq!(rig.count(), 1);
        assert!(rig.step(true, 200_000));
        rig.hear(&first, 200_000);
        let seen = rig.seen.lock().unwrap();
        assert_ne!(seen[0].feed, seen[1].feed);
    }

    #[tokio::test]
    async fn a_change_without_a_snapshot_asks_for_one() {
        let mut rig = Rig::new(true);
        rig.asked();
        rig.hear(ACK, 0);
        rig.hear(r#"{"type":"host_delta","at":5,"cpu_pct":9}"#, 0);
        assert_eq!(rig.asked(), Some(true));
        assert_eq!(rig.count(), 0);
    }

    #[test]
    fn a_forgotten_watch_expires() {
        let mut reg = Registry::default();
        let now = Instant::now();
        reg.set("a", "s", true, now);
        reg.set("b", "s", true, now + LEASE);
        assert!(!reg.watches.contains_key("a"));
        reg.set("b", "s", false, now + LEASE);
        assert!(reg.watches.is_empty());
    }
}
