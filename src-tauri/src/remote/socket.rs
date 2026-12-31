//! One websocket per machine.
//!
//! SSH only opens the tunnel and starts the resident process. Prompts, store
//! calls, and live frames share the socket. A reply carries the request id.
//! A push carries the conversation id and has no request id.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc as async_mpsc;
use tokio_tungstenite::tungstenite::Message;

use super::config::Machine;
use super::hosted::{drop_live_tunnel, open_live_tunnel, restart_resident, wake_live};
use super::ssh::Pool;
use crate::error::{Error, Result};
use twanagent_service::{subscribe_text_with, ClientFrame, ServerFrame, SOCKET_VERSION};

#[derive(Clone)]
pub struct Target {
    pub machine: Machine,
    pub secret: Option<String>,
    pub token: String,
}

static POOL: OnceLock<Arc<Pool>> = OnceLock::new();

/// The app has one SSH pool. The live socket uses it to open the tunnel.
pub fn install(pool: Arc<Pool>) {
    let _ = POOL.set(pool);
}

fn pool() -> std::result::Result<Arc<Pool>, String> {
    POOL.get()
        .cloned()
        .ok_or_else(|| "the live socket is not ready".to_string())
}

#[derive(Clone)]
pub struct Incoming {
    pub port: u16,
    pub text: String,
}

struct Listener {
    id: u64,
    conversation_id: String,
    tx: Sender<Incoming>,
}

struct Link {
    cmd: async_mpsc::UnboundedSender<Cmd>,
    target: Arc<Mutex<Target>>,
    /// Bumped on each retarget, so a connection opened for the old address is not used.
    moved: Arc<AtomicU64>,
}

/// Send this machine's live socket to a new address. Listeners and subscriptions stay.
pub fn retarget(target: &Target) {
    let map = links().lock().unwrap_or_else(|err| err.into_inner());
    if let Some(link) = map.get(&target.machine.id) {
        *link.target.lock().unwrap_or_else(|err| err.into_inner()) = target.clone();
        link.moved.fetch_add(1, Ordering::SeqCst);
    }
    drop(map);
    drop_live_tunnel(&target.machine.id);
}

enum Cmd {
    Call {
        id: String,
        project: String,
        frame: ClientFrame,
        reply: Sender<std::result::Result<ServerFrame, String>>,
    },
    Subscribe {
        conversation_id: String,
    },
}

fn links() -> &'static Mutex<HashMap<String, Link>> {
    static LINKS: OnceLock<Mutex<HashMap<String, Link>>> = OnceLock::new();
    LINKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn listeners() -> &'static Mutex<(u64, HashMap<String, Vec<Listener>>)> {
    static LISTENERS: OnceLock<Mutex<(u64, HashMap<String, Vec<Listener>>)>> = OnceLock::new();
    LISTENERS.get_or_init(|| Mutex::new((1, HashMap::new())))
}

fn ensure_link(target: &Target) -> async_mpsc::UnboundedSender<Cmd> {
    let mut map = links().lock().unwrap_or_else(|err| err.into_inner());
    if let Some(link) = map.get(&target.machine.id) {
        return link.cmd.clone();
    }
    let (cmd_tx, cmd_rx) = async_mpsc::unbounded_channel();
    let slot = Arc::new(Mutex::new(target.clone()));
    let moved = Arc::new(AtomicU64::new(0));
    let (started, seen) = (slot.clone(), moved.clone());
    let _ = std::thread::Builder::new()
        .name("twanagent-live-link".into())
        .spawn(move || link_thread(started, seen, cmd_rx));
    map.insert(
        target.machine.id.clone(),
        Link {
            cmd: cmd_tx.clone(),
            target: slot,
            moved,
        },
    );
    cmd_tx
}

/// Send one frame and wait for the matching reply.
pub fn call(
    target: &Target,
    project: &str,
    frame: &ClientFrame,
    timeout: Duration,
) -> Result<ServerFrame> {
    let cmd = ensure_link(target);
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    cmd.send(Cmd::Call {
        id,
        project: project.to_string(),
        frame: frame.clone(),
        reply: tx,
    })
    .map_err(|_| Error::Other("the live socket is closed".into()))?;
    match rx.recv_timeout(timeout) {
        Ok(Ok(frame)) => Ok(frame),
        Ok(Err(message)) => Err(Error::Other(message)),
        Err(_) => Err(Error::Other("the server did not answer".into())),
    }
}

/// Receive pushes for one conversation until the returned value is dropped.
pub fn listen(target: &Target, conversation_id: &str) -> Listen {
    let (tx, rx) = mpsc::channel();
    let id = {
        let mut map = listeners().lock().unwrap_or_else(|err| err.into_inner());
        let id = map.0;
        map.0 += 1;
        map.1
            .entry(target.machine.id.clone())
            .or_default()
            .push(Listener {
                id,
                conversation_id: conversation_id.to_string(),
                tx,
            });
        id
    };
    let cmd = ensure_link(target);
    let _ = cmd.send(Cmd::Subscribe {
        conversation_id: conversation_id.to_string(),
    });
    Listen {
        machine_id: target.machine.id.clone(),
        id,
        host: false,
        rx,
    }
}

/// Receive the machine samples the server pushes. Hello already authorizes the socket.
/// There is no conversation to name.
pub fn listen_host(target: &Target) -> Listen {
    let (tx, rx) = mpsc::channel();
    let id = {
        let mut map = host_listeners()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let id = map.0;
        map.0 += 1;
        map.1
            .entry(target.machine.id.clone())
            .or_default()
            .push(Listener {
                id,
                conversation_id: String::new(),
                tx,
            });
        id
    };
    let _ = ensure_link(target);
    Listen {
        machine_id: target.machine.id.clone(),
        id,
        host: true,
        rx,
    }
}

fn host_listeners() -> &'static Mutex<(u64, HashMap<String, Vec<Listener>>)> {
    static HOST: OnceLock<Mutex<(u64, HashMap<String, Vec<Listener>>)>> = OnceLock::new();
    HOST.get_or_init(|| Mutex::new((1, HashMap::new())))
}

/// A pushed machine sample, or nothing when the text is some other socket message.
pub fn parse_host_push(text: &str) -> Option<twanagent_service::host::HostSample> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("type").and_then(|item| item.as_str()) != Some("host") {
        return None;
    }
    serde_json::from_value(value).ok()
}

/// Machine details sent with a pushed sample. Older servers send none.
pub fn parse_host_details(text: &str) -> Option<twanagent_service::host::HostDetails> {
    let mut value: serde_json::Value = serde_json::from_str(text).ok()?;
    serde_json::from_value(value.get_mut("details")?.take()).ok()
}

pub struct Listen {
    machine_id: String,
    id: u64,
    host: bool,
    rx: Receiver<Incoming>,
}

impl Listen {
    pub fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> std::result::Result<Incoming, RecvTimeoutError> {
        self.rx.recv_timeout(timeout)
    }
}

impl Drop for Listen {
    fn drop(&mut self) {
        let slots = if self.host {
            host_listeners()
        } else {
            listeners()
        };
        let mut map = slots.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(rows) = map.1.get_mut(&self.machine_id) {
            rows.retain(|row| row.id != self.id);
        }
    }
}

fn deliver_host(machine_id: &str, port: u16, text: &str) {
    let map = host_listeners()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let Some(rows) = map.1.get(machine_id) else {
        return;
    };
    let incoming = Incoming {
        port,
        text: text.to_string(),
    };
    for row in rows {
        let _ = row.tx.send(incoming.clone());
    }
}

fn deliver(machine_id: &str, port: u16, text: &str) {
    let conversation_id = serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|value| {
            value
                .get("watch")
                .or_else(|| value.get("conversation_id"))
                .and_then(|item| item.as_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    if conversation_id.is_empty() {
        return;
    }
    let map = listeners().lock().unwrap_or_else(|err| err.into_inner());
    let Some(rows) = map.1.get(machine_id) else {
        return;
    };
    for row in rows {
        if row.conversation_id == conversation_id {
            let _ = row.tx.send(Incoming {
                port,
                text: text.to_string(),
            });
        }
    }
}

fn link_thread(
    slot: Arc<Mutex<Target>>,
    moved: Arc<AtomicU64>,
    mut cmds: async_mpsc::UnboundedReceiver<Cmd>,
) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("live link");
    runtime.block_on(async move {
        let mut wanted: HashSet<String> = HashSet::new();
        loop {
            let generation = moved.load(Ordering::SeqCst);
            let target = slot.lock().unwrap_or_else(|err| err.into_inner()).clone();
            let opened = open_socket(&target).await;
            if moved.load(Ordering::SeqCst) != generation {
                // The address changed while this was opening. Drop what the old one left behind.
                drop_live_tunnel(&target.machine.id);
                if let Ok(pool) = pool() {
                    pool.drop_machine(&target.machine.id);
                }
                continue;
            }
            let Ok((socket, port)) = opened else {
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            };
            if !run_socket(&target, socket, port, &mut cmds, &mut wanted).await {
                break;
            }
        }
    });
}

async fn open_socket(
    target: &Target,
) -> std::result::Result<
    (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        u16,
    ),
    String,
> {
    let pool = pool()?;
    for attempt in 0..2 {
        if attempt == 1 {
            drop_live_tunnel(&target.machine.id);
            let pool = pool.clone();
            let machine = target.machine.clone();
            let secret = target.secret.clone();
            let _ = tokio::task::spawn_blocking(move || {
                restart_resident(&pool, &machine, secret.as_deref())
            })
            .await;
        }
        let _ = wake_live(
            pool.clone(),
            target.machine.clone(),
            target.secret.clone(),
            String::new(),
        )
        .await;
        let port = match open_live_tunnel(&target.machine).await {
            Ok(port) => port,
            Err(err) => {
                if attempt == 1 {
                    return Err(err.to_string());
                }
                drop_live_tunnel(&target.machine.id);
                continue;
            }
        };
        match try_hello(port, &target.token).await {
            Ok(socket) => return Ok((socket, port)),
            Err(err) if attempt == 0 && !err.contains("pairing token") => {
                drop_live_tunnel(&target.machine.id);
            }
            Err(err) => return Err(err),
        }
    }
    Err("the live socket speaks an older protocol".into())
}

async fn try_hello(
    port: u16,
    token: &str,
) -> std::result::Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    String,
> {
    let url = format!("ws://127.0.0.1:{port}");
    let (mut socket, _) = tokio::time::timeout(
        Duration::from_secs(8),
        tokio_tungstenite::connect_async(&url),
    )
    .await
    .map_err(|_| "the server did not open its live socket".to_string())?
    .map_err(|err| err.to_string())?;
    let hello = serde_json::json!({
        "type": "hello",
        "version": SOCKET_VERSION,
        "token": token,
    })
    .to_string();
    socket
        .send(Message::Text(hello.into()))
        .await
        .map_err(|err| err.to_string())?;
    let next = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .map_err(|_| "the live socket speaks an older protocol".to_string())?
        .ok_or_else(|| "the live socket speaks an older protocol".to_string())?
        .map_err(|err| err.to_string())?;
    let Message::Text(text) = next else {
        return Err("the live socket speaks an older protocol".into());
    };
    let value: serde_json::Value = serde_json::from_str(text.as_str()).unwrap_or_default();
    let kind = value
        .get("type")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    if kind == "hello"
        && value.get("version").and_then(|item| item.as_u64()) == Some(SOCKET_VERSION as u64)
    {
        return Ok(socket);
    }
    if kind == "error" {
        let message = value
            .get("message")
            .and_then(|item| item.as_str())
            .unwrap_or("the live socket refused the connection");
        return Err(message.to_string());
    }
    Err("the live socket speaks an older protocol".into())
}

async fn run_socket(
    target: &Target,
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    port: u16,
    cmds: &mut async_mpsc::UnboundedReceiver<Cmd>,
    wanted: &mut HashSet<String>,
) -> bool {
    let (mut write, mut read) = socket.split();
    let (out_tx, mut out_rx) = async_mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if write.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });
    let mut pending: HashMap<String, Sender<std::result::Result<ServerFrame, String>>> =
        HashMap::new();
    for conversation_id in wanted.iter() {
        let _ = out_tx.send(subscribe_text_with(conversation_id, &target.token));
    }
    loop {
        tokio::select! {
            cmd = cmds.recv() => {
                let Some(cmd) = cmd else {
                    writer.abort();
                    return false;
                };
                if !send_cmd(target, &out_tx, wanted, &mut pending, cmd) {
                    break;
                }
            }
            incoming = read.next() => {
                let Some(Ok(message)) = incoming else { break };
                if message.is_close() {
                    break;
                }
                let Message::Text(text) = message else { continue };
                take_message(&text, &mut pending, &target.machine.id, port);
            }
        }
    }
    writer.abort();
    for (_, reply) in pending {
        let _ = reply.send(Err("the live socket closed".into()));
    }
    true
}

fn send_cmd(
    target: &Target,
    out_tx: &async_mpsc::UnboundedSender<String>,
    wanted: &mut HashSet<String>,
    pending: &mut HashMap<String, Sender<std::result::Result<ServerFrame, String>>>,
    cmd: Cmd,
) -> bool {
    match cmd {
        Cmd::Subscribe { conversation_id } => {
            wanted.insert(conversation_id.clone());
            out_tx
                .send(subscribe_text_with(&conversation_id, &target.token))
                .is_ok()
        }
        Cmd::Call {
            id,
            project,
            frame,
            reply,
        } => {
            let text = serde_json::json!({
                "id": id,
                "project": project,
                "frame": frame,
            })
            .to_string();
            pending.insert(id, reply);
            out_tx.send(text).is_ok()
        }
    }
}

fn take_message(
    text: &str,
    pending: &mut HashMap<String, Sender<std::result::Result<ServerFrame, String>>>,
    machine_id: &str,
    port: u16,
) {
    if parse_host_push(text).is_some() {
        deliver_host(machine_id, port, text);
        return;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    if value.get("type").is_none() {
        if let Some(id) = value.get("id").and_then(|item| item.as_str()) {
            if let Some(reply) = pending.remove(id) {
                let frame = value
                    .get("frame")
                    .cloned()
                    .and_then(|frame| serde_json::from_value::<ServerFrame>(frame).ok());
                let _ = reply.send(frame.ok_or_else(|| "the server reply was not a frame".into()));
            }
            return;
        }
    }
    deliver(machine_id, port, text);
}

#[cfg(test)]
mod host_push_tests {
    use super::parse_host_push;

    #[test]
    fn a_host_frame_is_a_sample_and_a_subscribe_is_not() {
        let sample = parse_host_push(
            r#"{"type":"host","at":5,"cpu_pct":40,"mem_used":1,"mem_total":2,"disk_used":3,"disk_total":4}"#,
        )
        .expect("sample");
        assert_eq!(sample.cpu_pct, 40);
        assert_eq!(sample.at, 5);
        assert!(parse_host_push(r#"{"type":"subscribe","id":"c1"}"#).is_none());
    }
}
