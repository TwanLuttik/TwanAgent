//! The full live state of each turn this server runs.
//!
//! A desktop that opts in gets one snapshot (transcript, open text, running
//! tools, pending approval) and then numbered events. Both are queued under
//! one lock, so no event falls between them or arrives twice. Sockets that
//! never opt in keep the older frames from `realtime`.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;

use crate::conv_sync;
use crate::store::Conversation;
use crate::{ProjectService, TurnEvent};

pub const FEATURE_STREAM: &str = "turn_stream";
pub const FEATURE_DELTA: &str = "conversation_delta";
pub const FEATURE_RECEIPT: &str = "turn_receipt";
/// Versioned, so a server that admits devices the desktop never pushed counts as outdated.
pub const FEATURE_MOBILE: &str = "mobile_gateway_2";
/// Answered to `sync_hello`. Older servers ignore that message.
pub const FEATURES: [&str; 4] = [FEATURE_STREAM, FEATURE_DELTA, FEATURE_RECEIPT, FEATURE_MOBILE];

const MAX_RECEIPTS: usize = 1024;

const ROUND_START: &str = "Waiting for the model";
const MAX_REPLY: usize = 60 * 1024 * 1024;

/// What became of one prompt a desktop named.
#[derive(Clone, Debug, PartialEq)]
enum Receipt {
    Waiting,
    Running(String),
    Done { turn: String, error: Option<String>, stopped: bool, early: bool },
    /// Reported lost. A late arrival must not run.
    Void,
}

impl Receipt {
    fn json(&self) -> Value {
        match self {
            Receipt::Waiting => json!({ "state": "waiting" }),
            Receipt::Running(turn) => json!({ "state": "running", "turn": turn }),
            Receipt::Done { turn, error, stopped, early } => {
                json!({ "state": "done", "turn": turn, "error": error, "stopped": stopped, "early": early })
            }
            Receipt::Void => json!({ "state": "lost" }),
        }
    }
}

/// Receipts live as long as this process. Another boot id means they are gone.
fn boot() -> &'static str {
    static BOOT: OnceLock<String> = OnceLock::new();
    BOOT.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

struct Live {
    turn: String,
    receipt: String,
    seq: u64,
    started_at: u64,
    store: PathBuf,
    head: Conversation,
    messages: Vec<Value>,
    /// Digests of a leading part of `messages`, filled when a snapshot needs them.
    hashes: std::cell::RefCell<conv_sync::Hashes>,
    ready: bool,
    text: String,
    reasoning: String,
    status: String,
    tools: Vec<Value>,
    approval: Option<(String, String)>,
    stopping: bool,
}

struct Watcher {
    tx: UnboundedSender<String>,
    /// Followed chats, each with the marks of the rows that desktop held when it attached.
    chats: HashMap<String, String>,
    /// Projects whose new turns this socket hears about: store dir to the name it used.
    projects: HashMap<PathBuf, String>,
}

#[derive(Default)]
struct Hub {
    turns: HashMap<String, Live>,
    watchers: HashMap<u64, Watcher>,
    receipts: HashMap<String, Receipt>,
    receipt_order: VecDeque<String>,
}

impl Hub {
    fn note(&mut self, id: &str, receipt: Receipt) {
        if id.is_empty() {
            return;
        }
        if self.receipts.insert(id.to_string(), receipt).is_none() {
            self.receipt_order.push_back(id.to_string());
        }
        let mut spared = 0;
        while self.receipt_order.len() > MAX_RECEIPTS && spared < self.receipt_order.len() {
            let Some(old) = self.receipt_order.pop_front() else { break };
            if matches!(self.receipts.get(&old), Some(Receipt::Waiting | Receipt::Running(_))) {
                self.receipt_order.push_back(old);
                spared += 1;
            } else {
                self.receipts.remove(&old);
            }
        }
    }

    /// Claim a receipt before its prompt is dispatched. False when it is spent.
    fn claim(&mut self, id: &str) -> bool {
        if id.is_empty() || self.receipts.contains_key(id) {
            return false;
        }
        self.note(id, Receipt::Waiting);
        true
    }

    /// The fate of a prompt. One that never came is voided, so the answer stays true.
    fn fate(&mut self, id: &str, from_boot: &str) -> Value {
        if let Some(receipt) = self.receipts.get(id) {
            return receipt.json();
        }
        if from_boot != boot() {
            return json!({ "state": "unknown" });
        }
        self.note(id, Receipt::Void);
        Receipt::Void.json()
    }
}

thread_local! {
    static RECEIPT: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Run `act` with `receipt` naming the prompt it starts on this thread.
pub(crate) fn with_receipt<T>(receipt: String, act: impl FnOnce() -> T) -> T {
    let before = RECEIPT.with(|slot| slot.replace(receipt));
    let out = act();
    RECEIPT.with(|slot| *slot.borrow_mut() = before);
    out
}

pub(crate) fn take_receipt() -> String {
    RECEIPT.with(|slot| std::mem::take(&mut *slot.borrow_mut()))
}

/// A held prompt gave way to a newer one.
pub(crate) fn replaced(receipt: &str) {
    if !receipt.is_empty() {
        hub().note(receipt, Receipt::Done { turn: String::new(), error: None, stopped: true, early: true });
    }
}

fn submit(root: &Path, project: &str, receipt: &str, request: Value) -> Value {
    let request: crate::TurnRequest = match serde_json::from_value(request) {
        Ok(request) => request,
        Err(err) => {
            let message = err.to_string();
            refuse(receipt, &message);
            return json!({ "refused": message });
        }
    };
    let keys = crate::keys::KeyFile::in_dir(root);
    let frame = crate::ClientFrame::SubmitPrompt(request);
    match with_receipt(receipt.to_string(), || crate::session::dispatch_resident(root, &keys, project, frame)) {
        crate::ServerFrame::Error { message } => {
            refuse(receipt, &message);
            json!({ "refused": message })
        }
        _ => json!({ "accepted": true }),
    }
}

fn refuse(receipt: &str, message: &str) {
    hub().note(receipt, Receipt::Done { turn: String::new(), error: Some(message.into()), stopped: false, early: true });
}

fn hub() -> MutexGuard<'static, Hub> {
    static HUB: OnceLock<Mutex<Hub>> = OnceLock::new();
    HUB.get_or_init(Default::default).lock().unwrap_or_else(|err| err.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

impl Live {
    fn brief(&self, id: &str) -> Value {
        json!({
            "conversation_id": id,
            "turn": self.turn,
            "started_at": self.started_at,
            "title": self.head.title,
            "kind": self.head.kind,
            "created_at": self.head.created_at,
            "model": self.head.model,
            "permission": self.head.permission,
            "stopping": self.stopping,
        })
    }

    fn snapshot(&self, id: &str, req: &str, held: &str) -> Value {
        let mut hashes = self.hashes.borrow_mut();
        let known = hashes.len();
        hashes.extend(&self.messages[known..]);
        let from = hashes.shared_prefix(held);
        let mut out = self.brief(id);
        out["type"] = json!("turn_snapshot");
        out["watch"] = json!(id);
        out["req"] = json!(req);
        out["active"] = json!(true);
        out["boot"] = json!(boot());
        out["receipt"] = json!(self.receipt);
        out["seq"] = json!(self.seq);
        out["from"] = json!(from);
        out["total"] = json!(self.messages.len());
        out["digest"] = json!(hashes.digest());
        out["messages"] = Value::Array(self.messages[from..].to_vec());
        out["context_usage"] = json!(self.head.context_usage);
        out["compaction"] = json!(self.head.compaction);
        out["text"] = json!(self.text);
        out["reasoning"] = json!(self.reasoning);
        out["status"] = json!(self.status);
        out["tools"] = json!(self.tools);
        out["approval"] = match &self.approval {
            Some((command, description)) => json!({ "command": command, "description": description }),
            None => Value::Null,
        };
        out
    }

    fn clear_open(&mut self) {
        self.text.clear();
        self.reasoning.clear();
        self.tools.clear();
    }

    fn save(&mut self, rows: &[Value], from: usize) -> bool {
        if from > self.messages.len() {
            return false;
        }
        self.messages.truncate(from);
        self.hashes.get_mut().truncate(from);
        self.messages.extend_from_slice(rows);
        let own = rows.iter().any(|row| {
            field(row, "role") == "assistant" && field(row, "author_kind") != "teammate"
        });
        if own {
            self.text.clear();
            self.reasoning.clear();
        }
        let answered: HashSet<&str> = rows
            .iter()
            .filter(|row| field(row, "role") == "tool")
            .map(|row| field(row, "tool_call_id"))
            .collect();
        self.tools.retain(|tool| !answered.contains(field(tool, "id")));
        true
    }
}

fn send_watchers(watchers: &HashMap<u64, Watcher>, id: &str, text: &str) {
    for watcher in watchers.values() {
        if watcher.chats.contains_key(id) {
            let _ = watcher.tx.send(text.to_string());
        }
    }
}

fn push(hub: &mut Hub, id: &str, kind: &str, mut body: Value) {
    let Some(live) = hub.turns.get_mut(id) else {
        return;
    };
    live.seq += 1;
    body["type"] = json!("turn_event");
    body["watch"] = json!(id);
    body["turn"] = json!(live.turn);
    body["seq"] = json!(live.seq);
    body["kind"] = json!(kind);
    send_watchers(&hub.watchers, id, &body.to_string());
}

fn announce(hub: &Hub, id: &str) {
    let Some(live) = hub.turns.get(id) else {
        return;
    };
    let mut snapshot: Option<String> = None;
    for watcher in hub.watchers.values() {
        if let Some(project) = watcher.projects.get(&live.store) {
            let mut note = live.brief(id);
            note["type"] = json!("turn_started");
            note["project"] = json!(project);
            let _ = watcher.tx.send(note.to_string());
        }
        match watcher.chats.get(id) {
            Some(held) if held.is_empty() => {
                let text = snapshot.get_or_insert_with(|| live.snapshot(id, "", "").to_string());
                let _ = watcher.tx.send(text.clone());
            }
            // A sender usually holds all but its prompt. A base that no longer fits is asked for again.
            Some(held) => {
                let _ = watcher.tx.send(live.snapshot(id, "", held).to_string());
            }
            None => {}
        }
    }
}

/// One running turn's handle.
pub(crate) struct Recorder {
    id: String,
    turn: String,
}

thread_local! {
    static CURRENT: RefCell<Option<(String, String)>> = const { RefCell::new(None) };
}

pub(crate) fn begin(service: &ProjectService, id: &str) -> Recorder {
    let id = id.trim().to_string();
    let turn = uuid::Uuid::new_v4().to_string();
    let mut head = service.get_conversation(&id).unwrap_or_else(|_| {
        serde_json::from_value(json!({
            "id": id, "title": "", "created_at": "", "updated_at": "",
        }))
        .expect("a blank conversation")
    });
    let messages = std::mem::take(&mut head.messages);
    let receipt = take_receipt();
    let mut hub = hub();
    hub.note(&receipt, Receipt::Running(turn.clone()));
    hub.turns.insert(
        id.clone(),
        Live {
            turn: turn.clone(),
            receipt,
            seq: 0,
            started_at: now_ms(),
            store: service.store_dir.clone(),
            head,
            messages,
            hashes: Default::default(),
            ready: false,
            text: String::new(),
            reasoning: String::new(),
            status: ROUND_START.into(),
            tools: Vec::new(),
            approval: None,
            stopping: false,
        },
    );
    crate::mobile::live::begin(&id);
    CURRENT.with(|slot| *slot.borrow_mut() = Some((id.clone(), turn.clone())));
    Recorder { id, turn }
}

/// The turn loop has the prompt in memory. Until its first save only this copy has it.
pub(crate) fn opened(conversation: &Conversation) {
    let Some((id, turn)) = CURRENT.with(|slot| slot.borrow().clone()) else {
        return;
    };
    if id != conversation.id {
        return;
    }
    CURRENT.with(|slot| *slot.borrow_mut() = None);
    let mut hub = hub();
    let Some(live) = hub.turns.get_mut(&id).filter(|live| live.turn == turn) else {
        return;
    };
    let mut head = conversation.clone();
    live.messages = std::mem::take(&mut head.messages);
    live.hashes = Default::default();
    live.head = head;
    live.ready = true;
    announce(&hub, &id);
}

impl Recorder {
    fn with(&self, act: impl FnOnce(&mut Hub)) {
        let mut hub = hub();
        if hub.turns.get(&self.id).is_some_and(|live| live.turn == self.turn) {
            act(&mut hub);
        }
    }

    pub(crate) fn record(&self, event: &TurnEvent) {
        let id = self.id.as_str();
        crate::mobile::live::record(id, event);
        self.with(|hub| {
            let Some(live) = hub.turns.get_mut(id) else {
                return;
            };
            if !live.ready {
                return;
            }
            if live.stopping && !matches!(event, TurnEvent::Saved { .. }) {
                return;
            }
            match event {
                TurnEvent::Status(text) => {
                    let reset = text == ROUND_START;
                    if reset {
                        live.clear_open();
                    }
                    live.status = text.clone();
                    push(hub, id, "status", json!({ "text": text, "reset": reset }));
                }
                TurnEvent::Delta(text) => {
                    live.text.push_str(text);
                    push(hub, id, "delta", json!({ "text": text }));
                }
                TurnEvent::Reasoning(text) => {
                    live.reasoning.push_str(text);
                    push(hub, id, "reasoning", json!({ "text": text }));
                }
                TurnEvent::Tool { id: call, name, arguments } => {
                    let tool = json!({ "id": call, "name": name, "arguments": arguments });
                    live.tools.push(tool.clone());
                    push(hub, id, "tool", json!({ "tool": tool }));
                }
                TurnEvent::Refresh => push(hub, id, "refresh", json!({})),
                TurnEvent::Saved { messages, from_index, context_usage, compaction } => {
                    if !live.save(messages, *from_index) {
                        return;
                    }
                    live.head.context_usage = context_usage.clone().and_then(|v| serde_json::from_value(v).ok());
                    live.head.compaction = compaction.clone().and_then(|v| serde_json::from_value(v).ok());
                    let body = json!({
                        "from": from_index,
                        "messages": messages,
                        "context_usage": context_usage,
                        "compaction": compaction,
                        "text": live.text,
                        "reasoning": live.reasoning,
                        "tools": live.tools,
                    });
                    push(hub, id, "saved", body);
                }
                // The save right behind a reply carries it. The end is reported by `finish`.
                TurnEvent::Reply(_)
                | TurnEvent::Done(_)
                | TurnEvent::Error(_)
                | TurnEvent::ShellApproval { .. }
                | TurnEvent::NeedsUser { .. } => {}
            }
        });
    }

    pub(crate) fn approval(&self, next: Option<(String, String)>) {
        let id = self.id.as_str();
        self.with(|hub| {
            let Some(live) = hub.turns.get_mut(id) else {
                return;
            };
            if live.stopping || live.approval == next {
                return;
            }
            live.approval = next.clone();
            crate::mobile::live::touch();
            match next {
                Some((command, description)) => {
                    push(hub, id, "approval", json!({ "command": command, "description": description }))
                }
                None => push(hub, id, "approval_done", json!({})),
            }
        });
    }

    /// The transcript is stored. Watchers read what changed since their copy.
    pub(crate) fn finish(&self, error: Option<&str>) {
        let id = self.id.as_str();
        self.with(|hub| {
            let live = &hub.turns[id];
            let (ready, stopped, store) = (live.ready, live.stopping, live.store.clone());
            let receipt = live.receipt.clone();
            hub.note(&receipt, Receipt::Done { turn: self.turn.clone(), error: error.map(str::to_string), stopped, early: !ready });
            if ready {
                push(hub, id, "end", json!({ "error": error, "stopped": stopped, "receipt": receipt }));
            } else {
                // It failed before the loop began. A sender still waits for this.
                let text = json!({
                    "type": "turn_event", "watch": id, "turn": self.turn, "seq": 1,
                    "kind": "end", "early": true, "error": error, "stopped": stopped, "receipt": receipt,
                })
                .to_string();
                send_watchers(&hub.watchers, id, &text);
            }
            for watcher in hub.watchers.values() {
                if let Some(project) = watcher.projects.get(&store) {
                    let note = json!({ "type": "turn_ended", "project": project, "conversation_id": id, "turn": self.turn });
                    let _ = watcher.tx.send(note.to_string());
                }
            }
            hub.turns.remove(id);
            crate::mobile::live::end(id);
        });
    }

    pub(crate) fn handle(&self) -> Recorder {
        Recorder { id: self.id.clone(), turn: self.turn.clone() }
    }
}

pub(crate) fn stopping(id: &str) {
    let id = id.trim();
    let mut hub = hub();
    let Some(live) = hub.turns.get_mut(id) else {
        return;
    };
    if live.stopping {
        return;
    }
    live.stopping = true;
    live.approval = None;
    if live.ready {
        push(&mut hub, id, "stopping", json!({}));
    }
}

pub(crate) fn handles(kind: &str) -> bool {
    matches!(kind, "sync_hello" | "sync_call" | "turn_attach" | "turn_detach" | "turn_ping")
}

fn watcher(hub: &mut Hub, conn: u64, tx: &UnboundedSender<String>) {
    hub.watchers.entry(conn).or_insert_with(|| Watcher {
        tx: tx.clone(),
        chats: HashMap::new(),
        projects: HashMap::new(),
    });
}

pub(crate) fn closed(conn: u64) {
    hub().watchers.remove(&conn);
}

/// Messages from a socket that already passed hello.
pub(crate) fn handle(conn: u64, tx: UnboundedSender<String>, root: PathBuf, value: Value) {
    match field(&value, "type") {
        "sync_hello" => {
            let _ = tx.send(json!({ "type": "sync_hello", "features": FEATURES }).to_string());
        }
        "turn_ping" => {
            let _ = tx.send(json!({ "type": "turn_pong" }).to_string());
        }
        "turn_attach" => {
            let id = field(&value, "watch").trim().to_string();
            let req = field(&value, "req").to_string();
            let held = field(&value, "marks").to_string();
            let asked = (field(&value, "receipt"), field(&value, "boot"));
            attach_for(conn, &tx, &id, &req, &held, asked);
        }
        "turn_detach" => {
            if let Some(w) = hub().watchers.get_mut(&conn) {
                w.chats.remove(field(&value, "watch").trim());
            }
        }
        "sync_call" if field(&value, "op") == "submit" => {
            // Claimed here, in the order frames arrive, before any later question about it.
            let receipt = field(&value, "receipt").to_string();
            let claimed = hub().claim(&receipt);
            tokio::task::spawn_blocking(move || {
                let mut reply = if claimed {
                    submit(&root, field(&value, "project").trim(), &receipt, value["request"].clone())
                } else {
                    json!({ "refused": "this message was already given up on" })
                };
                reply["type"] = json!("sync_reply");
                reply["req"] = json!(field(&value, "req"));
                let _ = tx.send(reply.to_string());
            });
        }
        "sync_call" => {
            tokio::task::spawn_blocking(move || {
                let req = field(&value, "req");
                let direct = match field(&value, "op") {
                    "conversation" => conversation_reply(&root, &value, req),
                    _ => Ok(None),
                };
                let mut text = match direct {
                    Ok(Some(text)) => text,
                    other => {
                        let mut reply = other
                            .and_then(|_| call(conn, &tx, &root, &value))
                            .unwrap_or_else(|err| json!({ "error": err }));
                        reply["type"] = json!("sync_reply");
                        reply["req"] = json!(req);
                        reply.to_string()
                    }
                };
                // A frame over the socket's limit would drop the connection. The desktop reads it the old way.
                if text.len() > MAX_REPLY {
                    text = json!({ "type": "sync_reply", "req": field(&value, "req"), "error": "too large for the socket" }).to_string();
                }
                let _ = tx.send(text);
            });
        }
        _ => {}
    }
}

#[cfg(test)]
fn attach(conn: u64, tx: &UnboundedSender<String>, id: &str, req: &str, held: &str) {
    attach_for(conn, tx, id, req, held, ("", ""));
}

fn attach_for(conn: u64, tx: &UnboundedSender<String>, id: &str, req: &str, held: &str, asked: (&str, &str)) {
    let mut hub = hub();
    watcher(&mut hub, conn, tx);
    if let Some(w) = hub.watchers.get_mut(&conn) {
        w.chats.insert(id.to_string(), held.to_string());
    }
    let mut out = match hub.turns.get(id) {
        Some(live) if live.ready => live.snapshot(id, req, held),
        // A turn that has not opened yet sends its snapshot when it does.
        other => json!({
            "type": "turn_snapshot", "watch": id, "req": req, "active": false, "boot": boot(),
            "starting": other.map(|live| live.turn.as_str()),
        }),
    };
    if !asked.0.is_empty() {
        out["fate"] = hub.fate(asked.0, asked.1);
    }
    let _ = tx.send(out.to_string());
}

/// A transcript goes straight to text. Building a JSON tree of it first costs more than reading it.
/// `None` leaves the answer to `call`.
fn conversation_reply(root: &Path, value: &Value, req: &str) -> Result<Option<String>, String> {
    #[derive(serde::Serialize)]
    struct Reply<'a> {
        r#type: &'a str,
        req: &'a str,
        delta: conv_sync::Delta,
    }
    let project = field(value, "project").trim();
    if project.is_empty() {
        return Ok(None);
    }
    let service = crate::open_server(Path::new(project), root).map_err(|err| err.to_string())?;
    match crate::captain_runtime::server_conversation(&service, field(value, "id")) {
        Ok(row) => {
            let held: Option<conv_sync::Cursor> = value
                .get("cursor")
                .filter(|c| !c.is_null())
                .and_then(|c| serde::Deserialize::deserialize(c).ok());
            let delta = conv_sync::delta(row, held.as_ref());
            serde_json::to_string(&Reply { r#type: "sync_reply", req, delta }).map(Some).map_err(|err| err.to_string())
        }
        Err(crate::Error::NotFound(_)) => {
            Ok(Some(json!({ "type": "sync_reply", "req": req, "missing": true }).to_string()))
        }
        Err(err) => Err(err.to_string()),
    }
}

fn call(conn: u64, tx: &UnboundedSender<String>, root: &Path, value: &Value) -> Result<Value, String> {
    if field(value, "op") == "mobile" {
        return crate::mobile::server::control(root, &value["mobile"]).map(|reply| json!({ "mobile": reply }));
    }
    let project = field(value, "project").trim();
    if project.is_empty() {
        return Err("project is empty".into());
    }
    let service = crate::open_server(Path::new(project), root).map_err(|err| err.to_string())?;
    match field(value, "op") {
        "turns" => {
            let mut hub = hub();
            watcher(&mut hub, conn, tx);
            if let Some(w) = hub.watchers.get_mut(&conn) {
                w.projects.insert(service.store_dir.clone(), project.to_string());
            }
            let turns: Vec<Value> = hub
                .turns
                .iter()
                .filter(|(_, live)| live.ready && live.store == service.store_dir)
                .map(|(id, live)| live.brief(id))
                .collect();
            Ok(json!({ "turns": turns }))
        }
        other => Err(format!("unknown call {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

    fn setup() -> (tempfile::TempDir, ProjectService) {
        let root = tempfile::tempdir().unwrap();
        let service = crate::open_server(&root.path().join("p"), &root.path().join("d")).unwrap();
        (root, service)
    }

    fn chat(id: &str) -> Conversation {
        serde_json::from_value(json!({ "id": id, "title": "t", "created_at": "1", "updated_at": "1",
            "messages": [{ "role": "user", "content": "hi" }] })).unwrap()
    }

    fn next(rx: &mut UnboundedReceiver<String>) -> Value {
        serde_json::from_str(&rx.try_recv().unwrap()).unwrap()
    }

    #[test]
    fn a_snapshot_carries_open_state_and_events_follow_in_order() {
        let (_root, service) = setup();
        let id = "stream-snap";
        let rec = begin(&service, id);
        opened(&chat(id));
        rec.record(&TurnEvent::Status(ROUND_START.into()));
        rec.record(&TurnEvent::Delta("Let me".into()));
        rec.record(&TurnEvent::Tool { id: "t1".into(), name: "run_command".into(), arguments: "{}".into() });
        rec.approval(Some(("ls".into(), "ls".into())));
        let (tx, mut rx) = unbounded_channel();
        let held = conv_sync::marks(&chat(id).messages);
        attach(9001, &tx, id, "r", &held);
        rec.record(&TurnEvent::Delta(" look".into()));
        let snap = next(&mut rx);
        assert_eq!(snap["active"], true);
        assert_eq!(snap["from"], 1);
        assert_eq!(snap["text"], "Let me");
        assert_eq!(snap["tools"][0]["id"], "t1");
        assert_eq!(snap["approval"]["command"], "ls");
        let event = next(&mut rx);
        assert_eq!(event["seq"].as_u64().unwrap(), snap["seq"].as_u64().unwrap() + 1);
        rec.record(&TurnEvent::Saved {
            messages: vec![
                json!({ "role": "assistant", "content": "Let me look", "tool_calls": [{ "id": "t1" }] }),
                json!({ "role": "tool", "tool_call_id": "t1", "content": "ok" }),
            ],
            from_index: 1,
            context_usage: None,
            compaction: None,
        });
        let saved = next(&mut rx);
        assert_eq!(saved["text"], "");
        assert_eq!(saved["tools"], json!([]));
        stopping(id);
        assert_eq!(next(&mut rx)["kind"], "stopping");
        rec.finish(None);
        let end = next(&mut rx);
        assert_eq!(end["kind"], "end");
        assert_eq!(end["stopped"], true);
        attach(9001, &tx, id, "r2", "");
        assert_eq!(next(&mut rx)["active"], false);
        closed(9001);
    }

    #[test]
    fn watchers_hear_of_new_turns_and_early_failures() {
        let (_root, service) = setup();
        let (tx, mut rx) = unbounded_channel();
        let project = service.project.to_string_lossy().to_string();
        let listed = call(9002, &tx, &service.data_dir, &json!({ "op": "turns", "project": project })).unwrap();
        assert_eq!(listed["turns"], json!([]));
        let id = "stream-new";
        attach(9002, &tx, id, "r", "");
        assert_eq!(next(&mut rx)["active"], false);
        let rec = begin(&service, id);
        opened(&chat(id));
        assert_eq!(next(&mut rx)["type"], "turn_started");
        assert_eq!(next(&mut rx)["type"], "turn_snapshot");
        let listed = call(9002, &tx, &service.data_dir, &json!({ "op": "turns", "project": project })).unwrap();
        assert_eq!(listed["turns"][0]["conversation_id"], id);
        rec.finish(None);
        next(&mut rx);
        assert_eq!(next(&mut rx)["type"], "turn_ended");
        let rec = begin(&service, id);
        rec.finish(Some("no keys"));
        let end = next(&mut rx);
        assert_eq!(end["early"], true);
        assert_eq!(end["error"], "no keys");
        closed(9002);
        CURRENT.with(|slot| *slot.borrow_mut() = None);
    }

    #[test]
    fn receipts_tell_a_lost_prompt_from_a_finished_one() {
        let (_root, service) = setup();
        let (tx, mut rx) = unbounded_channel();
        let id = "stream-receipt";
        let ask = |rx: &mut UnboundedReceiver<String>, receipt: &str, from: &str| {
            attach_for(9004, &tx, id, "r", "", (receipt, from));
            next(rx)["fate"].clone()
        };
        assert_eq!(ask(&mut rx, "rc-lost", boot())["state"], "lost");
        assert!(!hub().claim("rc-lost"));
        assert_eq!(ask(&mut rx, "rc-old", "another boot")["state"], "unknown");

        assert!(hub().claim("rc-ok"));
        assert!(!hub().claim("rc-ok"));
        assert_eq!(ask(&mut rx, "rc-ok", boot())["state"], "waiting");
        let rec = with_receipt("rc-ok".into(), || begin(&service, id));
        assert_eq!(ask(&mut rx, "rc-ok", boot())["turn"], rec.turn.as_str());
        opened(&chat(id));
        assert_eq!(next(&mut rx)["receipt"], "rc-ok");
        rec.finish(None);
        assert_eq!(next(&mut rx)["receipt"], "rc-ok");
        let fate = ask(&mut rx, "rc-ok", boot());
        assert_eq!(fate["state"], "done");
        assert_eq!(fate["early"], false);

        assert!(hub().claim("rc-bad"));
        let request = json!({ "conversation_id": id, "prompt": "hi", "model": "", "effort": "", "permission": "ask" });
        assert_eq!(submit(&service.data_dir, "", "rc-bad", request)["refused"], "project is empty");
        let fate = ask(&mut rx, "rc-bad", boot());
        assert_eq!(fate["early"], true);
        assert_eq!(fate["error"], "project is empty");
        closed(9004);
    }

    #[test]
    fn a_deleted_conversation_is_reported_missing() {
        let (_root, service) = setup();
        let project = service.project.to_string_lossy().to_string();
        let ask = json!({ "op": "conversation", "project": project, "id": "gone" });
        let reply = || -> Value {
            serde_json::from_str(&conversation_reply(&service.data_dir, &ask, "q").unwrap().unwrap()).unwrap()
        };
        assert_eq!(reply()["missing"], true);
        service.save_conversation(&chat("gone")).unwrap();
        let found = reply();
        assert_eq!(found["type"], "sync_reply");
        assert_eq!(found["req"], "q");
        assert_eq!(found["delta"]["total"], 1);
    }

    #[test]
    fn a_new_turn_sends_only_rows_the_sender_lacks() {
        let (_root, service) = setup();
        let id = "stream-base";
        let (tx, mut rx) = unbounded_channel();
        let mut row = chat(id);
        attach(9005, &tx, id, "r", &conv_sync::marks(&row.messages));
        assert_eq!(next(&mut rx)["active"], false);
        let rec = begin(&service, id);
        row.messages.push(json!({ "role": "user", "content": "again" }));
        opened(&row);
        let snap = next(&mut rx);
        assert_eq!(snap["from"], 1);
        assert_eq!(snap["messages"], json!([row.messages[1]]));
        row.messages[1] = json!({ "role": "user", "content": "edited" });
        rec.record(&TurnEvent::Saved { messages: row.messages[1..].to_vec(), from_index: 1, context_usage: None, compaction: None });
        next(&mut rx);
        attach(9005, &tx, id, "r2", "");
        assert_eq!(next(&mut rx)["digest"], conv_sync::digest(&row.messages));
        rec.finish(None);
        closed(9005);
    }
}
