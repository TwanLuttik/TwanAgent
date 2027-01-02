//! Follows server turns over `sync_link` and paints them like local turns.
//!
//! Each followed chat holds the exact transcript the server has. A snapshot
//! replaces it, numbered events extend it, and a gap or a reconnect asks for
//! a fresh snapshot. The window always receives whole transcripts.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use twanagent_service::turn_stream::{FEATURE_RECEIPT, FEATURE_STREAM};
use twanagent_service::{conv_sync, ClientFrame, TurnEvent};

use super::conv_cache::{self, Loaded, Scope};
use super::socket::Target;
use super::sync_link;

const EVENT: &str = "dev-hosted-turn";
const READ_WAIT: Duration = Duration::from_secs(60);
const LOST: &str = "The connection dropped before your message reached the server.";

#[derive(Clone)]
pub(super) struct Place {
    pub data_dir: PathBuf,
    pub workspace: String,
    pub scope: Scope,
    pub target: Target,
}

impl Place {
    fn machine(&self) -> &str {
        &self.target.machine.id
    }
}

pub(super) fn supported(target: &Target) -> bool {
    sync_link::supports(target, FEATURE_STREAM, Duration::from_secs(15)) == Some(true)
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn rows(v: &Value, key: &str) -> Vec<Value> {
    v.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
}

#[derive(Debug, PartialEq)]
enum Step {
    Nothing,
    Paint(Value),
    Resync,
    End { error: Option<String>, stopped: bool },
}

/// What one followed chat knows.
#[derive(Default)]
struct Follower {
    id: String,
    /// This window sent a prompt and waits for the turn it starts.
    sending: bool,
    turn: String,
    skip: String,
    seq: u64,
    messages: Vec<Value>,
    /// Digests of a leading part of `messages`.
    hashes: conv_sync::Hashes,
    /// The settings of the followed chat, without its messages.
    head: Option<twanagent_service::Conversation>,
    phase: String,
    /// The attach request in flight.
    asking: String,
    /// The first attach of a sender was answered.
    primed: bool,
    /// Names this prompt on a server that keeps receipts.
    receipt: String,
    boot: String,
    /// The submit got no answer, so the server may not have the prompt.
    unsure: bool,
    /// What became of the prompt: "taken", "lost", "unsure", or nothing known.
    delivery: &'static str,
}

impl Follower {
    fn hashed(&mut self) -> &conv_sync::Hashes {
        let known = self.hashes.len();
        self.hashes.extend(&self.messages[known..]);
        &self.hashes
    }

    /// What this follower holds, as the base for reading the settled transcript.
    fn seen(&mut self) -> Option<conv_cache::Seen> {
        let mut head = self.head.take()?;
        self.hashed();
        head.messages = std::mem::take(&mut self.messages);
        Some((head, std::mem::take(&mut self.hashes)))
    }

    fn ask(&mut self) -> Value {
        self.asking = uuid::Uuid::new_v4().to_string();
        let marks = self.hashed().marks();
        let mut ask = json!({ "type": "turn_attach", "watch": self.id, "req": self.asking, "marks": marks });
        if self.awaits_receipt() {
            ask["receipt"] = json!(self.receipt);
            ask["boot"] = json!(self.boot);
        }
        ask
    }

    fn awaits_receipt(&self) -> bool {
        !self.receipt.is_empty() && self.turn.is_empty()
    }

    /// The prompt did not reach the server, or the server refused it before starting.
    fn lost(&mut self, error: &str) -> Step {
        self.delivery = "lost";
        Step::End { error: Some(error.to_string()), stopped: false }
    }

    /// Settle an unanswered submit by the server's receipt. `None` follows the snapshot.
    fn by_receipt(&mut self, v: &Value, asked: bool) -> Option<Step> {
        if !asked {
            if text(v, "receipt") == self.receipt {
                return None;
            }
            self.skip = text(v, "turn").to_string();
            return Some(Step::Nothing);
        }
        let fate = &v["fate"];
        let ours = text(fate, "turn");
        match text(fate, "state") {
            "lost" => Some(self.lost(LOST)),
            "done" => {
                let error = fate["error"].as_str().map(str::to_string);
                let stopped = fate["stopped"].as_bool() == Some(true);
                self.ended(error.as_deref(), stopped, fate["early"].as_bool() == Some(true));
                Some(Step::End { error, stopped })
            }
            "running" if v["active"].as_bool() == Some(true) && text(v, "turn") == ours => {
                self.skip.clear();
                None
            }
            "running" | "waiting" => {
                // Whatever runs now gives way to this prompt.
                self.skip = text(v, "turn").to_string();
                Some(Step::Nothing)
            }
            _ => {
                // The server restarted and forgot. The transcript has to tell.
                self.receipt.clear();
                None
            }
        }
    }

    fn ended(&mut self, error: Option<&str>, stopped: bool, early: bool) {
        if self.sending {
            self.delivery = if early && error.is_some() && !stopped { "lost" } else { "taken" };
        }
    }

    fn take(&mut self, v: &Value) -> Step {
        match text(v, "type") {
            "turn_snapshot" => self.snapshot(v),
            "turn_event" => self.event(v),
            _ => Step::Nothing,
        }
    }

    fn snapshot(&mut self, v: &Value) -> Step {
        let req = text(v, "req");
        let asked = !req.is_empty();
        if asked {
            if req != self.asking {
                return Step::Nothing;
            }
            self.asking.clear();
        } else if !self.asking.is_empty() {
            // The answer on its way is newer than this.
            return Step::Nothing;
        }
        let active = v["active"].as_bool() == Some(true);
        let turn = text(v, "turn").to_string();
        let first = !self.primed;
        self.primed = true;
        if self.sending && self.turn.is_empty() && asked && first {
            // Whatever runs now is the turn this prompt replaces.
            self.skip = if active { turn } else { text(v, "starting").to_string() };
            self.boot = text(v, "boot").to_string();
            return Step::Nothing;
        }
        if self.awaits_receipt() {
            if let Some(step) = self.by_receipt(v, asked) {
                return step;
            }
        }
        if !active {
            if !text(v, "starting").is_empty() {
                return Step::Nothing;
            }
            if self.unsure && self.turn.is_empty() {
                self.delivery = "unsure";
            }
            return Step::End { error: None, stopped: false };
        }
        if turn == self.skip {
            return Step::Nothing;
        }
        if !self.turn.is_empty() && self.turn != turn {
            // The followed turn ended while away and another began.
            return Step::End { error: None, stopped: false };
        }
        let from = v["from"].as_u64().unwrap_or(u64::MAX) as usize;
        let mut fresh = rows(v, "messages");
        let mut fits = from <= self.messages.len() && v["total"].as_u64() == Some((from + fresh.len()) as u64);
        let mut hashes = conv_sync::Hashes::default();
        if fits {
            self.hashed();
            hashes = self.hashes.clone();
            hashes.truncate(from);
            hashes.extend(&fresh);
            fits = hashes.digest() == text(v, "digest");
        }
        if !fits {
            if from == 0 {
                return Step::End { error: Some("the server sent an unreadable turn".into()), stopped: false };
            }
            self.messages.clear();
            self.hashes = conv_sync::Hashes::default();
            return Step::Resync;
        }
        self.messages.truncate(from);
        self.messages.append(&mut fresh);
        self.hashes = hashes;
        self.head = serde_json::from_value(json!({
            "id": self.id, "title": "", "created_at": text(v, "created_at"), "updated_at": "",
            "kind": text(v, "kind"), "compaction": v["compaction"],
        }))
        .ok();
        self.turn = turn;
        if self.sending {
            self.delivery = "taken";
        }
        self.seq = v["seq"].as_u64().unwrap_or(0);
        self.phase = text(v, "status").to_string();
        let mut status = self.phase.clone();
        let open = if !text(v, "text").is_empty() {
            Some(TurnEvent::Delta(" ".into()))
        } else if !text(v, "reasoning").is_empty() {
            Some(TurnEvent::Reasoning(" ".into()))
        } else {
            None
        };
        if let Some(open) = open.filter(|_| rows(v, "tools").is_empty()) {
            let frame = crate::workspace::local_turn::remote_frame(&self.id, &mut self.phase, open);
            if let Some(phase) = frame["phase"].as_str() {
                status = phase.to_string();
            }
        }
        Step::Paint(json!({
            "kind": "snapshot",
            "turn": self.turn,
            "started_at": v["started_at"],
            "chat_kind": v["kind"],
            "title": v["title"],
            "model": v["model"],
            "messages": self.messages,
            "context_usage": v["context_usage"],
            "compaction": v["compaction"],
            "text": v["text"],
            "reasoning": v["reasoning"],
            "status": status,
            "tools": v["tools"],
            "approval": v["approval"],
            "stopping": v["stopping"],
        }))
    }

    fn event(&mut self, v: &Value) -> Step {
        if !self.asking.is_empty() {
            return Step::Nothing;
        }
        let turn = text(v, "turn");
        let kind = text(v, "kind");
        let error = v["error"].as_str().map(str::to_string);
        let stopped = v["stopped"].as_bool() == Some(true);
        if self.turn.is_empty() {
            if self.awaits_receipt() && kind == "end" && text(v, "receipt") != self.receipt {
                return Step::Nothing;
            }
            if turn == self.skip || !self.primed {
                return Step::Nothing;
            }
            if kind == "end" {
                if !self.sending {
                    return Step::Resync;
                }
                self.ended(error.as_deref(), stopped, v["early"].as_bool() == Some(true));
                return Step::End { error, stopped };
            }
            return Step::Resync;
        }
        if turn != self.turn {
            return Step::Nothing;
        }
        let seq = v["seq"].as_u64().unwrap_or(0);
        if seq <= self.seq {
            return Step::Nothing;
        }
        if seq != self.seq + 1 {
            return Step::Resync;
        }
        self.seq = seq;
        let body = text(v, "text").to_string();
        let event = match kind {
            "end" => return Step::End { error, stopped },
            "status" => TurnEvent::Status(body),
            "delta" => TurnEvent::Delta(body),
            "reasoning" => TurnEvent::Reasoning(body),
            "refresh" => TurnEvent::Refresh,
            "tool" => TurnEvent::Tool {
                id: text(&v["tool"], "id").into(),
                name: text(&v["tool"], "name").into(),
                arguments: text(&v["tool"], "arguments").into(),
            },
            "saved" => {
                let from = v["from"].as_u64().unwrap_or(u64::MAX) as usize;
                if from > self.messages.len() {
                    return Step::Resync;
                }
                self.messages.truncate(from);
                self.hashes.truncate(from);
                self.messages.extend(rows(v, "messages"));
                if let Some(head) = self.head.as_mut() {
                    head.compaction = serde_json::from_value(v["compaction"].clone()).ok().flatten();
                }
                TurnEvent::Saved {
                    messages: self.messages.clone(),
                    from_index: 0,
                    context_usage: Some(v["context_usage"].clone()).filter(|c| !c.is_null()),
                    compaction: Some(v["compaction"].clone()).filter(|c| !c.is_null()),
                }
            }
            "approval" | "approval_done" | "stopping" => {
                return Step::Paint(json!({ "kind": "event", "event": { "kind": kind, "text": v["command"] } }));
            }
            _ => return Step::Nothing,
        };
        let mut frame = crate::workspace::local_turn::remote_frame(&self.id, &mut self.phase, event);
        match kind {
            "status" => frame["reset"] = v["reset"].clone(),
            "saved" => {
                frame["open"] = json!({ "text": v["text"], "reasoning": v["reasoning"], "tools": v["tools"] });
            }
            _ => {}
        }
        Step::Paint(json!({ "kind": "event", "event": frame }))
    }
}

struct Slot {
    machine: String,
    chat: String,
    stop: Arc<AtomicBool>,
    /// True once the prompt left. Held while it leaves, so a stop cannot pass it.
    sent: Arc<Mutex<bool>>,
    cancelled: Arc<AtomicBool>,
}

/// Stop a prompt this window sent. Returns the chat to cancel on the server,
/// or nothing when the prompt had not left and now never will.
pub(super) fn cancel(stream: &str) -> Option<String> {
    let (chat, sent, cancelled) = {
        let all = slots();
        let slot = all.get(stream)?;
        (slot.chat.clone(), slot.sent.clone(), slot.cancelled.clone())
    };
    cancelled.store(true, Ordering::SeqCst);
    let left = *sent.lock().unwrap_or_else(|e| e.into_inner());
    left.then_some(chat)
}

fn slots() -> MutexGuard<'static, HashMap<String, Slot>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    SLOTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn stop(stream: &str) {
    if let Some(slot) = slots().remove(stream) {
        slot.stop.store(true, Ordering::Relaxed);
    }
}

fn emit(app: &AppHandle, stream: &str, chat: &str, mut body: Value) {
    body["stream_id"] = json!(stream);
    body["conversation_id"] = json!(chat);
    let _ = app.emit(EVENT, body);
}

/// The stored transcript after a turn. `None` when it could not be read.
fn settled(place: &Place, id: &str, seen: Option<conv_cache::Seen>) -> Option<Value> {
    match conv_cache::load_over(&place.data_dir, &place.scope, &place.target, id, READ_WAIT, seen) {
        Ok(Loaded::Found(row)) => {
            let mut row = *row;
            super::hosted::after_sync(&place.data_dir, &place.scope, &row);
            crate::workspace::local_turn::captains::mark_captain(&place.data_dir, &mut row);
            serde_json::to_value(row).ok()
        }
        Ok(Loaded::Missing) => Some(Value::Null),
        Ok(Loaded::Unsupported) => {
            let frame = ClientFrame::GetConversation { id: id.into() };
            match super::socket::call(&place.target, &place.scope.project, &frame, READ_WAIT) {
                Ok(twanagent_service::ServerFrame::Conversation(row)) => serde_json::to_value(row).ok(),
                _ => None,
            }
        }
        Err(_) => None,
    }
}

/// Hand the prompt over once. With a receipt the server remembers that it came.
fn submit(place: &Place, frame: &ClientFrame, receipt: &str) -> crate::error::Result<twanagent_service::ServerFrame> {
    use twanagent_service::ServerFrame;
    let wait = Duration::from_secs(30);
    match frame {
        ClientFrame::SubmitPrompt(request) if !receipt.is_empty() => {
            let body = json!({ "op": "submit", "receipt": receipt, "request": request });
            let reply = sync_link::call(&place.target, &place.scope.project, body, wait)?;
            Ok(match reply["refused"].as_str() {
                Some(message) => ServerFrame::Error { message: message.to_string() },
                None => ServerFrame::Ok,
            })
        }
        _ => super::socket::call(&place.target, &place.scope.project, frame, wait),
    }
}

/// Follow one chat. With `send`, the prompt goes out once the stream is attached.
pub(super) fn follow(app: AppHandle, place: Place, stream: String, chat: String, send: Option<ClientFrame>) {
    let stop = Arc::new(AtomicBool::new(false));
    let sent = Arc::new(Mutex::new(send.is_none()));
    let cancelled = Arc::new(AtomicBool::new(false));
    slots().insert(
        stream.clone(),
        Slot {
            machine: place.machine().to_string(),
            chat: chat.clone(),
            stop: stop.clone(),
            sent: sent.clone(),
            cancelled: cancelled.clone(),
        },
    );
    std::thread::spawn(move || {
        let sub = sync_link::subscribe(place.machine());
        let (seed, hashes) = crate::appdb::open(&place.data_dir)
            .ok()
            .and_then(|conn| conv_cache::get_hashed(&conn, &place.scope, &chat))
            .map(|(row, hashes)| (row.messages, hashes))
            .unwrap_or_default();
        let mut f = Follower { id: chat.clone(), sending: send.is_some(), messages: seed, hashes, ..Default::default() };
        let mut receipts = send.is_some()
            && sync_link::supports(&place.target, FEATURE_RECEIPT, Duration::from_secs(1)) == Some(true);
        let mut send = send;
        let ask = |f: &mut Follower| {
            let msg = f.ask();
            sync_link::send(place.machine(), &msg);
        };
        let mut up = sub.up;
        if up {
            ask(&mut f);
        }
        let began = Instant::now();
        let end = loop {
            if stop.load(Ordering::Relaxed) {
                break None;
            }
            if send.is_some() && cancelled.load(Ordering::SeqCst) {
                break Some((None, true));
            }
            let got = match sub.rx.recv_timeout(Duration::from_millis(250)) {
                Ok(v) => v,
                Err(RecvTimeoutError::Disconnected) => break None,
                Err(RecvTimeoutError::Timeout) => {
                    if send.is_some() && began.elapsed() > Duration::from_secs(30) {
                        f.delivery = "lost";
                        break Some((Some("the server did not answer".to_string()), false));
                    }
                    continue;
                }
            };
            match text(&got, "type") {
                "link_down" => {
                    up = false;
                    f.asking.clear();
                    emit(&app, &stream, &chat, json!({ "kind": "offline" }));
                    continue;
                }
                "link_up" => {
                    up = true;
                    let offered = rows(&got, "features").iter().any(|x| x == FEATURE_STREAM);
                    if !offered {
                        if send.is_some() {
                            f.delivery = "lost";
                            break Some((Some(LOST.to_string()), false));
                        }
                        if f.unsure && f.turn.is_empty() {
                            f.delivery = "unsure";
                        }
                        break Some((None, false));
                    }
                    receipts &= rows(&got, "features").iter().any(|x| x == FEATURE_RECEIPT);
                    ask(&mut f);
                    continue;
                }
                _ => {}
            }
            if text(&got, "watch") != chat {
                continue;
            }
            let step = f.take(&got);
            if f.primed {
                if let Some(frame) = send.take() {
                    if stop.load(Ordering::Relaxed) {
                        break None;
                    }
                    use tauri::Manager;
                    crate::workspace::local_turn::captains::introduce_before_turn(
                        &app.state::<crate::state::AppState>(),
                        &place.workspace,
                        &chat,
                    );
                    let mut left = sent.lock().unwrap_or_else(|e| e.into_inner());
                    if cancelled.load(Ordering::SeqCst) {
                        break Some((None, true));
                    }
                    *left = true;
                    if receipts && !f.boot.is_empty() {
                        f.receipt = uuid::Uuid::new_v4().to_string();
                    }
                    let answer = submit(&place, &frame, &f.receipt);
                    drop(left);
                    match answer {
                        Ok(twanagent_service::ServerFrame::Error { message }) => {
                            f.delivery = "lost";
                            break Some((Some(message), false));
                        }
                        Ok(_) => {}
                        Err(err) => {
                            let err = err.to_string();
                            let closed = err.contains("socket closed") || err.contains("socket is closed");
                            if !closed && !err.contains("did not answer") {
                                f.delivery = "lost";
                                break Some((Some(err), false));
                            }
                            // The prompt may have arrived. The next snapshot tells. It is never sent again.
                            f.unsure = true;
                            if !closed {
                                ask(&mut f);
                            }
                        }
                    }
                }
            }
            match step {
                Step::Nothing => {}
                Step::Paint(body) => emit(&app, &stream, &chat, body),
                Step::Resync => {
                    if up {
                        ask(&mut f);
                    }
                }
                Step::End { error, stopped } => break Some((error, stopped)),
            }
        };
        if let Some((error, stopped)) = end {
            let mut conversation = None;
            for attempt in 0..3 {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                conversation = settled(&place, &chat, f.seen());
                if conversation.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_secs(1 + attempt));
            }
            if !stop.load(Ordering::Relaxed) {
                let body = json!({
                    "kind": "end",
                    "turn": f.turn,
                    "delivery": f.delivery,
                    "error": error,
                    "stopped": stopped,
                    "missing": conversation.as_ref().is_some_and(Value::is_null),
                    "conversation": conversation.unwrap_or(Value::Null),
                });
                emit(&app, &stream, &chat, body);
            }
        }
        let mut all = slots();
        all.remove(&stream);
        if !all.values().any(|s| s.machine == place.machine() && s.chat == chat) {
            sync_link::send(place.machine(), &json!({ "type": "turn_detach", "watch": chat }));
        }
    });
}

struct Watch {
    stream: String,
    stop: Arc<AtomicBool>,
}

fn watches() -> MutexGuard<'static, HashMap<String, Watch>> {
    static WATCHES: OnceLock<Mutex<HashMap<String, Watch>>> = OnceLock::new();
    WATCHES.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn unwatch(stream: &str) {
    watches().retain(|_, w| {
        let hit = w.stream == stream;
        if hit {
            w.stop.store(true, Ordering::Relaxed);
        }
        !hit
    });
}

fn list(place: &Place) -> crate::error::Result<Vec<Value>> {
    let reply = sync_link::call(&place.target, &place.scope.project, json!({ "op": "turns" }), Duration::from_secs(20))?;
    Ok(rows(&reply, "turns"))
}

/// The turns running in this project now. Later ones arrive as events on `stream`.
pub(super) fn watch(app: AppHandle, place: Place, stream: String) -> crate::error::Result<Vec<Value>> {
    let sub = sync_link::subscribe(place.machine());
    let now = list(&place)?;
    let stop = Arc::new(AtomicBool::new(false));
    let key = crate::appdb::project_key_public(&place.workspace);
    if let Some(old) = watches().insert(key, Watch { stream: stream.clone(), stop: stop.clone() }) {
        old.stop.store(true, Ordering::Relaxed);
    }
    let mut seen: HashSet<String> = now.iter().map(|t| text(t, "turn").to_string()).collect();
    std::thread::spawn(move || {
        let project = place.scope.project.trim().to_string();
        let mut relist = false;
        while !stop.load(Ordering::Relaxed) {
            if relist {
                if let Ok(turns) = list(&place) {
                    relist = false;
                    for turn in turns {
                        if seen.insert(text(&turn, "turn").to_string()) {
                            emit(&app, &stream, text(&turn, "conversation_id"), json!({ "kind": "started", "info": turn }));
                        }
                    }
                    emit(&app, &stream, "", json!({ "kind": "online" }));
                }
            }
            let Ok(v) = sub.rx.recv_timeout(Duration::from_secs(1)) else {
                continue;
            };
            match text(&v, "type") {
                "link_up" => relist = true,
                "link_down" => relist = false,
                "turn_started" if text(&v, "project") == project => {
                    if seen.insert(text(&v, "turn").to_string()) {
                        emit(&app, &stream, text(&v, "conversation_id"), json!({ "kind": "started", "info": v }));
                    }
                }
                "turn_ended" if text(&v, "project") == project => {
                    seen.remove(text(&v, "turn"));
                    emit(&app, &stream, text(&v, "conversation_id"), json!({ "kind": "ended", "turn": v["turn"] }));
                }
                _ => {}
            }
        }
    });
    Ok(now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(t: &str) -> Value {
        json!({ "role": "user", "content": t })
    }

    fn snap(req: &str, turn: &str, all: &[Value], from: usize, seq: u64) -> Value {
        json!({ "type": "turn_snapshot", "req": req, "active": true, "turn": turn, "seq": seq, "from": from,
            "total": all.len(), "digest": conv_sync::Hashes::of(all).digest(), "messages": &all[from..],
            "status": "Waiting for the model", "text": "par", "reasoning": "", "tools": [] })
    }

    fn ev(turn: &str, seq: u64, kind: &str) -> Value {
        json!({ "type": "turn_event", "turn": turn, "seq": seq, "kind": kind, "text": "x" })
    }

    fn joined() -> (Follower, Vec<Value>) {
        let all = vec![msg("a"), msg("b")];
        let mut f = Follower { id: "c".into(), messages: vec![msg("a")], ..Default::default() };
        f.ask();
        let req = f.asking.clone();
        let Step::Paint(body) = f.take(&snap(&req, "t1", &all, 1, 5)) else { panic!() };
        assert_eq!(body["messages"], json!(all));
        assert_eq!(body["status"], "Writing a reply");
        (f, all)
    }

    #[test]
    fn events_apply_once_and_gaps_resync() {
        let (mut f, all) = joined();
        assert_eq!(f.take(&ev("t1", 5, "delta")), Step::Nothing);
        assert!(matches!(f.take(&ev("t1", 6, "delta")), Step::Paint(_)));
        assert_eq!(f.take(&ev("t1", 6, "delta")), Step::Nothing);
        let mut saved = ev("t1", 7, "saved");
        saved["from"] = json!(2);
        saved["messages"] = json!([msg("c")]);
        let Step::Paint(body) = f.take(&saved) else { panic!() };
        assert_eq!(rows(&body["event"]["saved"], "messages").len(), all.len() + 1);
        let want = conv_sync::Hashes::of(&f.messages);
        assert_eq!(f.hashed(), &want);
        assert_eq!(f.take(&ev("t1", 9, "delta")), Step::Resync);
        f.ask();
        assert_eq!(f.take(&ev("t1", 10, "delta")), Step::Nothing);
    }

    #[test]
    fn a_turn_that_ended_while_away_settles() {
        let (mut f, _) = joined();
        f.ask();
        let req = f.asking.clone();
        let gone = json!({ "type": "turn_snapshot", "req": req, "active": false, "starting": null });
        assert_eq!(f.take(&gone), Step::End { error: None, stopped: false });
    }

    #[test]
    fn a_sender_skips_the_turn_it_replaces() {
        let all = vec![msg("a")];
        let mut f = Follower { id: "c".into(), sending: true, ..Default::default() };
        f.ask();
        let req = f.asking.clone();
        assert_eq!(f.take(&snap(&req, "old", &all, 0, 3)), Step::Nothing);
        assert_eq!(f.take(&ev("old", 4, "end")), Step::Nothing);
        assert!(matches!(f.take(&snap("", "new", &all, 0, 0)), Step::Paint(_)));
        assert_eq!(f.take(&ev("new", 1, "end")), Step::End { error: None, stopped: false });
    }

    fn sender(receipt: &str) -> Follower {
        let mut f = Follower { id: "c".into(), sending: true, ..Default::default() };
        f.ask();
        let first = json!({ "type": "turn_snapshot", "req": f.asking, "active": false, "boot": "b1" });
        assert_eq!(f.take(&first), Step::Nothing);
        f.receipt = receipt.into();
        f.unsure = true;
        f
    }

    fn answer(f: &mut Follower, fate: Value) -> Step {
        let ask = f.ask();
        assert_eq!(ask["boot"], "b1");
        f.take(&json!({ "type": "turn_snapshot", "req": f.asking, "active": false, "fate": fate }))
    }

    #[test]
    fn a_lost_prompt_is_an_error() {
        let mut f = sender("r");
        assert_eq!(answer(&mut f, json!({ "state": "lost" })), Step::End { error: Some(LOST.into()), stopped: false });
        assert_eq!(f.delivery, "lost");
    }

    #[test]
    fn a_taken_prompt_that_finished_is_no_error() {
        let mut f = sender("r");
        let done = json!({ "state": "done", "turn": "t", "error": null, "stopped": false, "early": false });
        assert_eq!(answer(&mut f, done), Step::End { error: None, stopped: false });
        assert_eq!(f.delivery, "taken");
    }

    #[test]
    fn a_waiting_prompt_ignores_other_turns() {
        let all = vec![msg("a")];
        let mut f = sender("r");
        assert_eq!(answer(&mut f, json!({ "state": "waiting" })), Step::Nothing);
        assert_eq!(f.take(&snap("", "other", &all, 0, 0)), Step::Nothing);
        assert_eq!(f.take(&ev("other", 1, "end")), Step::Nothing);
        let mut own = snap("", "mine", &all, 0, 0);
        own["receipt"] = json!("r");
        assert!(matches!(f.take(&own), Step::Paint(_)));
        assert_eq!(f.delivery, "taken");
    }

    #[test]
    fn without_a_receipt_the_transcript_decides() {
        let mut f = sender("r");
        assert_eq!(answer(&mut f, json!({ "state": "unknown" })), Step::End { error: None, stopped: false });
        assert_eq!(f.delivery, "unsure");
        let mut f = sender("");
        f.ask();
        let idle = json!({ "type": "turn_snapshot", "req": f.asking, "active": false });
        assert_eq!(f.take(&idle), Step::End { error: None, stopped: false });
        assert_eq!(f.delivery, "unsure");
    }

    #[test]
    fn a_mismatched_base_asks_for_everything() {
        let all = vec![msg("a"), msg("b")];
        let mut f = Follower { id: "c".into(), messages: vec![msg("z")], ..Default::default() };
        f.ask();
        let req = f.asking.clone();
        assert_eq!(f.take(&snap(&req, "t", &all, 1, 0)), Step::Resync);
        assert!(f.messages.is_empty());
    }
}
