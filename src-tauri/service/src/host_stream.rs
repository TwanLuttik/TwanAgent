//! Host readings for desktops that ask for changes only.
//!
//! A desktop opts in with `{"type":"host_watch","host_delta":1,"on":true}`.
//! The server acknowledges that once per socket, sends one full `host` frame,
//! and then `host_delta` frames holding only the fields that moved. A socket
//! that never opts in keeps receiving the full frame on every reading.
//! Older servers ignore `host_watch`, so the desktop keeps its old behavior.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde_json::{json, Map, Value};
use tokio::sync::mpsc::UnboundedSender;

use crate::host::{HostDetails, HostSample};

/// Version of this stream. Both sides must name the same one.
pub const VERSION: u64 = 1;
/// How often the server reads the machine.
pub const EVERY_MS: i64 = 2_000;
/// A quiet stream still says it is alive this often.
pub const HEARTBEAT_MS: i64 = 6_000;

const MIB: u64 = 1024 * 1024;
/// CPU points. One point of jitter is not worth a frame.
const CPU_STEP: u8 = 2;
/// The UI shows load with two decimals. This keeps it within a twentieth.
const LOAD_STEP: f64 = 0.05;

/// Half a percent of the total, at most half of the 0.1 GB the UI shows.
fn mem_step(total: u64) -> u64 {
    (total / 200).clamp(MIB, 50 * MIB)
}

/// Below the 50 MB the UI needs before it reports disk growth.
fn disk_step(total: u64) -> u64 {
    (total / 400).clamp(MIB, 25 * MIB)
}

/// Same edges as `hostTone` in the UI, so a warning is never held back.
fn tone(used: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    let share = used as f64 / total as f64;
    if share >= 0.92 {
        2
    } else if share >= 0.8 {
        1
    } else {
        0
    }
}

fn bytes_moved(sent: u64, now: u64, total: u64, step: u64) -> bool {
    sent != now
        && (sent.abs_diff(now) >= step
            || now == 0
            || sent == 0
            || tone(sent, total) != tone(now, total))
}

fn cpu_moved(sent: u8, now: u8) -> bool {
    sent != now
        && (sent.abs_diff(now) >= CPU_STEP
            || now == 0
            || now == 100
            || tone(sent.into(), 100) != tone(now.into(), 100))
}

fn load_moved(sent: &[f64], now: &[f64]) -> bool {
    sent.len() != now.len()
        || sent
            .iter()
            .zip(now)
            .any(|(a, b)| (a - b).abs() >= LOAD_STEP - 1e-9 || (*a != *b && *b == 0.0))
}

/// The client side of the handshake. `on` says whether anyone is looking.
pub fn watch_text(on: bool) -> String {
    json!({ "type": "host_watch", "host_delta": VERSION, "on": on }).to_string()
}

pub fn accepted(value: &Value) -> bool {
    value.get("host_delta").and_then(Value::as_u64) == Some(VERSION)
}

/// What one socket has been told.
#[derive(Debug, Default)]
pub struct Encoder {
    sent: Option<(HostSample, HostDetails)>,
}

impl Encoder {
    /// The next frame, or nothing when no field moved and a heartbeat is not due.
    pub fn next(&mut self, sample: &HostSample, details: &HostDetails) -> Option<String> {
        let Some((sent, known)) = self.sent.as_mut() else {
            self.sent = Some((sample.clone(), details.clone()));
            let mut value = serde_json::to_value(sample).ok()?;
            value["type"] = "host".into();
            value["host_delta"] = VERSION.into();
            value["details"] = serde_json::to_value(details).ok()?;
            return Some(value.to_string());
        };
        let mut out = Map::new();
        macro_rules! put {
            ($held:ident, $fresh:ident, $field:ident, $moved:expr) => {
                if $moved {
                    $held.$field = $fresh.$field.clone();
                    out.insert(stringify!($field).into(), json!($held.$field));
                }
            };
        }
        let mem_resized = sent.mem_total != sample.mem_total;
        let disk_resized = sent.disk_total != sample.disk_total;
        let swap_resized = known.swap_total != details.swap_total;
        put!(
            sent,
            sample,
            cpu_pct,
            cpu_moved(sent.cpu_pct, sample.cpu_pct)
        );
        put!(sent, sample, mem_total, mem_resized);
        put!(
            sent,
            sample,
            mem_used,
            sent.mem_used != sample.mem_used
                && (mem_resized
                    || bytes_moved(
                        sent.mem_used,
                        sample.mem_used,
                        sample.mem_total,
                        mem_step(sample.mem_total)
                    ))
        );
        put!(sent, sample, disk_total, disk_resized);
        put!(
            sent,
            sample,
            disk_used,
            sent.disk_used != sample.disk_used
                && (disk_resized
                    || bytes_moved(
                        sent.disk_used,
                        sample.disk_used,
                        sample.disk_total,
                        disk_step(sample.disk_total)
                    ))
        );
        put!(known, details, os, known.os != details.os);
        put!(known, details, kernel, known.kernel != details.kernel);
        put!(known, details, arch, known.arch != details.arch);
        put!(
            known,
            details,
            cpu_brand,
            known.cpu_brand != details.cpu_brand
        );
        put!(known, details, cores, known.cores != details.cores);
        put!(
            known,
            details,
            booted_at,
            known.booted_at != details.booted_at
        );
        put!(known, details, load, load_moved(&known.load, &details.load));
        put!(known, details, swap_total, swap_resized);
        put!(
            known,
            details,
            swap_used,
            known.swap_used != details.swap_used
                && (swap_resized
                    || bytes_moved(
                        known.swap_used,
                        details.swap_used,
                        details.swap_total,
                        mem_step(details.swap_total)
                    ))
        );
        let quiet = sample.at.saturating_sub(sent.at);
        // Readings land a little off the two second beat.
        if out.is_empty() && (0..HEARTBEAT_MS - 500).contains(&quiet) {
            return None;
        }
        sent.at = sample.at;
        out.insert("type".into(), "host_delta".into());
        out.insert("at".into(), sample.at.into());
        Some(Value::Object(out).to_string())
    }
}

/// The desktop's copy of the stream. A new socket starts with an empty one.
#[derive(Debug, Default)]
pub struct Decoder {
    held: Option<(Map<String, Value>, Map<String, Value>)>,
}

impl Decoder {
    /// Merge one frame. Nothing comes back for a delta without a snapshot,
    /// or for a frame that does not fit; the held copy is then unchanged.
    pub fn take(&mut self, value: &Value) -> Option<(HostSample, HostDetails)> {
        let mut frame = value.as_object()?.clone();
        let kind = frame.remove("type")?;
        let (sample, details) = match kind.as_str()? {
            "host" => {
                frame.remove("host_delta");
                let details = frame.remove("details")?.as_object()?.clone();
                (frame, details)
            }
            "host_delta" => {
                frame.get("at")?.as_i64()?;
                let (mut sample, mut details) = self.held.clone()?;
                for (key, item) in frame {
                    if sample.contains_key(&key) {
                        sample.insert(key, item);
                    } else if details.contains_key(&key) {
                        details.insert(key, item);
                    }
                }
                (sample, details)
            }
            _ => return None,
        };
        let merged = (
            serde_json::from_value(Value::Object(sample.clone())).ok()?,
            serde_json::from_value(Value::Object(details.clone())).ok()?,
        );
        self.held = Some((sample, details));
        Some(merged)
    }
}

struct Peer {
    tx: UnboundedSender<String>,
    /// Present while someone is watching.
    watch: Option<Encoder>,
}

#[derive(Default)]
struct Streams {
    peers: HashMap<u64, Peer>,
    latest: Option<(HostSample, HostDetails)>,
}

fn streams() -> MutexGuard<'static, Streams> {
    static STREAMS: OnceLock<Mutex<Streams>> = OnceLock::new();
    STREAMS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

/// `tx` must belong to a socket that already passed hello.
pub(crate) fn answer_watch(id: u64, tx: UnboundedSender<String>, value: &Value) {
    if !accepted(value) {
        return;
    }
    let on = value.get("on").and_then(Value::as_bool).unwrap_or(false);
    let mut state = streams();
    let Streams { peers, latest } = &mut *state;
    let peer = peers.entry(id).or_insert_with(|| {
        let _ = tx.send(json!({ "type": "host_watch", "host_delta": VERSION }).to_string());
        Peer { tx, watch: None }
    });
    peer.watch = on.then(Encoder::default);
    if let (Some(encoder), Some((sample, details))) = (peer.watch.as_mut(), latest.as_ref()) {
        if let Some(text) = encoder.next(sample, details) {
            let _ = peer.tx.send(text);
        }
    }
}

pub(crate) fn forget(id: u64) {
    streams().peers.remove(&id);
}

/// Send this reading to every opted-in socket. Returns their ids, which must
/// not also get the full frame.
pub(crate) fn publish(sample: &HostSample, details: &HostDetails) -> Vec<u64> {
    let mut state = streams();
    state.latest = Some((sample.clone(), details.clone()));
    let mut ids = Vec::with_capacity(state.peers.len());
    state.peers.retain(|id, peer| {
        if peer.tx.is_closed() {
            return false;
        }
        ids.push(*id);
        if let Some(text) = peer
            .watch
            .as_mut()
            .and_then(|enc| enc.next(sample, details))
        {
            let _ = peer.tx.send(text);
        }
        true
    });
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * MIB;

    fn sample(at: i64) -> HostSample {
        HostSample {
            at,
            cpu_pct: 20,
            mem_used: 6 * GIB,
            mem_total: 16 * GIB,
            disk_used: 120 * GIB,
            disk_total: 250 * GIB,
        }
    }

    fn details() -> HostDetails {
        HostDetails {
            os: "Linux (Ubuntu 24.04)".into(),
            kernel: "6.8.0-45-generic".into(),
            arch: "x86_64".into(),
            cpu_brand: "AMD EPYC 7763 64-Core Processor".into(),
            cores: 4,
            booted_at: 1_760_000_000_000,
            load: vec![0.52, 0.48, 0.40],
            swap_used: GIB / 2,
            swap_total: 2 * GIB,
        }
    }

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    const T: i64 = 1_765_000_000_000;

    #[test]
    fn a_snapshot_comes_first_and_then_only_changes() {
        let (mut enc, mut dec) = (Encoder::default(), Decoder::default());
        let first = enc.next(&sample(T), &details()).unwrap();
        assert!(accepted(&parse(&first)));
        assert_eq!(dec.take(&parse(&first)), Some((sample(T), details())));

        let mut moved = sample(T + 2_000);
        moved.cpu_pct = 35;
        let mut info = details();
        info.load[0] = 0.9;
        let delta = enc.next(&moved, &info).unwrap();
        assert_eq!(
            parse(&delta),
            json!({ "type": "host_delta", "at": T + 2_000, "cpu_pct": 35, "load": [0.9, 0.48, 0.40] })
        );
        assert_eq!(dec.take(&parse(&delta)), Some((moved, info)));
    }

    #[test]
    fn noise_is_silent_until_the_heartbeat() {
        let mut enc = Encoder::default();
        enc.next(&sample(T), &details()).unwrap();
        let mut noisy = sample(T + 2_000);
        noisy.cpu_pct = 21;
        noisy.mem_used += 10 * MIB;
        noisy.disk_used += 5 * MIB;
        let mut info = details();
        info.load[0] = 0.54;
        assert_eq!(enc.next(&noisy, &info), None);
        noisy.at = T + HEARTBEAT_MS;
        let beat = enc.next(&noisy, &info).unwrap();
        assert_eq!(
            parse(&beat),
            json!({ "type": "host_delta", "at": T + HEARTBEAT_MS })
        );
        // Drift adds up against what was sent, not against the last reading.
        noisy.at += 2_000;
        noisy.mem_used += 45 * MIB;
        let delta = parse(&enc.next(&noisy, &info).unwrap());
        assert_eq!(delta["mem_used"], noisy.mem_used);
    }

    #[test]
    fn crossing_a_warning_edge_is_always_sent() {
        assert!(cpu_moved(79, 80));
        assert!(cpu_moved(1, 0));
        assert!(!cpu_moved(40, 41));
        let total = 16 * GIB;
        let edge = total / 100 * 92;
        assert!(bytes_moved(edge - MIB, edge + MIB, total, mem_step(total)));
    }

    #[test]
    fn a_delta_needs_a_snapshot_and_a_bad_one_changes_nothing() {
        let mut dec = Decoder::default();
        assert_eq!(
            dec.take(&json!({ "type": "host_delta", "at": 1, "cpu_pct": 5 })),
            None
        );
        let first = Encoder::default().next(&sample(T), &details()).unwrap();
        dec.take(&parse(&first)).unwrap();
        assert_eq!(
            dec.take(&json!({ "type": "host_delta", "at": 1, "cpu_pct": "x" })),
            None
        );
        assert_eq!(
            dec.take(&json!({ "type": "host_delta", "at": T + 1 })),
            Some((sample(T + 1), details()))
        );
    }

    #[test]
    fn only_watchers_hear_readings_and_each_watch_starts_whole() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let id = u64::MAX;
        let ask = |on| parse(&watch_text(on));
        answer_watch(
            id,
            tx.clone(),
            &json!({ "type": "host_watch", "host_delta": 99 }),
        );
        assert!(!publish(&sample(T), &details()).contains(&id));

        answer_watch(id, tx.clone(), &ask(false));
        assert!(accepted(&parse(&rx.try_recv().unwrap())));
        assert!(publish(&sample(T + 2_000), &details()).contains(&id));
        assert!(rx.try_recv().is_err());

        answer_watch(id, tx.clone(), &ask(true));
        assert_eq!(parse(&rx.try_recv().unwrap())["type"], "host");
        answer_watch(id, tx.clone(), &ask(true));
        assert_eq!(parse(&rx.try_recv().unwrap())["type"], "host");
        answer_watch(id, tx, &ask(false));
        publish(&sample(T + 60_000), &details());
        assert!(rx.try_recv().is_err());
        forget(id);
        assert!(!publish(&sample(T), &details()).contains(&id));
    }

    #[test]
    fn a_typical_update_is_much_smaller() {
        let before = crate::realtime::host_push_with_details(&sample(T), &details()).len();
        let mut enc = Encoder::default();
        enc.next(&sample(T), &details()).unwrap();
        let mut moved = sample(T + 2_000);
        moved.cpu_pct = 31;
        let cpu = enc.next(&moved, &details()).unwrap().len();
        moved.at += 2_000;
        moved.cpu_pct = 40;
        moved.mem_used += GIB;
        let both = enc.next(&moved, &details()).unwrap().len();
        println!("before={before} cpu={cpu} cpu+mem={both}");
        assert!(both * 3 < before);
    }
}
