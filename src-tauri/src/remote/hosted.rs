//! A hosted project keeps files and conversations on the server.
//! The GUI sends a prompt. It does not run tools for that turn.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::error::{Error, Result};
use crate::process::WindowlessCommand;
use crate::state::AppState;
use crate::workspace::local_turn::captains::{cached_captain, mark_captain, mark_captains};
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
    crate::model_providers::custom::check_server_route(&turn.model)?;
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
        crate::workspace::types::DevLiveSocketEvent {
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
        crate::workspace::types::DevChatEvent {
            stream_id: stream_id.to_string(),
            kind: kind.to_string(),
            text,
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            content_blocks: None,
            conversation,
            epoch,
        },
    );
}

/// A paired cloud project runs the turn on that machine. The GUI only sends the prompt.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_turn(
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
    stream: Option<bool>,
) -> Result<bool> {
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
    if stream == Some(true) {
        let place = place_for(&state, &workspace, &project, &server.id, &machine, &secret, &token);
        let probe = place.target.clone();
        if crate::state::run_blocking(move || Ok(super::turn_feed::supported(&probe))).await? {
            super::turn_feed::follow(app, place, stream_id, chat_id, Some(frame));
            return Ok(true);
        }
    }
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
    let feed_home = workspace.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        crate::workspace::local_turn::captains::introduce_before_turn(
            &feed_app.state::<AppState>(),
            &feed_home,
            &frame_conversation(&frame_for_feed),
        );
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
    Ok(false)
}

fn place_for(
    state: &AppState,
    workspace: &str,
    project: &crate::remote::RemoteProject,
    server: &str,
    machine: &crate::remote::config::Machine,
    secret: &Option<String>,
    token: &str,
) -> super::turn_feed::Place {
    super::turn_feed::Place {
        data_dir: state.data_dir.clone(),
        workspace: workspace.to_string(),
        scope: super::conv_cache::Scope {
            server: server.to_string(),
            machine: machine.id.clone(),
            project: project.remote_path.clone(),
            mount: project.mount_path.clone(),
        },
        target: crate::remote::socket::Target {
            machine: machine.clone(),
            secret: secret.clone(),
            token: token.to_string(),
        },
    }
}

/// Discover and follow server turns. `supported: false` tells the window to use the older follow.
/// `op` is `watch` (list running turns and hear of new ones), `attach`, or `detach`.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_stream(
    app: AppHandle,
    op: String,
    stream_id: String,
    workspace: Option<String>,
    conversation_id: Option<String>,
) -> Result<serde_json::Value> {
    use super::turn_feed;
    if op == "detach" {
        turn_feed::stop(&stream_id);
        turn_feed::unwatch(&stream_id);
        return Ok(serde_json::json!({ "supported": true }));
    }
    if op == "cancel" {
        return crate::state::run_blocking(move || {
            if let Some(chat) = turn_feed::cancel(&stream_id) {
                hosted_cancel(app, chat);
            }
            Ok(serde_json::json!({ "supported": true }))
        })
        .await;
    }
    let workspace = workspace.unwrap_or_default();
    let handle = app.clone();
    crate::state::run_with_state(app, move |state| {
        let conn = crate::appdb::open(&state.data_dir)?;
        let project = crate::remote::config::remote_project_by_mount(&conn, std::path::Path::new(&workspace))?
            .ok_or_else(|| Error::Other("this project is not on a server".into()))?;
        let machine = crate::remote::config::machine_by_id(&conn, &project.machine_id)?
            .ok_or_else(|| Error::NotFound("machine not found".into()))?;
        let server = crate::remote::agent_server::server_by_host(&conn, &machine.host, machine.port)?
            .filter(|server| server.paired)
            .ok_or_else(|| Error::Other("Pair this server before opening its chats.".into()))?;
        let token = server_token(&conn, &server.id)?;
        drop(conn);
        let secret = machine.secret_account.as_deref().and_then(crate::secrets::get_ssh_secret);
        let place = place_for(state, &workspace, &project, &server.id, &machine, &secret, &token);
        match super::sync_link::supports(
            &place.target,
            twanagent_service::turn_stream::FEATURE_STREAM,
            std::time::Duration::from_secs(15),
        ) {
            Some(true) => {}
            Some(false) => return Ok(serde_json::json!({ "supported": false })),
            None => return Err(Error::Other("the server did not answer".into())),
        }
        if op == "watch" {
            let turns = turn_feed::watch(handle, place, stream_id)?;
            return Ok(serde_json::json!({ "supported": true, "turns": turns }));
        }
        let chat = conversation_id.unwrap_or_default().trim().to_string();
        if chat.is_empty() {
            return Err(Error::Other("conversation id is empty".into()));
        }
        // Stop and approvals reach the server after a relaunch too.
        remember_hosted_job(
            &chat,
            HostedJob {
                pool: state.ssh_pool.clone(),
                machine,
                secret,
                token,
                remote_path: project.remote_path,
            },
        );
        turn_feed::follow(handle, place, stream_id, chat, None);
        Ok(serde_json::json!({ "supported": true }))
    })
    .await
}

/// The window may trust this copy over an older one it painted.
fn synced_text(row: &crate::workspace::Conversation) -> Result<String> {
    let mut out = serde_json::to_string(row)?;
    // A conversation always serializes as an object with fields.
    out.pop();
    out.push_str(",\"synced\":true}");
    Ok(out)
}

/// The bounded cache now holds this chat. Captains keep their older copy for moves.
pub(crate) fn after_sync(
    data_dir: &std::path::Path,
    scope: &super::conv_cache::Scope,
    row: &twanagent_service::Conversation,
) {
    if row.kind == "captain" {
        keep_legacy_copy(data_dir, &scope.mount, row, false);
    } else if let Ok(conn) = crate::appdb::open(data_dir) {
        super::conv_cache::drop_legacy_row(&conn, scope, &row.id);
    }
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
    let token = read_server_token(conn, server_id)?;
    super::conv_cache::note_secret(&token);
    Ok(token)
}

fn read_server_token(conn: &rusqlite::Connection, server_id: &str) -> Result<String> {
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
pub fn hosted_cancel(app: AppHandle, stream_id: String) {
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

/// Follow a machine that moved to another address, including chats that are already open.
pub(crate) fn retarget_machine(
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
    token: Option<&str>,
) {
    let Some(token) = token else {
        drop_live_tunnel(&machine.id);
        return;
    };
    if let Ok(mut map) = hosted_jobs().lock() {
        for job in map.values_mut().filter(|job| job.machine.id == machine.id) {
            job.machine = machine.clone();
            job.secret = secret.map(str::to_string);
            job.token = token.to_string();
        }
    }
    crate::remote::socket::retarget(&crate::remote::socket::Target {
        machine: machine.clone(),
        secret: secret.map(str::to_string),
        token: token.to_string(),
    });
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
    super::conv_cache::note_secret(secret.unwrap_or(""));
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

pub(crate) fn server_token_for(conn: &rusqlite::Connection, server_id: &str) -> Result<String> {
    server_token(conn, server_id)
}

/// Follow a turn that is already running on the server.
/// The window that started the turn already has its own stream. This is for every other window.
/// The socket is on the server's localhost. SSH forwards it here, so nothing is exposed.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_follow(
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
        start_resident(&pool, &machine, secret.as_deref());
        Ok(())
    })
    .await
}

/// `--serve` exits immediately when the socket is already taken, so this is safe to repeat.
pub(crate) fn start_resident(
    pool: &crate::remote::ssh::Pool,
    machine: &crate::remote::config::Machine,
    secret: Option<&str>,
) {
    if let Ok(session) = pool.session(machine, secret) {
        let _ = crate::remote::windows::script_or_ctl(
            session.as_ref(),
            "$HOME/.twanagent/bin/twanagent-server --serve --data \"$HOME/.twanagent\" >/dev/null 2>&1 &",
            8,
            "start",
            serde_json::json!({}),
            crate::remote::windows::START_TIMEOUT,
        );
    }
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
    if let Ok(session) = pool.session(machine, secret) {
        let _ = crate::remote::windows::script_or_ctl(
            session.as_ref(),
            &command,
            8,
            "restart",
            serde_json::json!({}),
            crate::remote::windows::START_TIMEOUT,
        );
    }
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
        .args(crate::remote::ssh::strict_host_key_args(&known, &host, machine.port))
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
            }
            "shell_approval" => {
                let command = value
                    .get("command")
                    .and_then(|item| item.as_str())
                    .unwrap_or("")
                    .to_string();
                emit_hosted_epoch(app, stream_id, "shell_approval", Some(command), None, epoch);
            }
            "done" => {
                let mut conversation = value.get("conversation").cloned();
                if let Some(saved) = conversation.as_mut().filter(|row| !row.is_null()) {
                    remember_hosted_value(cache_dir, cache_workspace, saved);
                    crate::workspace::local_turn::captains::mark_captain_value(cache_dir, saved);
                }
                emit_hosted_epoch(app, stream_id, "done", None, conversation.clone(), epoch);
                emit_hosted_epoch(app, stream_id, "idle", None, None, epoch);
            }
            _ => {}
        }
    }
    Ok(())
}

/// The user's answer to a shell prompt the resident server is waiting on.
#[tauri::command(rename_all = "snake_case")]
pub fn hosted_shell_answer(conversation_id: String, allow: bool) -> Result<()> {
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
pub fn hosted_unfollow(stream_id: String) {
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
) -> crate::workspace::ConversationSummary {
    let mut summary = row.clone();
    if summary.kind.is_empty() {
        summary.kind = "chat".into();
    }
    summary
}

fn conversation_from_hosted(
    row: &twanagent_service::Conversation,
) -> crate::workspace::Conversation {
    let mut conversation = row.clone();
    if conversation.kind.is_empty() {
        conversation.kind = "chat".into();
    }
    conversation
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
    mark_captains(data_dir, workspace, &mut summaries);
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
    keep_legacy_copy(data_dir, workspace, row, true);
}

/// `newer` is false when the same read just filled the bounded cache.
fn keep_legacy_copy(
    data_dir: &std::path::Path,
    workspace: &str,
    row: &twanagent_service::Conversation,
    newer: bool,
) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let mut row = conversation_from_hosted(row);
    mark_captain(data_dir, &mut row);
    super::conv_cache::keep_copy(&conn, workspace, &row, newer);
}

/// The last server list. Transcript bodies are read one chat at a time.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_sidebar_cached(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<(
    Vec<crate::workspace::ConversationSummary>,
    Vec<crate::workspace::Journey>,
)> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || {
        let conn = crate::appdb::open(&data_dir)?;
        if !crate::appdb::sidebar_is_cloud(&conn, &workspace)? {
            return Ok((Vec::new(), Vec::new()));
        }
        let (mut rows, journeys) = crate::appdb::sidebar_for(&conn, &workspace)?;
        mark_captains(&data_dir, &workspace, &mut rows);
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
pub async fn usage_sync(state: State<'_, AppState>) -> Result<usize> {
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

/// `usage_sync` for a paired phone. Only servers already connected are asked, so this
/// never starts a server or reads an SSH secret.
pub fn usage_sync_quietly(data_dir: &std::path::Path) -> Result<usize> {
    let conn = crate::appdb::open(data_dir)?;
    let projects = crate::remote::config::list_remote_projects(&conn)?;
    let saved = saved_project_mounts(&conn)?;
    drop(conn);
    let mut added = 0usize;
    for project in remote_projects_to_sync(projects, &saved) {
        if !crate::remote::socket::is_up(&project.machine_id) {
            continue;
        }
        let key = crate::appdb::project_key_public(&project.mount_path);
        let since_id = {
            let conn = crate::appdb::open(data_dir)?;
            usage_cursor(&conn, &key)?
        };
        let frame = ClientFrame::UsageSince { since_id };
        match crate::remote::socket::call_if_up(&project.machine_id, &project.remote_path, &frame, std::time::Duration::from_secs(15)) {
            Ok(reply) => added += keep_synced(data_dir, &key, since_id, &project.mount_path, &project.name, reply)?,
            Err(err) => eprintln!("usage sync skipped {}: {err}", project.name),
        }
    }
    Ok(added)
}

fn usage_cursor(conn: &rusqlite::Connection, key: &str) -> Result<i64> {
    Ok(crate::appdb::get_setting(conn, &usage_cursor_key(key))?
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0))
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
    let since_id = usage_cursor(&conn, &key)?;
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
        keep_synced(&data, &key, since_id, &mount, &name, frame)
    })
    .await
}

fn keep_synced(data: &std::path::Path, key: &str, since_id: i64, mount: &str, name: &str, frame: ServerFrame) -> Result<usize> {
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
            workspace_path: mount.to_string(),
            workspace_name: name.to_string(),
            conversation_id: row.conversation_id.clone(),
            conversation_title: row.conversation_title.clone(),
            model: row.model.clone(),
            prompt_tokens: row.prompt_tokens,
            completion_tokens: row.completion_tokens,
            cache_read_tokens: row.cache_read_tokens,
        })
        .collect();
    let added = crate::usage::merge_synced(data, &synced)?;
    if cursor > since_id {
        let conn = crate::appdb::open(data)?;
        crate::appdb::set_setting(&conn, &usage_cursor_key(key), &cursor.to_string())?;
    }
    Ok(added)
}

fn usage_cursor_key(project_key: &str) -> String {
    format!("usage-sync:{project_key}")
}

/// The last transcript saved for one cloud chat. Null until that chat has been opened here.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_conversation_cached(
    state: State<'_, AppState>,
    workspace: String,
    id: String,
) -> Result<Option<crate::workspace::Conversation>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || {
        let conn = crate::appdb::open(&data_dir)?;
        let row = match super::conv_cache::for_mount(&conn, &workspace, &id) {
            Some(row) => Some(row),
            None => crate::appdb::sidebar_transcript(&conn, &workspace, &id)?,
        };
        Ok(cached_captain(&data_dir, &id, row))
    })
    .await
}

/// List, load, save, and delete chats on the paired server. The local mount is not the store.
/// A list or a loaded chat is also written into the app database, marked as a cloud copy.
#[tauri::command(rename_all = "snake_case")]
pub async fn hosted_call(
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
    let scope = super::conv_cache::Scope {
        server: server.id.clone(),
        machine: machine.id.clone(),
        project: project.remote_path.clone(),
        mount: project.mount_path.clone(),
    };
    let asked = frame.clone();
    super::conv_cache::note_secret(secret.as_deref().unwrap_or(""));
    crate::state::run_blocking(move || {
        use super::conv_cache::{self, Loaded};
        if let ClientFrame::GetConversation { id } = &asked {
            let target = crate::remote::socket::Target {
                machine: machine.clone(),
                secret: secret.clone(),
                token: token.clone(),
            };
            match conv_cache::load(&data_dir, &scope, &target, id, std::time::Duration::from_secs(60)) {
                Ok(Loaded::Found(row)) => {
                    let mut row = *row;
                    if row.kind.is_empty() {
                        row.kind = "chat".into();
                    }
                    after_sync(&data_dir, &scope, &row);
                    mark_captain(&data_dir, &mut row);
                    return synced_text(&row);
                }
                Ok(Loaded::Missing) => return Err(Error::Other("conversation not found".into())),
                // Older server, or the socket failed. The one-shot call still works.
                Ok(Loaded::Unsupported) | Err(_) => {}
            }
        }
        let session = pool.session(&machine, secret.as_deref())?;
        let result = crate::remote::platform::either(
            session.as_ref(),
            || session.exec_channel(&crate::remote::platform::raw(&command, 60)),
            |made| made.timed_out || crate::remote::platform::succeeded(made) || made.stdout_bytes.len() >= 4,
            |found| crate::remote::windows::call(session.as_ref(), found, &bytes, 60),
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
        if !matches!(frame, ServerFrame::Error { .. }) {
            match (&asked, &frame) {
                (ClientFrame::DeleteConversation { id }, _) => {
                    if let Ok(conn) = crate::appdb::open(&data_dir) {
                        conv_cache::forget(&conn, &scope, id);
                    }
                }
                (ClientFrame::ListConversations, ServerFrame::Conversations { rows }) => {
                    if let Ok(conn) = crate::appdb::open(&data_dir) {
                        conv_cache::retain(&conn, &scope, &rows.iter().map(|row| row.id.as_str()).collect());
                    }
                }
                _ => {}
            }
        }
        match frame {
            ServerFrame::Error { message } => Err(Error::Other(message)),
            ServerFrame::Conversations { mut rows } => {
                remember_hosted_list(&data_dir, &remember_workspace, &rows);
                mark_captains(&data_dir, &remember_workspace, &mut rows);
                serde_json::to_string(&serde_json::json!({ "rows": rows })).map_err(Error::from)
            }
            ServerFrame::Conversation(mut conversation) | ServerFrame::Done { mut conversation } => {
                remember_hosted_conversation(&data_dir, &remember_workspace, &conversation);
                mark_captain(&data_dir, &mut conversation);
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
    fn a_synced_copy_is_marked() {
        let row = serde_json::from_value(serde_json::json!({
            "id": "c", "title": "t", "created_at": "1", "updated_at": "1", "messages": [{ "role": "user" }],
        }))
        .unwrap();
        let mut out: serde_json::Value = serde_json::from_str(&synced_text(&row).unwrap()).unwrap();
        assert_eq!(out.as_object_mut().unwrap().remove("synced"), Some(true.into()));
        assert_eq!(out, serde_json::to_value(&row).unwrap());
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
}
