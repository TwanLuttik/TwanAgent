//! One WebSocket per open cloud chat.
//!
//! The server listens on `127.0.0.1` only. The desktop app reaches it through an SSH tunnel,
//! so the socket is never on the public network. A turn pushes each display frame here.
//! Every socket that subscribed to that conversation receives it.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::error::{Error, Result};
use crate::live::LiveFrame;

pub const LIVE_PORT: u16 = 8731;

/// The websocket hello speaks this. It is not the length-prefixed frame version.
pub const SOCKET_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SocketMessage {
    Subscribe {
        id: String,
        #[serde(default)]
        token: String,
    },
    Status {
        text: String,
    },
    Delta {
        text: String,
    },
    Done {
        conversation: serde_json::Value,
    },
    Error {
        message: String,
    },
    /// Ask mode. The desktop answers with a `shell_answer` request on this socket.
    ShellApproval {
        command: String,
        description: String,
    },
}

struct Conn {
    /// Hello succeeded. This socket receives every conversation and may send frames.
    all: bool,
    /// A legacy subscribe named one chat. Empty until then.
    chat: String,
    /// A desktop on the full turn stream hears these frames only for chats it subscribed to.
    quiet: bool,
    named: std::collections::HashSet<String>,
    tx: mpsc::UnboundedSender<String>,
}

impl Conn {
    fn hears(&self, conversation_id: &str) -> bool {
        if self.quiet {
            return self.named.contains(conversation_id);
        }
        self.all || self.chat == conversation_id
    }
}

struct Hub {
    next: u64,
    subs: HashMap<u64, Conn>,
}

impl Hub {
    fn new() -> Self {
        Self {
            next: 1,
            subs: HashMap::new(),
        }
    }
}

fn hub() -> &'static Mutex<Hub> {
    static HUB: OnceLock<Mutex<Hub>> = OnceLock::new();
    HUB.get_or_init(|| Mutex::new(Hub::new()))
}

fn data_root() -> &'static Mutex<PathBuf> {
    static DATA: OnceLock<Mutex<PathBuf>> = OnceLock::new();
    DATA.get_or_init(|| Mutex::new(PathBuf::new()))
}

/// The snapshot a new socket is sent. Replaying every delta paints the saved
/// transcript a second time and forgets when the turn started.
pub fn resume_messages(data_dir: &Path, conversation_id: &str) -> Vec<String> {
    // A frames file outlives the worker. After a restart there is no turn and no
    // buffer, but the file is still fresh for a few seconds and would paint
    // "Running …" on a chat that already finished. A tail this process is actually
    // writing is still resumed.
    if !crate::session::turn_busy(conversation_id) && !crate::live::open_in_memory(conversation_id)
    {
        return Vec::new();
    }
    let Ok(Some(snap)) = crate::live::resume(data_dir, conversation_id) else {
        return Vec::new();
    };
    let mut out = vec![serde_json::json!({
        "type": "resume",
        "started_at": snap.started_at,
        "status": snap.status,
        "text": snap.text,
        "epoch": crate::live::current_epoch(conversation_id),
    })
    .to_string()];
    if !snap.command.is_empty() {
        out.push(
            serde_json::json!({
                "type": "shell_approval",
                "command": snap.command,
                "description": snap.description,
            })
            .to_string(),
        );
    }
    out
}

fn frame_json(frame: &LiveFrame) -> Option<String> {
    let message = match frame {
        LiveFrame::Status { text } => SocketMessage::Status { text: text.clone() },
        LiveFrame::Delta { text } => SocketMessage::Delta { text: text.clone() },
        LiveFrame::Done { conversation } => SocketMessage::Done {
            conversation: serde_json::to_value(conversation).unwrap_or(serde_json::Value::Null),
        },
        LiveFrame::Error { message } => SocketMessage::Error {
            message: message.clone(),
        },
        LiveFrame::ShellApproval {
            command,
            description,
        } => SocketMessage::ShellApproval {
            command: command.clone(),
            description: description.clone(),
        },
    };
    serde_json::to_string(&message).ok()
}

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("twanagent-live")
            .build()
            .expect("live runtime")
    })
}

/// Accept sockets. `false` means another process already holds the port. That process is the one
/// that publishes, so this process must not run a turn.
pub fn ensure_started(data_dir: &Path) -> Result<(SocketAddr, bool)> {
    if let Ok(mut slot) = data_root().lock() {
        *slot = data_dir.to_path_buf();
    }
    let addr: SocketAddr = format!("127.0.0.1:{LIVE_PORT}")
        .parse()
        .expect("live address");
    let listener = match std::net::TcpListener::bind(addr) {
        Ok(listener) => listener,
        Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => return Ok((addr, false)),
        // Windows answers "access denied" when another account holds the port.
        Err(err)
            if cfg!(windows)
                && err.kind() == std::io::ErrorKind::PermissionDenied
                && std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)).is_ok() =>
        {
            return Ok((addr, false))
        }
        Err(err) => return Err(Error::Io(err)),
    };
    listener.set_nonblocking(true).map_err(Error::Io)?;
    let _ = std::fs::write(data_dir.join("serve.pid"), std::process::id().to_string());
    serve_listener(listener, data_dir)?;
    Ok((addr, true))
}

/// Accept sockets on a listener this process already owns. Tests bind an ephemeral port.
pub fn serve_listener(listener: std::net::TcpListener, data_dir: &Path) -> Result<()> {
    if let Ok(mut slot) = data_root().lock() {
        *slot = data_dir.to_path_buf();
    }
    listener.set_nonblocking(true).map_err(Error::Io)?;
    runtime().spawn(async move {
        let listener = match TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(_) => return,
        };
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(handle(stream));
        }
    });
    Ok(())
}

async fn handle(stream: tokio::net::TcpStream) {
    // Small frames in a row must not wait for a delayed acknowledgement.
    let _ = stream.set_nodelay(true);
    let Ok(socket) = tokio_tungstenite::accept_async(stream).await else {
        return;
    };
    let (mut write, mut read) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let id = {
        let mut hub = hub().lock().unwrap_or_else(|err| err.into_inner());
        let id = hub.next;
        hub.next += 1;
        hub.subs.insert(
            id,
            Conn {
                all: false,
                chat: String::new(),
                quiet: false,
                named: Default::default(),
                tx,
            },
        );
        id
    };
    let outbound = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if write.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });
    while let Some(message) = read.next().await {
        let Ok(message) = message else { break };
        if message.is_close() {
            break;
        }
        let Message::Text(text) = message else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text.as_str()) else {
            continue;
        };
        let kind = value
            .get("type")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        if kind == "hello" {
            answer_hello(id, &value);
            continue;
        }
        if kind == "subscribe" {
            answer_subscribe(id, &value);
            continue;
        }
        if crate::turn_stream::handles(kind) {
            let sender = hub().lock().ok().and_then(|hub| {
                hub.subs.get(&id).filter(|conn| conn.all).map(|conn| conn.tx.clone())
            });
            if let Some(sender) = sender {
                if kind == "sync_hello" && value.get("quiet").and_then(|q| q.as_bool()) == Some(true) {
                    if let Ok(mut hub) = hub().lock() {
                        if let Some(conn) = hub.subs.get_mut(&id) {
                            conn.quiet = true;
                        }
                    }
                }
                let root = data_root().lock().map(|slot| slot.clone()).unwrap_or_default();
                crate::turn_stream::handle(id, sender, root, value);
            }
            continue;
        }
        if kind == "host_watch" {
            let sender = hub().lock().ok().and_then(|hub| {
                hub.subs.get(&id).filter(|conn| conn.all).map(|conn| conn.tx.clone())
            });
            if let Some(sender) = sender {
                crate::host_stream::answer_watch(id, sender, &value);
            }
            continue;
        }
        if value.get("id").is_some() && value.get("frame").is_some() {
            answer_request(id, value);
        }
    }
    crate::host_stream::forget(id);
    if let Ok(mut hub) = hub().lock() {
        hub.subs.remove(&id);
    }
    crate::turn_stream::closed(id);
    outbound.abort();
}

fn conn_sender(id: u64) -> Option<mpsc::UnboundedSender<String>> {
    hub()
        .lock()
        .ok()
        .and_then(|hub| hub.subs.get(&id).map(|conn| conn.tx.clone()))
}

fn answer_hello(id: u64, value: &serde_json::Value) {
    let version = value
        .get("version")
        .and_then(|item| item.as_u64())
        .unwrap_or(0) as u32;
    let token = value
        .get("token")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let root = data_root()
        .lock()
        .map(|slot| slot.clone())
        .unwrap_or_default();
    let stored = crate::keys::KeyFile::in_dir(&root).auth_tokens();
    let ok = version == SOCKET_VERSION
        && !root.as_os_str().is_empty()
        && crate::keys::token_matches_any(&stored, token);
    let Some(sender) = conn_sender(id) else {
        return;
    };
    if !ok {
        let _ = sender.send(
            serde_json::json!({
                "type": "error",
                "message": "the pairing token does not match",
            })
            .to_string(),
        );
        return;
    }
    // Queue the answer under the lock, so no push can arrive before it.
    if let Ok(mut hub) = hub().lock() {
        let _ = sender.send(
            serde_json::json!({
                "type": "hello",
                "version": SOCKET_VERSION,
            })
            .to_string(),
        );
        if let Some(conn) = hub.subs.get_mut(&id) {
            conn.all = true;
        }
    }
    for (chat, text) in active_resumes(&root) {
        let _ = sender.send(with_conversation_id(&text, &chat));
    }
}

fn answer_subscribe(id: u64, value: &serde_json::Value) {
    let chat = value
        .get("id")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let token = value
        .get("token")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    if chat.is_empty() || chat.contains('/') || chat.contains('\\') || chat.contains("..") {
        return;
    }
    let root = data_root()
        .lock()
        .map(|slot| slot.clone())
        .unwrap_or_default();
    if root.as_os_str().is_empty() {
        return;
    }
    let already = hub()
        .lock()
        .ok()
        .and_then(|hub| hub.subs.get(&id).map(|conn| conn.all))
        .unwrap_or(false);
    if already {
        if let Ok(mut hub) = hub().lock() {
            if let Some(conn) = hub.subs.get_mut(&id) {
                conn.named.insert(chat.clone());
            }
        }
    } else {
        let stored = crate::keys::KeyFile::in_dir(&root).auth_tokens();
        if !crate::keys::token_matches_any(&stored, token) {
            return;
        }
        if let Ok(mut hub) = hub().lock() {
            if let Some(conn) = hub.subs.get_mut(&id) {
                conn.chat = chat.clone();
            }
        }
    }
    let Some(sender) = conn_sender(id) else {
        return;
    };
    for text in resume_messages(&root, &chat) {
        if sender.send(with_conversation_id(&text, &chat)).is_err() {
            break;
        }
    }
}

fn answer_request(id: u64, value: serde_json::Value) {
    let request_id = value
        .get("id")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let project = value
        .get("project")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let authed = hub()
        .lock()
        .ok()
        .and_then(|hub| hub.subs.get(&id).map(|conn| conn.all))
        .unwrap_or(false);
    let Some(sender) = conn_sender(id) else {
        return;
    };
    if !authed {
        let _ = sender.send(error_reply(&request_id, "the pairing token does not match"));
        return;
    }
    let frame = match value.get("frame").cloned() {
        Some(frame) => match serde_json::from_value::<crate::codec::ClientFrame>(frame) {
            Ok(frame) => frame,
            Err(err) => {
                let _ = sender.send(error_reply(&request_id, &err.to_string()));
                return;
            }
        },
        None => return,
    };
    let root = data_root()
        .lock()
        .map(|slot| slot.clone())
        .unwrap_or_default();
    let keys = crate::keys::KeyFile::in_dir(&root);
    tokio::task::spawn_blocking(move || {
        let response = crate::session::dispatch_resident(&root, &keys, &project, frame);
        let reply = serde_json::json!({
            "id": request_id,
            "frame": response,
        })
        .to_string();
        let _ = sender.send(reply);
    });
}

fn error_reply(id: &str, message: &str) -> String {
    serde_json::json!({
        "id": id,
        "frame": { "type": "error", "message": message },
    })
    .to_string()
}

fn with_conversation_id(text: &str, conversation_id: &str) -> String {
    with_conversation_epoch(
        text,
        conversation_id,
        crate::live::current_epoch(conversation_id),
    )
}

fn with_conversation_epoch(text: &str, conversation_id: &str, epoch: u64) -> String {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) else {
        return text.to_string();
    };
    // `watch` is the chat this push belongs to. A frame that already
    // carries its own conversation id must not have that id replaced.
    value["watch"] = serde_json::Value::String(conversation_id.to_string());
    if value.get("conversation_id").is_none() {
        value["conversation_id"] = serde_json::Value::String(conversation_id.to_string());
    }
    if epoch > 0 {
        value["epoch"] = serde_json::Value::from(epoch);
    }
    serde_json::to_string(&value).unwrap_or_else(|_| text.to_string())
}

fn active_resumes(data_dir: &Path) -> Vec<(String, String)> {
    let Ok(entries) = std::fs::read_dir(crate::live::live_dir(data_dir)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(chat) = name.strip_suffix(".frames") else {
            continue;
        };
        for text in resume_messages(data_dir, chat) {
            out.push((chat.to_string(), text));
        }
    }
    out
}

/// Hand one display frame to every socket watching this conversation.
pub fn publish(conversation_id: &str, frame: &LiveFrame) {
    publish_at(
        conversation_id,
        frame,
        crate::live::current_epoch(conversation_id),
    );
}

/// `epoch` is the turn that produced the frame. A newer turn must not wear it.
pub fn publish_at(conversation_id: &str, frame: &LiveFrame, epoch: u64) {
    if hub().lock().is_ok_and(|hub| !hub.subs.values().any(|conn| conn.hears(conversation_id))) {
        return;
    }
    let Some(text) = frame_json(frame) else {
        return;
    };
    let text = with_conversation_epoch(&text, conversation_id, epoch);
    let mut dead = Vec::new();
    if let Ok(hub) = hub().lock() {
        for (id, conn) in &hub.subs {
            if conn.hears(conversation_id) && conn.tx.send(text.clone()).is_err() {
                dead.push(*id);
            }
        }
    }
    if dead.is_empty() {
        return;
    }
    if let Ok(mut hub) = hub().lock() {
        for id in dead {
            hub.subs.remove(&id);
        }
    }
}

/// One host reading, for every desktop that already said hello on this socket.
/// A chat subscribe does not receive it. The numbers are not a conversation.
pub fn host_push_text(sample: &crate::host::HostSample) -> String {
    serde_json::json!({
        "type": "host",
        "at": sample.at,
        "cpu_pct": sample.cpu_pct,
        "mem_used": sample.mem_used,
        "mem_total": sample.mem_total,
        "disk_used": sample.disk_used,
        "disk_total": sample.disk_total,
    })
    .to_string()
}

/// The same reading with the machine details beside it. Older clients read only the sample.
pub fn host_push_with_details(
    sample: &crate::host::HostSample,
    details: &crate::host::HostDetails,
) -> String {
    let text = host_push_text(sample);
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return text;
    };
    if let Ok(details) = serde_json::to_value(details) {
        value["details"] = details;
    }
    value.to_string()
}

pub fn publish_host(sample: &crate::host::HostSample, details: &crate::host::HostDetails) {
    let streamed = crate::host_stream::publish(sample, details);
    let text = host_push_with_details(sample, details);
    let mut dead = Vec::new();
    if let Ok(hub) = hub().lock() {
        for (id, conn) in &hub.subs {
            if conn.all && !streamed.contains(id) && conn.tx.send(text.clone()).is_err() {
                dead.push(*id);
            }
        }
    }
    if dead.is_empty() {
        return;
    }
    if let Ok(mut hub) = hub().lock() {
        for id in dead {
            hub.subs.remove(&id);
        }
    }
}

pub fn publish_server(conversation_id: &str, frame: &crate::codec::ServerFrame) {
    publish_server_at(
        conversation_id,
        frame,
        crate::live::current_epoch(conversation_id),
    );
}

pub fn publish_server_at(conversation_id: &str, frame: &crate::codec::ServerFrame, epoch: u64) {
    let Some(live) = Option::<LiveFrame>::from(frame) else {
        return;
    };
    publish_at(conversation_id, &live, epoch);
}

/// The JSON a client sends to start receiving one conversation.
pub fn subscribe_text(id: &str) -> String {
    subscribe_text_with(id, "")
}

/// The desktop sends the pairing token with the conversation id.
pub fn subscribe_text_with(id: &str, token: &str) -> String {
    serde_json::json!({ "type": "subscribe", "id": id, "token": token }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_push_is_not_a_conversation_frame() {
        let text = host_push_text(&crate::host::HostSample {
            at: 10,
            cpu_pct: 12,
            mem_used: 4,
            mem_total: 8,
            disk_used: 1,
            disk_total: 9,
        });
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["type"], "host");
        assert_eq!(value["cpu_pct"], 12);
        assert!(value.get("conversation_id").is_none());
    }

    #[test]
    fn subscribe_names_the_conversation() {
        let text = subscribe_text("c1");
        let message: SocketMessage = serde_json::from_str(&text).unwrap();
        assert_eq!(
            message,
            SocketMessage::Subscribe {
                id: "c1".into(),
                token: String::new()
            }
        );
        let authed = subscribe_text_with("c1", "abc");
        let message: SocketMessage = serde_json::from_str(&authed).unwrap();
        assert_eq!(
            message,
            SocketMessage::Subscribe {
                id: "c1".into(),
                token: "abc".into()
            }
        );
    }

    #[test]
    fn an_unfinished_tail_is_what_a_new_client_sees_first() {
        let root = tempfile::tempdir().unwrap();
        let id = "resume-unfinished";
        crate::live::begin(root.path(), id).unwrap();
        crate::live::append(root.path(), id, &LiveFrame::Delta { text: "Hel".into() }).unwrap();
        let messages = resume_messages(root.path(), id);
        assert_eq!(messages.len(), 1);
        let value: serde_json::Value = serde_json::from_str(&messages[0]).unwrap();
        assert_eq!(value["type"], "resume");
        assert_eq!(value["text"], "Hel");
        assert!(value["started_at"].as_u64().unwrap_or(0) > 0);
        crate::live::append(
            root.path(),
            id,
            &LiveFrame::Done {
                conversation: crate::store::Conversation {
                    id: "c1".into(),
                    title: "Hi".into(),
                    created_at: "t".into(),
                    updated_at: "t".into(),
                    kind: "chat".into(),
                    messages: vec![serde_json::json!({ "role": "assistant", "content": "Hello" })],
                    context_usage: None,
                    compaction: None,
                    journey_id: None,
                    sort_order: 0,
                    effort: None,
                    model: None,
                    models_used: Vec::new(),
                    context_window: None,
                    permission: None,
                    archived: false,
                    instructions: String::new(),
                    parent_id: None,
                    provider_account: None,
                },
            },
        )
        .unwrap();
        assert!(resume_messages(root.path(), id).is_empty());
        assert!(resume_messages(root.path(), "missing").is_empty());
    }

    #[test]
    fn a_new_client_gets_the_open_tail_and_when_the_turn_started() {
        let root = tempfile::tempdir().unwrap();
        let id = "resume-open-tail";
        crate::live::begin(root.path(), id).unwrap();
        crate::live::append(root.path(), id, &LiveFrame::Delta { text: "Hel".into() }).unwrap();
        crate::live::append(
            root.path(),
            id,
            &LiveFrame::Status {
                text: "Running the map".into(),
            },
        )
        .unwrap();
        let messages = resume_messages(root.path(), id);
        assert_eq!(messages.len(), 1);
        let value: serde_json::Value = serde_json::from_str(&messages[0]).unwrap();
        assert_eq!(value["type"], "resume");
        assert_eq!(value["status"], "Running the map");
        assert_eq!(value["text"], "");
        assert!(value["started_at"].as_u64().unwrap_or(0) > 0);
        assert!(value["epoch"].as_u64().unwrap_or(0) > 0);
    }

    #[test]
    fn a_socket_answers_a_store_request_on_the_same_connection() {
        let _guard = socket_test_lock()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let root = tempfile::tempdir().unwrap();
        let token = "token-token-token-token-token-tok";
        std::fs::write(root.path().join("auth-token"), token).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        serve_listener(listener, root.path()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            use futures_util::SinkExt;
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    serde_json::json!({
                        "type": "hello",
                        "version": SOCKET_VERSION,
                        "token": token,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let hello = next_socket_json(&mut socket).await;
            assert_eq!(hello["type"], "hello");
            assert_eq!(hello["version"], SOCKET_VERSION);
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    serde_json::json!({
                        "id": "r1",
                        "project": "",
                        "frame": { "type": "host_stats" },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let reply = next_own_json(&mut socket, |value| value.get("id").is_some()).await;
            assert_eq!(reply["id"], "r1");
            assert_eq!(reply["frame"]["type"], "host_stats");
        });
    }

    #[test]
    fn a_live_push_names_the_conversation() {
        let _guard = socket_test_lock()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let root = tempfile::tempdir().unwrap();
        let token = "token-token-token-token-token-tok";
        std::fs::write(root.path().join("auth-token"), token).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        serve_listener(listener, root.path()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            use futures_util::SinkExt;
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    serde_json::json!({
                        "type": "hello",
                        "version": SOCKET_VERSION,
                        "token": token,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let hello = next_socket_json(&mut socket).await;
            assert_eq!(hello["type"], "hello");
            publish("chat-9", &LiveFrame::Delta { text: "Hi".into() });
            let push = next_own_json(&mut socket, |value| value["watch"] == "chat-9").await;
            assert_eq!(push["type"], "delta");
            assert_eq!(push["conversation_id"], "chat-9");
            assert_eq!(push["text"], "Hi");
        });
    }

    #[test]
    fn a_quiet_socket_hears_older_frames_only_for_named_chats() {
        let _guard = socket_test_lock().lock().unwrap_or_else(|err| err.into_inner());
        let root = tempfile::tempdir().unwrap();
        let token = "token-token-token-token-token-tok";
        std::fs::write(root.path().join("auth-token"), token).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        serve_listener(listener, root.path()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
            let text = |v: serde_json::Value| Message::Text(v.to_string().into());
            socket.send(text(serde_json::json!({ "type": "hello", "version": SOCKET_VERSION, "token": token }))).await.unwrap();
            assert_eq!(next_socket_json(&mut socket).await["type"], "hello");
            socket.send(Message::Text(subscribe_text_with("quiet-early", token).into())).await.unwrap();
            socket.send(text(serde_json::json!({ "type": "sync_hello", "quiet": true }))).await.unwrap();
            socket.send(Message::Text(subscribe_text_with("quiet-late", token).into())).await.unwrap();
            socket.send(text(serde_json::json!({ "type": "turn_ping" }))).await.unwrap();
            next_own_json(&mut socket, |v| v["type"] == "turn_pong").await;
            let frame = LiveFrame::Status { text: "s".into() };
            for chat in ["quiet-other", "quiet-early", "quiet-late"] {
                publish(chat, &frame);
            }
            for chat in ["quiet-early", "quiet-late"] {
                let got = next_own_json(&mut socket, |v| v["watch"].as_str().is_some_and(|w| w.starts_with("quiet-"))).await;
                assert_eq!(got["watch"], chat);
            }
        });
    }

    #[test]
    fn sync_features_arrive_before_the_probe_reply() {
        let _guard = socket_test_lock().lock().unwrap_or_else(|err| err.into_inner());
        let root = tempfile::tempdir().unwrap();
        let token = "token-token-token-token-token-tok";
        std::fs::write(root.path().join("auth-token"), token).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        serve_listener(listener, root.path()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
            let text = |v: serde_json::Value| Message::Text(v.to_string().into());
            socket.send(text(serde_json::json!({ "type": "hello", "version": SOCKET_VERSION, "token": token }))).await.unwrap();
            assert_eq!(next_socket_json(&mut socket).await["type"], "hello");
            socket.send(text(serde_json::json!({ "type": "sync_hello" }))).await.unwrap();
            let probe = serde_json::json!({ "id": "sync-probe", "project": "",
                "frame": crate::ClientFrame::Hello { version: crate::PROTOCOL_VERSION } });
            socket.send(text(probe)).await.unwrap();
            let first = next_own_json(&mut socket, |v| v["type"] == "sync_hello" || v["id"] == "sync-probe").await;
            assert_eq!(first["type"], "sync_hello");
            let project = root.path().join("p").to_string_lossy().to_string();
            socket.send(text(serde_json::json!({ "type": "sync_call", "req": "q", "op": "turns", "project": project }))).await.unwrap();
            let reply = next_own_json(&mut socket, |v| v["req"] == "q").await;
            assert_eq!(reply["turns"], serde_json::json!([]));
            socket.send(text(serde_json::json!({ "type": "turn_attach", "watch": "idle-chat", "req": "a" }))).await.unwrap();
            let snap = next_own_json(&mut socket, |v| v["req"] == "a").await;
            assert_eq!(snap["active"], false);
        });
    }

    #[test]
    fn an_opted_in_socket_gets_host_changes_only_while_watching() {
        let _guard = socket_test_lock()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let root = tempfile::tempdir().unwrap();
        let token = "token-token-token-token-token-tok";
        std::fs::write(root.path().join("auth-token"), token).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        serve_listener(listener, root.path()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
                .await
                .unwrap();
            let watch = crate::host_stream::watch_text(true);
            // Before hello this is ignored.
            socket.send(Message::Text(watch.clone().into())).await.unwrap();
            let hello = serde_json::json!({ "type": "hello", "version": SOCKET_VERSION, "token": token });
            socket.send(Message::Text(hello.to_string().into())).await.unwrap();
            assert_eq!(next_socket_json(&mut socket).await["type"], "hello");
            socket.send(Message::Text(watch.into())).await.unwrap();
            let ack = next_own_json(&mut socket, |v| v["type"] == "host_watch").await;
            assert!(crate::host_stream::accepted(&ack));
            let mut sample = crate::host::HostSample {
                at: 9_000_000_000_000,
                cpu_pct: 10,
                mem_used: 4,
                mem_total: 8,
                disk_used: 1,
                disk_total: 9,
            };
            let details = crate::host::HostDetails::default();
            publish_host(&sample, &details);
            let first = next_own_json(&mut socket, |v| v["at"] == 9_000_000_000_000_i64).await;
            assert!(first["type"] == "host" || first["type"] == "host_delta");
            sample.at += 2_000;
            sample.cpu_pct = 50;
            publish_host(&sample, &details);
            let next = next_own_json(&mut socket, |v| v["at"] == 9_000_000_002_000_i64).await;
            assert_eq!(next["type"], "host_delta");
            assert_eq!(next["cpu_pct"], 50);
            assert!(next.get("cpu_brand").is_none());
        });
    }

    fn socket_test_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    /// The hub is shared by the process, so skip pushes from tests running alongside.
    async fn next_own_json(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        own: impl Fn(&serde_json::Value) -> bool,
    ) -> serde_json::Value {
        loop {
            let value = next_socket_json(socket).await;
            if own(&value) {
                return value;
            }
        }
    }

    async fn next_socket_json(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> serde_json::Value {
        use futures_util::StreamExt;
        let message = tokio::time::timeout(std::time::Duration::from_secs(2), socket.next())
            .await
            .expect("the server did not answer")
            .expect("socket closed")
            .expect("socket error");
        let tokio_tungstenite::tungstenite::Message::Text(text) = message else {
            panic!("expected a text frame, got {message:?}");
        };
        serde_json::from_str(text.as_str()).expect("json")
    }
}
