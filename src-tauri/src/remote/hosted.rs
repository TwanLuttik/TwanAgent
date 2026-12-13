//! A hosted project keeps files and conversations on the server.
//! The GUI sends a prompt. It does not run tools for that turn.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::error::{Error, Result};
use crate::process::WindowlessCommand;
use crate::state::AppState;
use twanagent_service::{decode_frame, encode_frame, ClientFrame, ServerFrame, TurnRequest};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostedTurn {
    pub conversation_id: String,
    pub prompt: String,
    pub model: String,
    pub effort: String,
    pub permission: String,
    pub context_window: Option<u64>,
    pub service_tier: String,
    /// Providers this chat has used, oldest first. Empty leaves the stored list alone.
    #[serde(default)]
    pub models_used: Vec<String>,
}

/// Build the only frame a send is allowed to produce.
pub fn prompt_frame(turn: &HostedTurn) -> Result<ClientFrame> {
    let prompt = turn.prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let conversation_id = turn.conversation_id.trim();
    if conversation_id.is_empty() {
        return Err(Error::Other("conversation id is empty".into()));
    }
    Ok(ClientFrame::SubmitPrompt(TurnRequest {
        conversation_id: conversation_id.to_string(),
        prompt: prompt.to_string(),
        model: turn.model.trim().to_string(),
        effort: turn.effort.trim().to_string(),
        permission: if turn.permission.trim().is_empty() {
            "ask".into()
        } else {
            turn.permission.trim().to_string()
        },
        project: String::new(),
        context_window: turn.context_window.filter(|value| *value > 0),
        service_tier: turn.service_tier.trim().to_string(),
        models_used: turn
            .models_used
            .iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect(),
        already_prompted: false,
    }))
}

fn emit_live_socket(
    app: &AppHandle,
    stream_id: &str,
    conversation_id: &str,
    port: u16,
    direction: &str,
    text: &str,
) {
    let _ = app.emit(
        "dev-live-socket",
        crate::dev::types::DevLiveSocketEvent {
            stream_id: stream_id.to_string(),
            conversation_id: conversation_id.to_string(),
            port,
            direction: direction.to_string(),
            text: text.to_string(),
        },
    );
}

fn emit_hosted(
    app: &AppHandle,
    stream_id: &str,
    kind: &str,
    text: Option<String>,
    conversation: Option<serde_json::Value>,
) {
    emit_hosted_epoch(app, stream_id, kind, text, conversation, 0);
}

fn emit_hosted_epoch(
    app: &AppHandle,
    stream_id: &str,
    kind: &str,
    text: Option<String>,
    conversation: Option<serde_json::Value>,
    epoch: u64,
) {
    let _ = app.emit(
        "dev-chat",
        crate::dev::types::DevChatEvent {
            stream_id: stream_id.to_string(),
            kind: kind.to_string(),
            text,
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            conversation,
            epoch,
        },
    );
}

/// A paired cloud project runs the turn on that machine. The GUI only sends the prompt.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_hosted_turn(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace: String,
    stream_id: String,
    conversation_id: String,
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
    permission: Option<String>,
    context_window: Option<u64>,
    service_tier: Option<String>,
    models_used: Option<Vec<String>>,
) -> Result<()> {
    let root = state.require_workspace(&workspace)?;
    let project = crate::remote::project_for_workspace(&state, &root)?
        .ok_or_else(|| Error::Other("this project is not on a server".into()))?;
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let server =
        crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
            .ok_or_else(|| Error::Other("Pair this server before sending a message.".into()))?;
    if !server.paired {
        return Err(Error::Other(
            "Pair this server before sending a message.".into(),
        ));
    }
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let token = server_token(&conn, &server.id)?;
    let frame = prompt_frame(&HostedTurn {
        conversation_id,
        prompt,
        model: model.unwrap_or_default(),
        effort: effort.unwrap_or_default(),
        permission: permission.unwrap_or_else(|| "ask".into()),
        context_window: context_window.filter(|value| *value > 0),
        service_tier: service_tier.unwrap_or_default(),
        models_used: models_used.unwrap_or_default(),
    })?;
    let remote_path = project.remote_path.clone();
    let chat_id = frame_conversation(&frame);
    let cache_dir = state.data_dir.clone();
    let cache_workspace = workspace.clone();
    let pool = state.ssh_pool.clone();
    let sid = stream_id.clone();
    let app2 = app.clone();
    let machine_for_live = machine.clone();
    let already = chat_already_joined(&chat_id);
    let feed_pool = pool.clone();
    let feed_secret = secret.clone();
    let feed_machine = machine.clone();
    let feed_app = app2.clone();
    let feed_sid = sid.clone();
    let feed_path = remote_path.clone();
    remember_hosted_job(
        &chat_id,
        HostedJob {
            pool: pool.clone(),
            machine: machine.clone(),
            secret: secret.clone(),
            token: token.clone(),
            remote_path: remote_path.clone(),
        },
    );
    if !already {
        // This window opened the chat but has not joined yet. Join as the sender so tokens
        // are not stuck behind the SSH command. A chat that is already open keeps its own join.
        let stop = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = hosted_follows().lock() {
            map.insert(
                chat_id.clone(),
                FollowSlot {
                    stream_id: sid.clone(),
                    stop: stop.clone(),
                },
            );
        }
        let watch_token = token.clone();
        let incoming = live_listen(
            &pool,
            &machine_for_live,
            secret.as_deref(),
            &watch_token,
            &chat_id,
        );
        tauri::async_runtime::spawn(async move {
            if let Err(err) = read_live_socket(
                &app2,
                &sid,
                incoming,
                &chat_id,
                &watch_token,
                &stop,
                &cache_dir,
                &cache_workspace,
            )
            .await
            {
                emit_hosted(&app2, &sid, "error", Some(err.to_string()), None);
            }
        });
    }
    // The open chat is already joined to the live socket. This only hands the prompt over.
    // The reply is ok or an error. Tokens arrive on `dev-chat` from the same socket.
    let frame_for_feed = frame.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let failed = feed_resident(
            &feed_pool,
            &feed_machine,
            feed_secret.as_deref(),
            &token,
            &feed_path,
            &frame_for_feed,
        )
        .err()
        .map(|err| err.to_string());
        if let Some(detail) = failed {
            emit_hosted(&feed_app, &feed_sid, "error", Some(detail), None);
        }
    });
    Ok(())
}

/// Hand one frame to the resident process. Its stdin is a fifo, because an exec channel
/// closes stdin before a piped program can read it.
fn chat_already_joined(conversation_id: &str) -> bool {
    hosted_follows()
        .lock()
        .ok()
        .is_some_and(|map| map.contains_key(conversation_id))
}

fn frame_conversation(frame: &ClientFrame) -> String {
    match frame {
        ClientFrame::SubmitPrompt(request) => request.conversation_id.clone(),
        _ => String::new(),
    }
}

fn usable_server_token(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|token| token.len() >= 32)
}

/// The keychain wins. The sqlite column is only there when that save failed.
fn server_token_from(stored: Option<&str>, keychain: Option<&str>) -> Option<String> {
    usable_server_token(keychain)
        .or_else(|| usable_server_token(stored))
        .map(str::to_string)
}

fn server_token(conn: &rusqlite::Connection, server_id: &str) -> Result<String> {
    let keychain = if cfg!(test) {
        None
    } else {
        crate::secrets::get_agent_token(server_id)
    };
    if usable_server_token(keychain.as_deref()).is_some() {
        let _ = crate::remote::agent_server::clear_server_token(conn, server_id);
    }
    let stored: Option<String> = conn
        .query_row(
            "SELECT token FROM agent_servers WHERE id = ?1",
            [server_id],
            |row| row.get(0),
        )
        .map_err(|err| Error::Other(err.to_string()))?;
    if let Some(token) = server_token_from(stored.as_deref(), keychain.as_deref()) {
        if keychain.is_none()
            && !cfg!(test)
            && crate::secrets::set_agent_token(server_id, &token).is_ok()
        {
            let _ = crate::remote::agent_server::clear_server_token(conn, server_id);
        }
        return Ok(token);
    }
    Err(Error::Other(
        "Pair this server before sending a message.".into(),
    ))
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_hosted_cancel(app: AppHandle, stream_id: String) {
    // The stream id is the conversation id for a hosted turn. The resident process kills the command.
    // The job stays so a late approval frame can still find it until the turn ends.
    if let Some(job) = hosted_job(&stream_id) {
        let frame = ClientFrame::CancelTurn {
            id: stream_id.clone(),
        };
        // The follow log only prints subscribe and pushed frames. Stop is a call on the same
        // socket, so record the frame here or the live panel looks like nothing was sent.
        if let Ok(text) = serde_json::to_string(&frame) {
            emit_live_socket(&app, &stream_id, &stream_id, 0, "out", &text);
        }
        std::thread::spawn(move || {
            let _ = feed_resident(
                &job.pool,
                &job.machine,
                job.secret.as_deref(),
                &job.token,
                &job.remote_path,
                &frame,
            );
        });
    }
}

struct HostedJob {
    pool: std::sync::Arc<crate::remote::ssh::Pool>,
    machine: crate::remote::config::Machine,
    secret: Option<String>,
    token: String,
    remote_path: String,
}

fn hosted_jobs() -> &'static Mutex<std::collections::HashMap<String, HostedJob>> {
    static JOBS: OnceLock<Mutex<std::collections::HashMap<String, HostedJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn remember_hosted_job(id: &str, job: HostedJob) {
    if let Ok(mut map) = hosted_jobs().lock() {
        map.insert(id.to_string(), job);
    }
}

fn hosted_job(id: &str) -> Option<HostedJob> {
    hosted_jobs().lock().ok().and_then(|map| {
        map.get(id).map(|job| HostedJob {
            pool: job.pool.clone(),
            machine: job.machine.clone(),
            secret: job.secret.clone(),
            token: job.token.clone(),
            remote_path: job.remote_path.clone(),
        })
    })
}

fn feed_resident(
    _pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    remote_path: &str,
    frame: &ClientFrame,
) -> Result<()> {
    let reply = crate::remote::socket::call(
        &crate::remote::socket::Target {
            machine: machine.clone(),
            secret: secret.map(str::to_string),
            token: token.to_string(),
        },
        remote_path,
        frame,
        std::time::Duration::from_secs(30),
    )?;
    match reply {
        ServerFrame::Error { message } => Err(Error::Other(message)),
        _ => Ok(()),
    }
}

struct FollowSlot {
    stream_id: String,
    stop: Arc<AtomicBool>,
}

fn hosted_follows() -> &'static Mutex<std::collections::HashMap<String, FollowSlot>> {
    static FOLLOWS: OnceLock<Mutex<std::collections::HashMap<String, FollowSlot>>> =
        OnceLock::new();
    FOLLOWS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

struct LiveTunnel {
    port: u16,
    child: std::sync::Mutex<Option<std::process::Child>>,
}

fn live_tunnels() -> &'static Mutex<std::collections::HashMap<String, Arc<LiveTunnel>>> {
    static TUNNELS: OnceLock<Mutex<std::collections::HashMap<String, Arc<LiveTunnel>>>> =
        OnceLock::new();
    TUNNELS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn hosted_command(encoded: &str) -> String {
    // `--call` still answers one store frame. The resident shape carries the token.
    // The one-shot binary reads the same `{project, token, frame}` body.
    format!(
        "$HOME/.twanagent/bin/twanagent-server --call --project / --data \"$HOME/.twanagent\" --frame {}",
        crate::remote::ssh::shell_single_quote(encoded),
    )
}

/// One frame for the resident server. The project is outside the client frame.
fn resident_bytes(project_path: &str, frame: &ClientFrame, token: &str) -> Result<Vec<u8>> {
    let inner = serde_json::to_value(frame).map_err(|err| Error::Other(err.to_string()))?;
    let wrapped = serde_json::json!({
        "project": project_path,
        "token": token,
        "frame": inner,
    });
    let body = serde_json::to_vec(&wrapped).map_err(|err| Error::Other(err.to_string()))?;
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&body);
    Ok(out)
}

/// The first four bytes are a length. A shell banner, or the copy's "installed", is not a frame.
fn decode_server_reply(bytes: &[u8], stderr: &str) -> Result<(ServerFrame, usize)> {
    if let Ok(decoded) = decode_frame(bytes) {
        return Ok(decoded);
    }
    if let Some(at) = bytes.windows(1).position(|window| window[0] == b'{') {
        if let Ok(decoded) = decode_frame(&bytes[at.saturating_sub(4)..]) {
            return Ok(decoded);
        }
    }
    let note = stderr.trim();
    if !note.is_empty() {
        return Err(Error::Other(note.to_string()));
    }
    if bytes.is_empty() {
        return Err(Error::Other("the server did not answer".into()));
    }
    Err(Error::Other("the server reply was not a frame".into()))
}

/// One bot store frame. The project path is empty because a bot is not a project.
pub(crate) fn call_bot_store(
    data_dir: &std::path::Path,
    pool: &crate::remote::ssh::Pool,
    server_id: &str,
    frame: &ClientFrame,
) -> Result<ServerFrame> {
    if !twanagent_service::bots::is_bot_store(frame) {
        return Err(Error::Other("that frame is not a bot store call".into()));
    }
    let conn = crate::appdb::open(data_dir)?;
    let server = crate::remote::agent_server::list_servers(&conn, |_| false)?
        .into_iter()
        .find(|row| row.id == server_id)
        .ok_or_else(|| Error::Other("that server is offline or not paired".into()))?;
    if !server.paired || !crate::remote::commands::machine_reachable(&server.host, server.port) {
        return Err(Error::Other("that server is offline or not paired".into()));
    }
    let machine = machine_for_bot(&conn, &server)?;
    let token = server_token(&conn, &server.id)?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    match exec_oneshot(pool, &machine, secret.as_deref(), &token, "/", frame, 60) {
        Ok(ServerFrame::Error { message }) => Err(bot_reply_error(message)),
        Ok(other) => Ok(other),
        Err(err) => Err(bot_reply_error(err.to_string())),
    }
}

/// One resident `--call`. Store frames and a saved task conversation share this.
pub(crate) fn exec_resident_frame(
    pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    project: &str,
    frame: &ClientFrame,
    timeout_secs: u64,
) -> Result<ServerFrame> {
    exec_oneshot(pool, machine, secret, token, project, frame, timeout_secs)
}

fn exec_oneshot(
    _pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    project: &str,
    frame: &ClientFrame,
    timeout_secs: u64,
) -> Result<ServerFrame> {
    let reply = crate::remote::socket::call(
        &crate::remote::socket::Target {
            machine: machine.clone(),
            secret: secret.map(str::to_string),
            token: token.to_string(),
        },
        project,
        frame,
        std::time::Duration::from_secs(timeout_secs),
    )?;
    match reply {
        ServerFrame::Error { message } => Err(Error::Other(message)),
        other => Ok(other),
    }
}

/// Hand one frame to the resident process and wait only for the ack.
pub(crate) fn feed_frame(
    pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    remote_path: &str,
    frame: &ClientFrame,
) -> Result<()> {
    feed_resident(pool, machine, secret, token, remote_path, frame)
}

/// A bot frame for one paired server. The project is empty because a bot is not a project.
pub(crate) fn feed_bot_on_server(
    data_dir: &std::path::Path,
    pool: &crate::remote::ssh::Pool,
    server_id: &str,
    frame: &ClientFrame,
) -> Result<()> {
    let conn = crate::appdb::open(data_dir)?;
    let server = crate::remote::agent_server::list_servers(&conn, |_| false)?
        .into_iter()
        .find(|row| row.id == server_id)
        .ok_or_else(|| Error::Other("that server is offline or not paired".into()))?;
    let machine = machine_for_bot(&conn, &server)?;
    let token = server_token(&conn, &server.id)?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    feed_resident(pool, &machine, secret.as_deref(), &token, "", frame)
}

pub(crate) fn server_token_for(conn: &rusqlite::Connection, server_id: &str) -> Result<String> {
    server_token(conn, server_id)
}

fn bot_reply_error(message: String) -> Error {
    if twanagent_service::bots::server_needs_update(&message) {
        Error::Other(twanagent_service::bots::update_server_message().to_string())
    } else {
        Error::Other(message)
    }
}

fn machine_for_bot(
    conn: &rusqlite::Connection,
    server: &crate::remote::agent_server::AgentServer,
) -> Result<crate::remote::config::Machine> {
    if let Some(id) = server.machine_id.as_deref() {
        if let Some(machine) = crate::remote::config::machine_by_id(conn, id)? {
            return Ok(machine);
        }
    }
    crate::remote::config::list_machines(conn)?
        .into_iter()
        .find(|row| row.host.eq_ignore_ascii_case(&server.host) && row.port == server.port)
        .ok_or_else(|| Error::Other("that server is offline or not paired".into()))
}

/// Follow a turn that is already running on the server.
/// The window that started the turn already has its own stream. This is for every other window.
/// The socket is on the server's localhost. SSH forwards it here, so nothing is exposed.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_hosted_follow(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace: String,
    stream_id: String,
    conversation_id: String,
) -> Result<()> {
    let root = state.require_workspace(&workspace)?;
    let project = crate::remote::project_for_workspace(&state, &root)?
        .ok_or_else(|| Error::Other("this project is not on a server".into()))?;
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let server =
        crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
            .ok_or_else(|| Error::Other("Pair this server before opening its chats.".into()))?;
    if !server.paired {
        return Err(Error::Other(
            "Pair this server before opening its chats.".into(),
        ));
    }
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let token = server_token(&conn, &server.id)?;
    // A relaunch has no job from the turn that started. Stop still has to reach this server.
    remember_hosted_job(
        &conversation_id,
        HostedJob {
            pool: state.ssh_pool.clone(),
            machine: machine.clone(),
            secret: secret.clone(),
            token: token.clone(),
            remote_path: project.remote_path.clone(),
        },
    );
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = hosted_follows().lock() {
        if let Some(previous) = map.insert(
            conversation_id.clone(),
            FollowSlot {
                stream_id: stream_id.clone(),
                stop: stop.clone(),
            },
        ) {
            previous.stop.store(true, Ordering::Relaxed);
        }
    }
    let pool = state.ssh_pool.clone();
    let sid = stream_id.clone();
    let chat_id = conversation_id.clone();
    let remote_path = project.remote_path.clone();
    let cache_dir = state.data_dir.clone();
    let cache_workspace = workspace.clone();
    let app2 = app.clone();
    let machine2 = machine.clone();
    let secret = secret.clone();
    tauri::async_runtime::spawn(async move {
        let _ = remote_path;
        // A dropped socket is not the turn failing. `idle` lets the window join again.
        let incoming = live_listen(&pool, &machine2, secret.as_deref(), &token, &chat_id);
        let _ = read_live_socket(
            &app2,
            &sid,
            incoming,
            &chat_id,
            &token,
            &stop,
            &cache_dir,
            &cache_workspace,
        )
        .await;
        emit_hosted(&app2, &sid, "idle", None, None);
        if let Ok(mut map) = hosted_follows().lock() {
            if map.get(&chat_id).is_some_and(|slot| slot.stream_id == sid) {
                map.remove(&chat_id);
            }
        }
    });
    Ok(())
}

pub(crate) async fn wake_live(
    pool: std::sync::Arc<crate::remote::ssh::Pool>,
    machine: crate::remote::config::Machine,
    secret: Option<String>,
    remote_path: String,
) -> Result<()> {
    let _ = remote_path;
    if let Ok(map) = live_tunnels().lock() {
        if map
            .get(&machine.id)
            .is_some_and(|tunnel| tunnel_alive(tunnel))
        {
            return Ok(());
        }
    }
    crate::state::run_blocking(move || {
        // `--serve` exits immediately when the socket is already taken, so this is safe to repeat.
        let _ = pool.exec(
            &machine,
            secret.as_deref(),
            &crate::remote::ssh::ExecRequest {
                cwd: "/".into(),
                command: "$HOME/.twanagent/bin/twanagent-server --serve --data \"$HOME/.twanagent\" >/dev/null 2>&1 &".into(),
                timeout_secs: 8,
            },
        );
        Ok(())
    })
    .await
}

fn tunnel_alive(tunnel: &LiveTunnel) -> bool {
    tunnel
        .child
        .lock()
        .ok()
        .and_then(|mut slot| {
            slot.as_mut().and_then(|child| match child.try_wait() {
                Ok(None) => Some(true),
                _ => Some(false),
            })
        })
        .unwrap_or(false)
}

pub(crate) fn drop_live_tunnel(machine_id: &str) {
    let tunnel = live_tunnels()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(machine_id));
    let Some(tunnel) = tunnel else {
        return;
    };
    let mut slot = match tunnel.child.lock() {
        Ok(slot) => slot,
        Err(_) => return,
    };
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Stop the process holding the live port and start the binary on disk.
/// An update does not do this by itself. The old process keeps the socket.
pub(crate) fn restart_resident(
    pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
) -> Result<()> {
    drop_live_tunnel(&machine.id);
    let command = format!(
        "pidfile=\"$HOME/.twanagent/serve.pid\"; \
if [ -f \"$pidfile\" ]; then kill \"$(cat \"$pidfile\")\" 2>/dev/null || true; fi; \
pids=$(lsof -nP -tiTCP:{port} -sTCP:LISTEN 2>/dev/null || true); \
if [ -n \"$pids\" ]; then kill $pids 2>/dev/null || true; fi; \
sleep 0.2; \
\"$HOME/.twanagent/bin/twanagent-server\" --serve --data \"$HOME/.twanagent\" >/dev/null 2>&1 &",
        port = twanagent_service::LIVE_PORT,
    );
    let _ = pool.exec(
        machine,
        secret,
        &crate::remote::ssh::ExecRequest {
            cwd: "/".into(),
            command,
            timeout_secs: 8,
        },
    );
    Ok(())
}

pub(crate) async fn open_live_tunnel(machine: &crate::remote::config::Machine) -> Result<u16> {
    if let Ok(mut map) = live_tunnels().lock() {
        if let Some(existing) = map.get(&machine.id) {
            if tunnel_alive(existing) {
                return Ok(existing.port);
            }
        }
        map.remove(&machine.id);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|err| Error::Other(format!("could not open a local port: {err}")))?;
    let port = listener
        .local_addr()
        .map_err(|err| Error::Other(err.to_string()))?
        .port();
    drop(listener);
    let user = crate::remote::config::validate_user(&machine.user)?;
    let host = crate::remote::config::validate_host(&machine.host)?;
    let (ssh_user, ssh_host) = crate::remote::config::ssh_login(&user, &host);
    let known = crate::remote::ssh::ensure_openssh_known_hosts(&crate::state::app_data_dir())?;
    let mut command = std::process::Command::new("ssh");
    command.hide_console_window();
    command
        .arg("-N")
        .arg("-L")
        .arg(format!("{port}:127.0.0.1:{}", twanagent_service::LIVE_PORT))
        .arg("-p")
        .arg(machine.port.to_string())
        .args(crate::remote::ssh::strict_host_key_args(&known))
        .arg("-o")
        .arg("ExitOnForwardFailure=yes")
        .arg("-o")
        .arg("ConnectTimeout=8")
        .arg("--")
        .arg(format!("{ssh_user}@{ssh_host}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let child = command
        .spawn()
        .map_err(|err| Error::Other(format!("could not open the live tunnel: {err}")))?;
    let tunnel = Arc::new(LiveTunnel {
        port,
        child: std::sync::Mutex::new(Some(child)),
    });
    if let Ok(mut map) = live_tunnels().lock() {
        map.insert(machine.id.clone(), tunnel);
    }
    wait_for_port(port).await?;
    Ok(port)
}

async fn wait_for_port(port: u16) -> Result<()> {
    let started = std::time::Instant::now();
    loop {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            return Ok(());
        }
        if started.elapsed() > std::time::Duration::from_secs(8) {
            return Err(Error::Other("the live tunnel did not open".into()));
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn live_listen(
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    conversation_id: &str,
) -> crate::remote::socket::Listen {
    let _ = pool;
    crate::remote::socket::listen(
        &crate::remote::socket::Target {
            machine: machine.clone(),
            secret: secret.map(str::to_string),
            token: token.to_string(),
        },
        conversation_id,
    )
}

async fn read_live_socket(
    app: &AppHandle,
    stream_id: &str,
    incoming: crate::remote::socket::Listen,
    conversation_id: &str,
    token: &str,
    stop: &AtomicBool,
    cache_dir: &std::path::Path,
    cache_workspace: &str,
) -> Result<()> {
    let hello = twanagent_service::subscribe_text_with(conversation_id, token);
    emit_live_socket(app, stream_id, conversation_id, 0, "out", &hello);
    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let pushed = match incoming.recv_timeout(std::time::Duration::from_millis(200)) {
            Ok(pushed) => pushed,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(Error::Other("the live socket closed".into()));
            }
        };
        let text = pushed.text;
        let port = pushed.port;
        emit_live_socket(app, stream_id, conversation_id, port, "in", text.as_str());
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text.as_str()) else {
            continue;
        };
        let kind = value
            .get("type")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        let epoch = value
            .get("epoch")
            .and_then(|item| item.as_u64())
            .unwrap_or(0);
        match kind {
            "delta" => emit_hosted_epoch(
                app,
                stream_id,
                "delta",
                value
                    .get("text")
                    .and_then(|item| item.as_str())
                    .map(str::to_string),
                None,
                epoch,
            ),
            "status" => emit_hosted_epoch(
                app,
                stream_id,
                "status",
                value
                    .get("text")
                    .and_then(|item| item.as_str())
                    .map(str::to_string),
                None,
                epoch,
            ),
            "resume" => {
                let started_at = value
                    .get("started_at")
                    .and_then(|item| item.as_u64())
                    .unwrap_or(0);
                let status = value
                    .get("status")
                    .and_then(|item| item.as_str())
                    .unwrap_or("")
                    .to_string();
                let text = value
                    .get("text")
                    .and_then(|item| item.as_str())
                    .unwrap_or("")
                    .to_string();
                emit_hosted_epoch(
                    app,
                    stream_id,
                    "resume",
                    Some(status),
                    Some(serde_json::json!({
                        "started_at": started_at,
                        "stream": text,
                    })),
                    epoch,
                );
            }
            "error" => {
                emit_hosted_epoch(
                    app,
                    stream_id,
                    "error",
                    value
                        .get("message")
                        .and_then(|item| item.as_str())
                        .map(str::to_string),
                    None,
                    epoch,
                );
                note_watched_task(app, cache_dir, conversation_id, &None, true);
            }
            "shell_approval" => {
                let command = value
                    .get("command")
                    .and_then(|item| item.as_str())
                    .unwrap_or("")
                    .to_string();
                emit_hosted_epoch(app, stream_id, "shell_approval", Some(command), None, epoch);
            }
            "start_task" => {
                emit_hosted_epoch(app, stream_id, kind, None, Some(value.clone()), epoch);
                let title = text_field(&value, "title");
                let prompt = text_field(&value, "prompt");
                let project = text_field(&value, "project");
                let nonce = value
                    .get("nonce")
                    .and_then(|item| item.as_u64())
                    .unwrap_or(0);
                let bot_id = conversation_id.to_string();
                let app = app.clone();
                let data_dir = cache_dir.to_path_buf();
                std::thread::spawn(move || {
                    answer_remote_start_task(app, data_dir, bot_id, nonce, title, prompt, project);
                });
            }
            "task_started" => {
                emit_hosted_epoch(app, stream_id, kind, None, Some(value.clone()), epoch);
            }
            "done" => {
                let conversation = value.get("conversation").cloned();
                if let Some(saved) = conversation.as_ref().filter(|row| !row.is_null()) {
                    remember_hosted_value(cache_dir, cache_workspace, saved);
                }
                emit_hosted_epoch(app, stream_id, "done", None, conversation.clone(), epoch);
                emit_hosted_epoch(app, stream_id, "idle", None, None, epoch);
                note_watched_task(app, cache_dir, conversation_id, &conversation, false);
            }
            _ => {}
        }
    }
    Ok(())
}

fn text_field(value: &serde_json::Value, key: &str) -> String {
    value
        .get(key)
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string()
}

fn task_failed(conversation: &serde_json::Value) -> bool {
    let Some(messages) = conversation
        .get("messages")
        .and_then(|item| item.as_array())
    else {
        return true;
    };
    messages.iter().rev().any(|message| {
        message.get("role").and_then(|role| role.as_str()) == Some("assistant")
            && (message.get("error").and_then(|flag| flag.as_bool()) == Some(true)
                || message
                    .get("content")
                    .and_then(|text| text.as_str())
                    .is_some_and(|text| text.starts_with("Couldn't")))
    })
}

fn task_parents() -> &'static Mutex<std::collections::HashMap<String, String>> {
    static PARENTS: OnceLock<Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    PARENTS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn take_task_parent(task_id: &str) -> Option<String> {
    task_parents()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(task_id))
}

fn note_watched_task(
    app: &AppHandle,
    data_dir: &std::path::Path,
    task_id: &str,
    conversation: &Option<serde_json::Value>,
    failed: bool,
) {
    let Some(bot_id) = take_task_parent(task_id) else {
        return;
    };
    let Some(job) = hosted_job(task_id) else {
        return;
    };
    let status = if failed || conversation.as_ref().is_some_and(task_failed) {
        "failed"
    } else {
        "done"
    };
    crate::dev::bot_home::note_task(app, data_dir, &job.pool, &bot_id, task_id, status);
}

fn bot_settings(job: &HostedJob, id: &str) -> (String, String, String, Option<u64>) {
    let frame = ClientFrame::GetBot { id: id.into() };
    let Ok(ServerFrame::Bot(record)) = exec_oneshot(
        &job.pool,
        &job.machine,
        job.secret.as_deref(),
        &job.token,
        "",
        &frame,
        30,
    ) else {
        return (String::new(), String::new(), "ask".into(), None);
    };
    let permission = if record.permission.trim().is_empty() {
        "ask".into()
    } else {
        record.permission
    };
    (
        record.model,
        record.effort,
        permission,
        record.context_window,
    )
}

fn answer_remote_start_task(
    app: AppHandle,
    data_dir: std::path::PathBuf,
    bot_id: String,
    nonce: u64,
    title: String,
    prompt: String,
    project: String,
) {
    let Some(job) = hosted_job(&bot_id) else {
        return;
    };
    let (model, effort, permission, window) = bot_settings(&job, &bot_id);
    let answer = crate::dev::bot_home::begin_project_turn(
        &app,
        &data_dir,
        &job.pool,
        &bot_id,
        &title,
        &prompt,
        &project,
        &model,
        &effort,
        &permission,
        window,
    );
    let frame = ClientFrame::StartTaskResult {
        id: bot_id,
        nonce,
        ok: answer.ok,
        conversation_id: answer.conversation_id,
        title: answer.title,
        error: answer.error,
    };
    let _ = feed_resident(
        &job.pool,
        &job.machine,
        job.secret.as_deref(),
        &job.token,
        "",
        &frame,
    );
}

/// Send a prompt to the bot's server and follow that bot id.
pub(crate) fn submit_bot_prompt(
    app: &AppHandle,
    data_dir: &std::path::Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    home: &str,
    id: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
    catalog: Vec<twanagent_service::bots::CatalogProject>,
) -> Result<()> {
    let conn = crate::appdb::open(data_dir)?;
    let server = crate::remote::agent_server::list_servers(&conn, |_| false)?
        .into_iter()
        .find(|row| row.id == home)
        .ok_or_else(|| Error::Other("that server is offline or not paired".into()))?;
    let machine = machine_for_bot(&conn, &server)?;
    let token = server_token(&conn, &server.id)?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let frame = ClientFrame::SubmitBotPrompt {
        id: id.into(),
        prompt: prompt.into(),
        model: model.into(),
        effort: effort.into(),
        permission: if permission.trim().is_empty() {
            "ask".into()
        } else {
            permission.trim().into()
        },
        context_window,
        catalog,
    };
    remember_hosted_job(
        id,
        HostedJob {
            pool: pool.clone(),
            machine: machine.clone(),
            secret: secret.clone(),
            token: token.clone(),
            remote_path: String::new(),
        },
    );
    if !chat_already_joined(id) {
        let stop = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = hosted_follows().lock() {
            map.insert(
                id.to_string(),
                FollowSlot {
                    stream_id: id.to_string(),
                    stop: stop.clone(),
                },
            );
        }
        let app = app.clone();
        let chat_id = id.to_string();
        let cache_dir = data_dir.to_path_buf();
        let watch_token = token.clone();
        let incoming = live_listen(pool, &machine, secret.as_deref(), &watch_token, &chat_id);
        tauri::async_runtime::spawn(async move {
            if let Err(err) = read_live_socket(
                &app,
                &chat_id,
                incoming,
                &chat_id,
                &watch_token,
                &stop,
                &cache_dir,
                "",
            )
            .await
            {
                emit_hosted(&app, &chat_id, "error", Some(err.to_string()), None);
            }
            emit_hosted(&app, &chat_id, "idle", None, None);
        });
    }
    feed_resident(pool, &machine, secret.as_deref(), &token, "", &frame)
}

/// Follow a task this app just started on a server, and tell its bot when the task ends.
pub(crate) fn follow_started_task(
    app: &AppHandle,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: &str,
    remote_path: &str,
    task_id: &str,
    bot_id: &str,
    data_dir: &std::path::Path,
) {
    if let Ok(mut map) = task_parents().lock() {
        map.insert(task_id.to_string(), bot_id.to_string());
    }
    remember_hosted_job(
        task_id,
        HostedJob {
            pool: pool.clone(),
            machine: machine.clone(),
            secret: secret.map(str::to_string),
            token: token.to_string(),
            remote_path: remote_path.to_string(),
        },
    );
    if chat_already_joined(task_id) {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = hosted_follows().lock() {
        map.insert(
            task_id.to_string(),
            FollowSlot {
                stream_id: task_id.to_string(),
                stop: stop.clone(),
            },
        );
    }
    let app = app.clone();
    let pool = pool.clone();
    let machine = machine.clone();
    let secret = secret.map(str::to_string);
    let token = token.to_string();
    let chat_id = task_id.to_string();
    let cache_dir = data_dir.to_path_buf();
    tauri::async_runtime::spawn(async move {
        let mut attempt = 0u32;
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let incoming = live_listen(&pool, &machine, secret.as_deref(), &token, &chat_id);
            let _ = read_live_socket(
                &app, &chat_id, incoming, &chat_id, &token, &stop, &cache_dir, "",
            )
            .await;
            if !task_parent_waiting(&chat_id) || stop.load(Ordering::Relaxed) {
                break;
            }
            if !task_follow_retries(attempt) {
                note_watched_task(&app, &cache_dir, &chat_id, &None, true);
                break;
            }
            attempt += 1;
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
        if let Ok(mut map) = hosted_follows().lock() {
            if map
                .get(&chat_id)
                .is_some_and(|slot| slot.stream_id == chat_id)
            {
                map.remove(&chat_id);
            }
        }
    });
}

const TASK_FOLLOW_TRIES: u32 = 5;

/// A lost socket is tried again. The last miss writes the failed note.
fn task_follow_retries(attempt: u32) -> bool {
    attempt + 1 < TASK_FOLLOW_TRIES
}

fn task_parent_waiting(task_id: &str) -> bool {
    task_parents()
        .lock()
        .ok()
        .is_some_and(|map| map.contains_key(task_id))
}

/// The user's answer to a shell prompt the resident server is waiting on.
#[tauri::command(rename_all = "snake_case")]
pub fn dev_hosted_shell_answer(conversation_id: String, allow: bool) -> Result<()> {
    let Some(job) = hosted_job(&conversation_id) else {
        return Err(Error::Other("that chat is not waiting on a command".into()));
    };
    let frame = ClientFrame::ShellAnswer {
        id: conversation_id,
        allow,
    };
    feed_resident(
        &job.pool,
        &job.machine,
        job.secret.as_deref(),
        &job.token,
        &job.remote_path,
        &frame,
    )
}

#[tauri::command(rename_all = "snake_case")]
pub fn dev_hosted_unfollow(stream_id: String) {
    if let Ok(mut map) = hosted_follows().lock() {
        let found = map
            .iter()
            .find(|(_, slot)| slot.stream_id == stream_id)
            .map(|(id, _)| id.clone());
        if let Some(id) = found {
            if let Some(slot) = map.remove(&id) {
                slot.stop.store(true, Ordering::Relaxed);
            }
        }
    }
}

fn summary_from_hosted(
    row: &twanagent_service::ConversationSummary,
) -> crate::dev::ConversationSummary {
    crate::dev::ConversationSummary {
        id: row.id.clone(),
        title: row.title.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        kind: if row.kind.is_empty() {
            "chat".into()
        } else {
            row.kind.clone()
        },
        journey_id: row.journey_id.clone(),
        sort_order: row.sort_order,
        effort: row.effort.clone(),
        model: row.model.clone(),
        models_used: row.models_used.clone(),
        context_window: row.context_window,
        permission: row.permission.clone(),
        archived: row.archived,
        preview: String::new(),
        instructions: row.instructions.clone(),
        parent_id: row.parent_id.clone(),
    }
}

fn conversation_from_hosted(row: &twanagent_service::Conversation) -> crate::dev::Conversation {
    crate::dev::Conversation {
        id: row.id.clone(),
        title: row.title.clone(),
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        kind: if row.kind.is_empty() {
            "chat".into()
        } else {
            row.kind.clone()
        },
        messages: row.messages.clone(),
        context_usage: row
            .context_usage
            .as_ref()
            .and_then(|value| serde_json::from_value(value.clone()).ok()),
        compaction: row
            .compaction
            .as_ref()
            .and_then(|value| serde_json::from_value(value.clone()).ok()),
        journey_id: row.journey_id.clone(),
        sort_order: row.sort_order,
        effort: row.effort.clone(),
        model: row.model.clone(),
        models_used: row.models_used.clone(),
        context_window: row.context_window,
        permission: row.permission.clone(),
        archived: row.archived,
        instructions: row.instructions.clone(),
        parent_id: row.parent_id.clone(),
    }
}

fn remember_hosted_value(data_dir: &std::path::Path, workspace: &str, value: &serde_json::Value) {
    let Ok(row) = serde_json::from_value::<twanagent_service::Conversation>(value.clone()) else {
        return;
    };
    remember_hosted_conversation(data_dir, workspace, &row);
}

/// Remember the server's chat list so the next launch paints it before SSH answers.
fn remember_hosted_list(
    data_dir: &std::path::Path,
    workspace: &str,
    rows: &[twanagent_service::ConversationSummary],
) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let previous = crate::appdb::sidebar_for(&conn, workspace).unwrap_or_default();
    let mut summaries: Vec<_> = rows.iter().map(summary_from_hosted).collect();
    // An older server omits the provider list. Keep the one this machine already saved.
    for summary in &mut summaries {
        if !summary.models_used.is_empty() {
            continue;
        }
        if let Some(kept) = previous.0.iter().find(|row| row.id == summary.id) {
            if !kept.models_used.is_empty() {
                summary.models_used = kept.models_used.clone();
            }
        }
    }
    let journeys = previous.1;
    let _ = crate::appdb::replace_sidebar_source(&conn, workspace, &summaries, &journeys, true);
}

fn remember_hosted_conversation(
    data_dir: &std::path::Path,
    workspace: &str,
    row: &twanagent_service::Conversation,
) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let _ = crate::appdb::save_sidebar_transcript(&conn, workspace, &conversation_from_hosted(row));
}

/// The last server list. Transcript bodies are read one chat at a time.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_hosted_sidebar_cached(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<(
    Vec<crate::dev::ConversationSummary>,
    Vec<crate::dev::Journey>,
)> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || {
        let conn = crate::appdb::open(&data_dir)?;
        if !crate::appdb::sidebar_is_cloud(&conn, &workspace)? {
            return Ok((Vec::new(), Vec::new()));
        }
        let (rows, journeys) = crate::appdb::sidebar_for(&conn, &workspace)?;
        let rows: Vec<_> = rows
            .into_iter()
            .filter(|row| {
                let title = row.title.trim();
                !(title.is_empty() || title == "New chat")
            })
            .collect();
        Ok((rows, journeys))
    })
    .await
}

/// Copy each hosted project's usage log into the local usage database.
/// Only a project still in the sidebar is contacted. A remote row left behind
/// after that project was removed is not. The cursor is the last server row id
/// already copied, so a second sync only fetches what is new.
/// A machine with no paired server is skipped quietly. A server that is offline,
/// or an older server that has no usage log, is skipped.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_usage_sync(state: State<'_, AppState>) -> Result<usize> {
    let data_dir = state.data_dir.clone();
    let conn = crate::appdb::open(&data_dir)?;
    let projects = crate::remote::config::list_remote_projects(&conn)?;
    let saved = saved_project_mounts(&conn)?;
    drop(conn);
    let mut added = 0usize;
    for project in remote_projects_to_sync(projects, &saved) {
        match sync_one_project(&state, &data_dir, &project).await {
            Ok(count) => added += count,
            Err(err) => eprintln!("usage sync skipped {}: {err}", project.name),
        }
    }
    Ok(added)
}

fn saved_project_mounts(conn: &rusqlite::Connection) -> Result<std::collections::HashSet<String>> {
    Ok(crate::appdb::list_projects(conn)?
        .into_iter()
        .map(|row| crate::appdb::project_key_public(&row.path))
        .collect())
}

/// A remote row stays after the project leaves the sidebar. Usage sync must not
/// keep asking those machines, or a removed project prints "server is not paired"
/// on every usage open.
fn remote_projects_to_sync(
    projects: Vec<crate::remote::config::RemoteProject>,
    saved: &std::collections::HashSet<String>,
) -> Vec<crate::remote::config::RemoteProject> {
    projects
        .into_iter()
        .filter(|project| saved.contains(&crate::appdb::project_key_public(&project.mount_path)))
        .collect()
}

async fn sync_one_project(
    state: &State<'_, AppState>,
    data_dir: &std::path::Path,
    project: &crate::remote::config::RemoteProject,
) -> Result<usize> {
    let conn = crate::appdb::open(data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    // An SSH project, or an old machine whose agent server was removed, has nothing to copy.
    // That is not a failure. Logging it repeats for every usage open.
    let Some(server) =
        crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
    else {
        return Ok(0);
    };
    if !server.paired {
        return Ok(0);
    }
    let token = server_token(&conn, &server.id)?;
    let key = crate::appdb::project_key_public(&project.mount_path);
    let since_id = crate::appdb::get_setting(&conn, &usage_cursor_key(&key))?
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    drop(conn);
    let frame = ClientFrame::UsageSince { since_id };
    // A live session does not need the password again. Reading it asks the keychain.
    let secret = if state.ssh_pool.is_alive(&machine.id) {
        None
    } else {
        machine
            .secret_account
            .as_deref()
            .and_then(crate::secrets::get_ssh_secret)
    };
    let mount = project.mount_path.clone();
    let remote_path = project.remote_path.clone();
    let name = project.name.clone();
    let data = data_dir.to_path_buf();
    crate::state::run_blocking(move || {
        let frame = crate::remote::socket::call(
            &crate::remote::socket::Target {
                machine,
                secret,
                token,
            },
            &remote_path,
            &frame,
            std::time::Duration::from_secs(60),
        )
        .map_err(|err| Error::Other(format!("could not read the usage log for {name}: {err}")))?;
        let rows = match frame {
            ServerFrame::Usage { rows } => rows,
            ServerFrame::Error { message } => return Err(Error::Other(message)),
            _ => return Ok(0),
        };
        let cursor = rows.iter().map(|row| row.id).max().unwrap_or(since_id);
        let synced: Vec<crate::usage::SyncedUsage> = rows
            .iter()
            .map(|row| crate::usage::SyncedUsage {
                source: format!("server:{key}:{}", row.id),
                recorded_at: row.recorded_at.clone(),
                workspace_path: mount.clone(),
                workspace_name: name.clone(),
                conversation_id: row.conversation_id.clone(),
                conversation_title: row.conversation_title.clone(),
                model: row.model.clone(),
                prompt_tokens: row.prompt_tokens,
                completion_tokens: row.completion_tokens,
                cache_read_tokens: row.cache_read_tokens,
            })
            .collect();
        let added = crate::usage::merge_synced(&data, &synced)?;
        if cursor > since_id {
            let conn = crate::appdb::open(&data)?;
            crate::appdb::set_setting(&conn, &usage_cursor_key(&key), &cursor.to_string())?;
        }
        Ok(added)
    })
    .await
}

fn usage_cursor_key(project_key: &str) -> String {
    format!("usage-sync:{project_key}")
}

/// The last transcript saved for one cloud chat. Null until that chat has been opened here.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_hosted_conversation_cached(
    state: State<'_, AppState>,
    workspace: String,
    id: String,
) -> Result<Option<crate::dev::Conversation>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || {
        let conn = crate::appdb::open(&data_dir)?;
        crate::appdb::sidebar_transcript(&conn, &workspace, &id)
    })
    .await
}

/// List, load, save, and delete chats on the paired server. The local mount is not the store.
/// A list or a loaded chat is also written into the app database, marked as a cloud copy.
#[tauri::command(rename_all = "snake_case")]
pub async fn dev_hosted_call(
    state: State<'_, AppState>,
    workspace: String,
    frame_json: String,
) -> Result<String> {
    let root = state.require_workspace(&workspace)?;
    let project = crate::remote::project_for_workspace(&state, &root)?
        .ok_or_else(|| Error::Other("this project is not on a server".into()))?;
    let conn = crate::appdb::open(&state.data_dir)?;
    let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let server =
        crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
            .ok_or_else(|| Error::Other("Pair this server before opening its chats.".into()))?;
    if !server.paired {
        return Err(Error::Other(
            "Pair this server before opening its chats.".into(),
        ));
    }
    let token = server_token(&conn, &server.id)?;
    let value: serde_json::Value =
        serde_json::from_str(&frame_json).map_err(|err| Error::Other(err.to_string()))?;
    let frame: ClientFrame =
        serde_json::from_value(value).map_err(|err| Error::Other(err.to_string()))?;
    let bytes = resident_bytes(&project.remote_path, &frame, &token)
        .map_err(|err| Error::Other(err.to_string()))?;
    let _ = encode_frame::<ClientFrame>;
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
    let command = hosted_command(&encoded);
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let pool = state.ssh_pool.clone();
    let host = machine.host.clone();
    let data_dir = state.data_dir.clone();
    let remember_workspace = workspace.clone();
    crate::state::run_blocking(move || {
        let result = pool.exec(
            &machine,
            secret.as_deref(),
            &crate::remote::ssh::ExecRequest {
                cwd: "/".into(),
                command,
                timeout_secs: 60,
            },
        )?;
        if result.timed_out {
            return Err(Error::Other(format!("timed out talking to {host}")));
        }
        if result.exit_code.is_some_and(|code| code != 0) && result.stdout_bytes.len() < 4 {
            let detail = result.stderr.trim();
            return Err(Error::Other(if detail.is_empty() {
                format!("the server on {host} did not answer")
            } else {
                detail.to_string()
            }));
        }
        let (frame, _) = decode_server_reply(&result.stdout_bytes, &result.stderr)?;
        match frame {
            ServerFrame::Error { message } => Err(Error::Other(message)),
            ServerFrame::Conversations { rows } => {
                remember_hosted_list(&data_dir, &remember_workspace, &rows);
                serde_json::to_string(&serde_json::json!({ "rows": rows })).map_err(Error::from)
            }
            ServerFrame::Conversation(conversation) | ServerFrame::Done { conversation } => {
                remember_hosted_conversation(&data_dir, &remember_workspace, &conversation);
                serde_json::to_string(&conversation).map_err(Error::from)
            }
            other => serde_json::to_string(&other).map_err(Error::from),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remote_project(name: &str, mount: &str) -> crate::remote::config::RemoteProject {
        crate::remote::config::RemoteProject {
            id: name.into(),
            machine_id: "machine".into(),
            name: name.into(),
            remote_path: format!("/srv/{name}"),
            mount_path: mount.into(),
            created_at: "2026-10-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn usage_sync_skips_projects_removed_from_the_sidebar() {
        let kept = remote_project("Hello-world", "/mounts/hello");
        let gone = remote_project("Cloud-test-2", "/mounts/old");
        let mut saved = std::collections::HashSet::new();
        saved.insert(crate::appdb::project_key_public("/mounts/hello/"));
        let synced = remote_projects_to_sync(vec![kept, gone], &saved);
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].name, "Hello-world");
    }

    #[test]
    fn a_saved_server_token_is_used_without_the_keychain() {
        let saved = "s".repeat(32);
        let keychain = "k".repeat(32);
        assert_eq!(
            server_token_from(Some(&saved), Some(&keychain)).as_deref(),
            Some(keychain.as_str())
        );
        assert_eq!(
            server_token_from(Some(&saved), None).as_deref(),
            Some(saved.as_str())
        );
        assert_eq!(
            server_token_from(Some(" short "), Some(&keychain)).as_deref(),
            Some(keychain.as_str())
        );
        assert_eq!(server_token_from(None, Some("short")), None);
        assert_eq!(server_token_from(Some("  "), None), None);
    }

    #[test]
    fn a_copy_banner_is_not_reported_as_a_short_frame() {
        let err = decode_server_reply(b"installed\n", "")
            .unwrap_err()
            .to_string();
        assert!(!err.contains("frame header"));
        assert!(err.contains("not a frame"));
        let detail = decode_server_reply(b"", "the program is missing")
            .unwrap_err()
            .to_string();
        assert_eq!(detail, "the program is missing");
        let frame = encode_frame(&ServerFrame::Ok).unwrap();
        assert!(matches!(
            decode_server_reply(&frame, "").unwrap().0,
            ServerFrame::Ok
        ));
    }

    #[test]
    fn a_binary_reply_keeps_bytes_the_string_form_drops() {
        // A length byte of 0x80 is valid in the frame header and illegal in UTF-8.
        // Turning the reply into a string replaces it, so the body no longer matches.
        let body = br#"{"type":"ok"}"#;
        let mut raw = (body.len() as u32).to_be_bytes().to_vec();
        raw[1] = 0x80;
        raw[3] = body.len() as u8;
        let claimed = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
        raw.resize(4 + claimed, b' ');
        raw[4..4 + body.len()].copy_from_slice(body);
        let text = String::from_utf8_lossy(&raw);
        assert!(text.contains('\u{FFFD}'));
        assert!(decode_frame::<ServerFrame>(text.as_bytes()).is_err());
        let (frame, _): (ServerFrame, usize) = decode_frame(&raw).unwrap();
        assert!(matches!(frame, ServerFrame::Ok));
    }

    #[test]
    fn a_hosted_send_is_only_the_prompt() {
        let frame = prompt_frame(&HostedTurn {
            conversation_id: "c1".into(),
            prompt: "read the note".into(),
            model: "grok-4".into(),
            effort: "low".into(),
            permission: "ask".into(),
            context_window: None,
            service_tier: String::new(),
            models_used: Vec::new(),
        })
        .unwrap();
        let bytes = twanagent_service::encode_frame(&frame).unwrap();
        let text = String::from_utf8(bytes[4..].to_vec()).unwrap();
        assert!(text.contains("read the note"));
        assert!(!text.contains("read_file"));
        assert!(!text.contains("run_command"));
    }

    #[test]
    fn a_lost_task_follow_retries_before_the_failed_note() {
        assert!(task_follow_retries(0));
        assert!(task_follow_retries(TASK_FOLLOW_TRIES - 2));
        assert!(!task_follow_retries(TASK_FOLLOW_TRIES - 1));
    }
}
