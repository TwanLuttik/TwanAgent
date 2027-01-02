use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, OnceLock};

use crate::codec::{version_ok, ClientFrame, ServerFrame, PROTOCOL_VERSION};
use crate::error::{Error, Result};
use crate::keys::{provider_keys_from_env, KeyFile};
use crate::tools::LocalWorkspace;
use crate::turn::TurnGate;
use crate::turn::{ScriptedModel, TurnRequest};
use crate::{ProjectService, TurnEvent};

pub(crate) fn handle_frame(
    service: &ProjectService,
    keys: &KeyFile,
    frame: ClientFrame,
    model: Option<&dyn ScriptedModel>,
) -> ServerFrame {
    match frame {
        ClientFrame::Hello { version } => match version_ok(version) {
            Ok(()) => ServerFrame::Hello {
                version: PROTOCOL_VERSION,
            },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::ListConversations => match crate::captain_runtime::server_conversations(service) {
            Ok(rows) => ServerFrame::Conversations { rows },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::GetConversation { id } => match crate::captain_runtime::server_conversation(service, &id) {
            Ok(conversation) => ServerFrame::Conversation(conversation),
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::Follow { id, cursor } => follow_live(service, &id, cursor),
        ClientFrame::SaveConversation(conversation) => {
            match service.save_conversation(&conversation) {
                Ok(()) => ServerFrame::Conversation(conversation),
                Err(err) => ServerFrame::Error {
                    message: err.to_string(),
                },
            }
        }
        ClientFrame::DeleteConversation { id } => match service.delete_conversation(&id) {
            Ok(()) => ServerFrame::Ok,
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::ReorderConversations { ids } => match service.reorder_conversations(&ids) {
            Ok(rows) => ServerFrame::Conversations { rows },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::SetArchived { id, archived } => match service.set_archived(&id, archived) {
            Ok(()) => ServerFrame::Ok,
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::SubmitPrompt(request) => submit(service, keys, request, model),
        ClientFrame::ShellAnswer { .. } | ClientFrame::CancelTurn { .. } => ServerFrame::Ok,
        ClientFrame::CopyKeys(incoming) => match keys.save(&incoming) {
            Ok(()) => ServerFrame::Keys {
                present: keys.load().map(|row| row.any()).unwrap_or(false),
            },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::RemoveKeys => match keys.remove() {
            Ok(()) => ServerFrame::Keys { present: false },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::HostStats => crate::host::reply(&service.data_dir),
        ClientFrame::Captain { request } => match crate::captain_runtime::server_control(service, &request) {
            Ok(reply) => ServerFrame::Captain { reply },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::UsageSince { since_id } => {
            match crate::store::with_conn(&service.store_dir, |conn| {
                crate::usage_log::list_since(conn, since_id.max(0))
            }) {
                Ok(rows) => ServerFrame::Usage { rows },
                Err(err) => ServerFrame::Error {
                    message: err.to_string(),
                },
            }
        }
    }
}

fn follow_live(service: &ProjectService, id: &str, cursor: u64) -> ServerFrame {
    let data_dir = service.data_dir.as_path();
    match crate::live::read_since(data_dir, id, cursor) {
        Ok((frames, next)) => {
            let ended = frames.iter().any(|frame| {
                matches!(
                    frame,
                    crate::live::LiveFrame::Done { .. } | crate::live::LiveFrame::Error { .. }
                )
            });
            let fresh = crate::live::active(data_dir, id, std::time::Duration::from_secs(20))
                .unwrap_or(false);
            ServerFrame::Live {
                cursor: next,
                active: fresh && !ended,
                frames,
            }
        }
        Err(err) => ServerFrame::Error {
            message: err.to_string(),
        },
    }
}

fn submit(
    service: &ProjectService,
    keys: &KeyFile,
    request: TurnRequest,
    model: Option<&dyn ScriptedModel>,
) -> ServerFrame {
    let stored = keys.load().unwrap_or_default();
    let resolved = provider_keys_from_env(&stored);
    if !resolved.any() {
        return ServerFrame::Error {
            message: "Copy provider keys to this server in Settings.".into(),
        };
    }
    let workspace = LocalWorkspace {
        root: service.project.clone(),
    };
    if model.is_some() {
        // Tests inject a scripted model. A real turn calls the provider from the copied keys.
        let Some(model) = model else {
            return ServerFrame::Error {
                message: "model is missing".into(),
            };
        };
        return match crate::turn::run_scripted_turn(service, &request, &workspace, model) {
            Ok(conversation) => ServerFrame::Done { conversation },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        };
    }
    match crate::turn::run_live_turn(service, &request, &workspace, &resolved, |_| {}) {
        Ok(conversation) => done_frame(service, conversation),
        Err(err) => ServerFrame::Error {
            message: err.to_string(),
        },
    }
}

fn done_frame(service: &ProjectService, conversation: crate::store::Conversation) -> ServerFrame {
    let mut shown = conversation;
    if shown.kind == "captain" {
        // Members post while the turn runs. Only the stored copy has all of it.
        if let Ok(stored) = service.get_conversation(&shown.id) {
            shown = stored;
        }
    }
    shown.messages = crate::turn::public_messages(&shown);
    ServerFrame::Done { conversation: shown }
}

/// A captain waits for an answer. The open `ask_user` call in the transcript says so.
fn asked_frame(service: &ProjectService, id: &str) -> Option<ServerFrame> {
    let stored = service.get_conversation(id.trim()).ok()?;
    Some(done_frame(service, stored))
}

/// Panic cleanup. A normal return disarms this so the turn's own `done` or `error` stands.
struct TurnGuard {
    id: String,
    gate: Option<Arc<TurnGate>>,
    armed: bool,
}

impl Drop for TurnGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(gate) = self.gate.clone() else {
            return;
        };
        gate.cancel
            .store(true, std::sync::atomic::Ordering::Relaxed);
        crate::live::seal(&self.id);
        forget_gate(&self.id, &gate);
        crate::realtime::publish_server(
            &self.id,
            &ServerFrame::Error {
                message: "the turn stopped unexpectedly".into(),
            },
        );
    }
}

/// Stream status, text, and the saved conversation. One request, many frames.
pub fn submit_streaming<W: Write>(
    service: &ProjectService,
    keys: &KeyFile,
    request: TurnRequest,
    gate: Option<Arc<TurnGate>>,
    output: &mut W,
) -> Result<()> {
    let stored = keys.load().unwrap_or_default();
    let resolved = provider_keys_from_env(&stored);
    let stream = gate
        .as_ref()
        .map(|_| crate::turn_stream::begin(service, &request.conversation_id));
    if !resolved.any() {
        if let (Some(stream), Some(gate)) = (&stream, &gate) {
            stream.finish(Some("Copy provider keys to this server in Settings."));
            forget_gate(&request.conversation_id, gate);
        }
        write_server(
            output,
            &ServerFrame::Error {
                message: "Copy provider keys to this server in Settings.".into(),
            },
        )?;
        return Ok(());
    }
    let workspace = LocalWorkspace {
        root: service.project.clone(),
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let id = request.conversation_id.clone();
    let data_dir = service.data_dir.clone();
    let turn_epoch = crate::live::begin(&data_dir, &id).unwrap_or(0);
    let mut guard = TurnGuard {
        id: id.clone(),
        gate: gate.clone(),
        armed: true,
    };
    let gate_for_turn = gate.clone();
    let chat_id = id.clone();
    let live_dir = data_dir.clone();
    let frames = tx.clone();
    let pending = gate_for_turn.as_ref().map(|gate| gate.pending.clone());
    let watch_dir = data_dir.clone();
    let watch_id = id.clone();
    // Dropping this wakes the watcher at once, so the end of a turn is not held up.
    let (stop_watch, stop_flag) = std::sync::mpsc::channel::<()>();
    if let Some(pending) = pending {
        let watch_tx = tx.clone();
        let watch_stream = stream.as_ref().map(|stream| stream.handle());
        std::thread::spawn(move || {
            let mut sent = String::new();
            loop {
                let next = pending.lock().ok().and_then(|slot| slot.clone());
                if let Some(stream) = &watch_stream {
                    stream.approval(next.clone());
                }
                if let Some((command, description)) = next {
                    if sent != command {
                        sent = command.clone();
                        let frame = ServerFrame::ShellApproval {
                            conversation_id: watch_id.clone(),
                            command,
                            description,
                        };
                        if !record_live(&watch_dir, &watch_id, turn_epoch, &frame) {
                            continue;
                        }
                        let _ = watch_tx.send(frame);
                    }
                } else {
                    sent.clear();
                }
                if stop_flag.recv_timeout(std::time::Duration::from_millis(30))
                    != Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                {
                    break;
                }
            }
        });
    }
    let failure: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        crate::turn::run_live_turn_gated(
            service,
            &request,
            &workspace,
            &resolved,
            gate_for_turn.as_deref(),
            {
                let watch = gate_for_turn.clone();
                let stream = stream.as_ref().map(|stream| stream.handle());
                let failure = failure.clone();
                move |event| {
                    if let Some(stream) = &stream {
                        stream.record(&event);
                        if let TurnEvent::Error(message) = &event {
                            *failure.lock().unwrap_or_else(|err| err.into_inner()) = Some(message.clone());
                        }
                    }
                    // Stop already told the client. A token that was in flight must not mark the
                    // chat running again. The saved transcript still has to arrive.
                    if watch
                        .as_ref()
                        .is_some_and(|gate| gate.cancel.load(std::sync::atomic::Ordering::Relaxed))
                        && !matches!(event, TurnEvent::Error(_) | TurnEvent::Done(_))
                    {
                        return;
                    }
                    let frame = match event {
                        TurnEvent::Status(text) => ServerFrame::Status { text },
                        TurnEvent::Delta(text) => ServerFrame::Delta { text },
                        TurnEvent::Done(conversation) if conversation.kind == "captain" => {
                            done_frame(service, conversation)
                        }
                        TurnEvent::Done(conversation) => ServerFrame::Done { conversation },
                        TurnEvent::Error(message) => ServerFrame::Error { message },
                        TurnEvent::ShellApproval {
                            command,
                            description,
                        } => ServerFrame::ShellApproval {
                            conversation_id: chat_id.clone(),
                            command,
                            description,
                        },
                        // A local chat paints these. The hosted socket stays on the old frames.
                        TurnEvent::Reasoning(_)
                        | TurnEvent::Tool { .. }
                        | TurnEvent::Refresh
                        | TurnEvent::Reply(_)
                        | TurnEvent::Saved { .. } => return,
                        // The turn is over. The transcript carries the open question.
                        TurnEvent::NeedsUser { .. } => match asked_frame(service, &chat_id) {
                            Some(frame) => frame,
                            None => return,
                        },
                    };
                    if !record_live(&live_dir, &chat_id, turn_epoch, &frame) {
                        return;
                    }
                    let _ = frames.send(frame);
                }
            },
        )
    }));
    drop(stop_watch);
    drop(tx);
    for frame in rx {
        write_server(output, &frame)?;
    }
    let failed = match result {
        Ok(Ok(_)) => None,
        Ok(Err(err)) => Some(err.to_string()),
        Err(_) => Some("the turn stopped unexpectedly".to_string()),
    };
    if let Some(stream) = &stream {
        let noted = failure.lock().unwrap_or_else(|err| err.into_inner()).take();
        stream.finish(failed.as_deref().or(noted.as_deref()));
    }
    if let Some(message) = failed {
        // A panic never reaches the event callback, so the activity line would
        // stay on "Waiting for the model". The sink above is not the live socket.
        let frame = ServerFrame::Error {
            message: message.clone(),
        };
        if record_live(&data_dir, &id, turn_epoch, &frame) {
            let _ = write_server(output, &frame);
        } else {
            let _ = write_server(output, &ServerFrame::Error { message });
        }
    }
    // The turn returned. Drop must not report a second, unexpected stop.
    guard.armed = false;
    if let Some(gate) = gate {
        forget_gate(&id, &gate);
    }
    Ok(())
}

fn turn_gates() -> &'static Mutex<HashMap<String, Arc<TurnGate>>> {
    static GATES: OnceLock<Mutex<HashMap<String, Arc<TurnGate>>>> = OnceLock::new();
    GATES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// True when this conversation already has a turn. A second prompt waits, then replaces it.
pub fn turn_busy(id: &str) -> bool {
    turn_gates()
        .lock()
        .ok()
        .is_some_and(|map| map.contains_key(id))
}

fn remember_gate(id: &str, gate: Arc<TurnGate>) {
    if let Ok(mut map) = turn_gates().lock() {
        map.insert(id.to_string(), gate);
    }
}

/// Claim the turn, or return none when one is already running.
pub(crate) fn try_begin_turn(id: &str) -> Option<Arc<TurnGate>> {
    let mut map = turn_gates().lock().ok()?;
    if map.contains_key(id) {
        return None;
    }
    let gate = Arc::new(TurnGate::new());
    map.insert(id.to_string(), gate.clone());
    Some(gate)
}

pub(crate) fn forget_gate(id: &str, gate: &Arc<TurnGate>) {
    let removed = turn_gates().lock().ok().is_some_and(|mut map| {
        if map
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, gate))
        {
            map.remove(id);
            true
        } else {
            false
        }
    });
    if !removed {
        return;
    }
    // The turn is over. An unfinished tail must not resume as a stuck chat.
    crate::live::release(id);
    if let Some(held) = take_held(id) {
        start_held(held);
    }
}

struct HeldPrompt {
    service: ProjectService,
    keys: KeyFile,
    request: TurnRequest,
    receipt: String,
}

fn held_prompts() -> &'static Mutex<HashMap<String, HeldPrompt>> {
    static HELD: OnceLock<Mutex<HashMap<String, HeldPrompt>>> = OnceLock::new();
    HELD.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hold_prompt(id: &str, held: HeldPrompt) {
    if let Ok(mut map) = held_prompts().lock() {
        if let Some(old) = map.insert(id.to_string(), held) {
            crate::turn_stream::replaced(&old.receipt);
        }
    }
}

fn take_held(id: &str) -> Option<HeldPrompt> {
    held_prompts()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(id))
}

fn start_held(held: HeldPrompt) {
    let id = held.request.conversation_id.clone();
    let Some(gate) = try_begin_turn(&id) else {
        hold_prompt(&id, held);
        return;
    };
    std::thread::spawn(move || {
        let mut sink = std::io::sink();
        let _ = crate::turn_stream::with_receipt(held.receipt, || {
            submit_streaming(&held.service, &held.keys, held.request, Some(gate), &mut sink)
        });
    });
}

/// Write one display frame for this turn only. A sealed or replaced tail is dropped.
fn record_live(data_dir: &std::path::Path, id: &str, epoch: u64, frame: &ServerFrame) -> bool {
    if epoch == 0 {
        let Some(live) = Option::<crate::live::LiveFrame>::from(frame) else {
            return false;
        };
        if crate::live::append(data_dir, id, &live).is_err() {
            return false;
        }
        crate::realtime::publish(id, &live);
        return true;
    }
    if !crate::live::append_server_epoch(data_dir, id, frame, epoch).unwrap_or(false) {
        return false;
    }
    crate::realtime::publish_server_at(id, frame, epoch);
    true
}

pub(crate) fn gate_for(id: &str) -> Option<Arc<TurnGate>> {
    turn_gates()
        .lock()
        .ok()
        .and_then(|map| map.get(id).cloned())
}

/// Stop the turn. A live worker sees the flag, kills the command, and publishes
/// the saved transcript. This does not publish an error: Stop is not a failure.
/// The tail stops accepting tokens now, so a join does not keep painting the last
/// tool status, but the worker's `done` is still recorded.
pub(crate) fn cancel_turn(id: &str) {
    if let Some(gate) = gate_for(id) {
        gate.cancel
            .store(true, std::sync::atomic::Ordering::Relaxed);
        gate.shell.answer(false);
    }
    crate::live::stop_tail(id);
    crate::turn_stream::stopping(id);
    crate::realtime::publish_server(
        id,
        &ServerFrame::Status {
            text: "Stopped".into(),
        },
    );
}

/// Shell and cancel name a turn id. They do not need the project the turn was started in.
fn answer_turn_frame(frame: &ClientFrame) -> Option<ServerFrame> {
    match frame {
        ClientFrame::ShellAnswer { id, allow } => {
            if let Some(gate) = gate_for(id) {
                gate.shell.answer(*allow);
            }
            Some(ServerFrame::Ok)
        }
        ClientFrame::CancelTurn { id } => {
            crate::captain_runtime::user_stopped(id);
            cancel_turn(id);
            Some(ServerFrame::Ok)
        }
        _ => None,
    }
}

/// Frames for the resident process. Each prompt names its project. Store calls do too.
pub fn serve_projects<R: Read, W: Write>(
    data_dir: &std::path::Path,
    keys: &KeyFile,
    input: &mut R,
    output: &mut W,
) -> Result<()> {
    loop {
        let mut header = [0u8; 4];
        match read_header(input, &mut header)? {
            Header::Eof => return Ok(()),
            Header::Ready => {}
        }
        let len = u32::from_be_bytes(header) as usize;
        if len > 8_000_000 {
            return Err(Error::Other("frame is too large".into()));
        }
        let mut body = vec![0u8; len];
        if input.read_exact(&mut body).is_err() {
            // The fifo writer went away after the length. Reopen and keep the turns that are running.
            return Ok(());
        }
        let value: serde_json::Value = match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(err) => {
                write_server(
                    output,
                    &ServerFrame::Error {
                        message: err.to_string(),
                    },
                )?;
                continue;
            }
        };
        let (project, token, inner) = split_resident(&value);
        // A frame that is not wrapped has no token. Treat it as a mismatch, not as a call.
        if value.get("frame").is_none()
            || !crate::keys::token_matches_any(&keys.auth_tokens(), &token)
        {
            write_server(
                output,
                &ServerFrame::Error {
                    message: "the pairing token does not match".into(),
                },
            )?;
            continue;
        }
        let frame: ClientFrame = match serde_json::from_value(inner) {
            Ok(frame) => frame,
            Err(err) => {
                write_server(
                    output,
                    &ServerFrame::Error {
                        message: err.to_string(),
                    },
                )?;
                continue;
            }
        };
        write_server(output, &dispatch_resident(data_dir, keys, &project, frame))?;
    }
}

/// One resident frame. The caller already checked the pairing token.
/// A prompt returns `ok` and runs on another thread. Its tokens are pushed on the socket.
pub(crate) fn dispatch_resident(
    data_dir: &std::path::Path,
    keys: &KeyFile,
    project: &str,
    frame: ClientFrame,
) -> ServerFrame {
    if matches!(frame, ClientFrame::HostStats) {
        return crate::host::reply(data_dir);
    }
    if let Some(response) = answer_turn_frame(&frame) {
        return response;
    }
    if project.is_empty() {
        return ServerFrame::Error {
            message: "project is empty".into(),
        };
    }
    let service = match crate::open_server(std::path::Path::new(project), data_dir) {
        Ok(service) => service,
        Err(err) => {
            return ServerFrame::Error {
                message: err.to_string(),
            };
        }
    };
    match frame {
        ClientFrame::ShellAnswer { id, allow } => {
            if let Some(gate) = gate_for(&id) {
                gate.shell.answer(allow);
            }
            ServerFrame::Ok
        }
        ClientFrame::CancelTurn { id } => {
            cancel_turn(&id);
            ServerFrame::Ok
        }
        ClientFrame::SubmitPrompt(request) => {
            if turn_busy(&request.conversation_id) {
                if request.prompt.trim().is_empty() {
                    return ServerFrame::Error {
                        message: "prompt is empty".into(),
                    };
                }
                // The chat is still painting the previous turn. Keep this prompt,
                // stop that turn, and run it when the gate is free.
                let id = request.conversation_id.clone();
                hold_prompt(
                    &id,
                    HeldPrompt {
                        service: service.clone(),
                        keys: keys.clone(),
                        request,
                        receipt: crate::turn_stream::take_receipt(),
                    },
                );
                cancel_turn(&id);
                return ServerFrame::Ok;
            }
            let gate = Arc::new(TurnGate::new());
            remember_gate(&request.conversation_id, gate.clone());
            let keys = keys.clone();
            let receipt = crate::turn_stream::take_receipt();
            std::thread::spawn(move || {
                let mut sink = std::io::sink();
                let _ = crate::turn_stream::with_receipt(receipt, || {
                    submit_streaming(&service, &keys, request, Some(gate), &mut sink)
                });
            });
            ServerFrame::Ok
        }
        other => handle_frame(&service, keys, other, None),
    }
}

/// A resident frame is `{ "project": "...", "token": "...", "frame": <ClientFrame> }`.
/// The project is not part of `ClientFrame`, so a store call and a prompt share one shape.
/// A body with no `frame` is not a call. The caller refuses it before the token is compared.
fn split_resident(value: &serde_json::Value) -> (String, String, serde_json::Value) {
    let project = value
        .get("project")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let token = value
        .get("token")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let inner = value
        .get("frame")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    (project, token, inner)
}

fn write_server<W: Write>(output: &mut W, frame: &ServerFrame) -> Result<()> {
    output.write_all(&crate::codec::encode_frame(frame)?)?;
    output.flush()?;
    Ok(())
}

pub fn serve<R: Read, W: Write>(
    service: &ProjectService,
    keys: &KeyFile,
    input: &mut R,
    output: &mut W,
    model: Option<&dyn ScriptedModel>,
) -> Result<()> {
    loop {
        let mut header = [0u8; 4];
        match read_header(input, &mut header)? {
            Header::Eof => return Ok(()),
            Header::Ready => {}
        }
        let len = u32::from_be_bytes(header) as usize;
        if len > 8_000_000 {
            return Err(Error::Other("frame is too large".into()));
        }
        let mut body = vec![0u8; len];
        input.read_exact(&mut body)?;
        let frame: ClientFrame = serde_json::from_slice(&body)?;
        if model.is_none() {
            if let ClientFrame::SubmitPrompt(request) = frame {
                submit_streaming(service, keys, request, None, output)?;
                continue;
            }
        }
        let response = handle_frame(service, keys, frame, model);
        output.write_all(&crate::codec::encode_frame(&response)?)?;
        output.flush()?;
    }
}

enum Header {
    Eof,
    Ready,
}

fn read_header<R: Read>(input: &mut R, buf: &mut [u8]) -> Result<Header> {
    let mut filled = 0;
    while filled < buf.len() {
        match input.read(&mut buf[filled..])? {
            0 if filled == 0 => return Ok(Header::Eof),
            0 => return Err(Error::Other("frame ended early".into())),
            n => filled += n,
        }
    }
    Ok(Header::Ready)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::ProviderKeys;
    use crate::turn::{ModelStep, ScriptedModel, TurnRequest};

    struct Answer;

    impl ScriptedModel for Answer {
        fn steps(&self) -> Vec<ModelStep> {
            vec![ModelStep::Text("Saved on the server.".into())]
        }
    }

    fn request() -> TurnRequest {
        TurnRequest {
            conversation_id: "c1".into(),
            prompt: "hello".into(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            project: String::new(),
            context_window: None,
            service_tier: String::new(),
            models_used: Vec::new(),
            already_prompted: false,
        }
    }

    #[test]
    fn a_session_refuses_a_turn_until_keys_are_copied() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        let keys = KeyFile::in_dir(&root.path().join("data"));
        let blocked = handle_frame(
            &service,
            &keys,
            ClientFrame::SubmitPrompt(request()),
            Some(&Answer),
        );
        assert!(matches!(blocked, ServerFrame::Error { .. }));
        let copied = handle_frame(
            &service,
            &keys,
            ClientFrame::CopyKeys(ProviderKeys {
                xai: "xai-secret".into(),
                ..ProviderKeys::default()
            }),
            None,
        );
        assert_eq!(copied, ServerFrame::Keys { present: true });
        let done = handle_frame(
            &service,
            &keys,
            ClientFrame::SubmitPrompt(request()),
            Some(&Answer),
        );
        assert!(matches!(done, ServerFrame::Done { .. }));
        let store_bytes = std::fs::read(root.path().join("store/store.db")).unwrap_or_default();
        assert!(!String::from_utf8_lossy(&store_bytes).contains("xai-secret"));
    }

    #[test]
    fn a_cold_file_without_a_turn_is_not_resumed() {
        let root = tempfile::tempdir().unwrap();
        let id = "cold-without-a-turn";
        let path = crate::live::live_path(root.path(), id).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = crate::codec::encode_frame(&crate::live::LiveFrame::Status {
            text: "Running Run the rewritten map generator".into(),
        })
        .unwrap();
        std::fs::write(&path, bytes).unwrap();
        assert!(crate::realtime::resume_messages(root.path(), id).is_empty());
    }

    #[test]
    fn cancel_seals_the_tail_so_a_late_token_cannot_revive_it() {
        let root = tempfile::tempdir().unwrap();
        let id = "cancel-seals-the-tail";
        crate::live::begin(root.path(), id).unwrap();
        crate::live::append(
            root.path(),
            id,
            &crate::live::LiveFrame::Status {
                text: "Running Run the rewritten map generator".into(),
            },
        )
        .unwrap();
        let gate = Arc::new(TurnGate::new());
        remember_gate(id, gate.clone());
        cancel_turn(id);
        assert!(crate::live::resume(root.path(), id).unwrap().is_none());
        crate::live::append(
            root.path(),
            id,
            &crate::live::LiveFrame::Delta {
                text: "late".into(),
            },
        )
        .unwrap();
        assert!(crate::live::resume(root.path(), id).unwrap().is_none());
        assert!(turn_busy(id));
        forget_gate(id, &gate);
        assert!(!turn_busy(id));
    }

    #[test]
    fn a_busy_chat_keeps_the_next_prompt() {
        let root = tempfile::tempdir().unwrap();
        let id = "busy-keeps-the-next-prompt";
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let gate = try_begin_turn(id).unwrap();
        let mut prompt = request();
        prompt.conversation_id = id.into();
        prompt.prompt = "ping".into();
        let response = dispatch_resident(
            root.path(),
            &KeyFile::in_dir(root.path()),
            project.to_str().unwrap(),
            ClientFrame::SubmitPrompt(prompt),
        );
        assert_eq!(response, ServerFrame::Ok);
        assert!(gate.cancel.load(std::sync::atomic::Ordering::Relaxed));
        let held = take_held(id).expect("the next prompt");
        assert_eq!(held.request.prompt, "ping");
        forget_gate(id, &gate);
        assert!(!turn_busy(id));
        assert!(take_held(id).is_none());
    }

    #[test]
    fn a_follow_reads_frames_written_while_the_turn_runs() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        let data = service.data_dir.clone();
        let id = "follow-live-frames";
        crate::live::begin(&data, id).unwrap();
        crate::live::append(
            &data,
            id,
            &crate::live::LiveFrame::Delta { text: "Hel".into() },
        )
        .unwrap();
        let first = follow_live(&service, id, 0);
        let ServerFrame::Live { cursor, frames, .. } = first else {
            panic!("expected a live frame");
        };
        assert_eq!(frames.len(), 1);
        crate::live::append(
            &data,
            id,
            &crate::live::LiveFrame::Delta { text: "lo".into() },
        )
        .unwrap();
        let second = follow_live(&service, id, cursor);
        let ServerFrame::Live { frames: more, .. } = second else {
            panic!("expected the next live frame");
        };
        assert_eq!(
            more,
            vec![crate::live::LiveFrame::Delta { text: "lo".into() }]
        );
    }

    #[test]
    fn stdin_frames_save_a_conversation() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        let keys = KeyFile::in_dir(&root.path().join("data"));
        keys.save(&ProviderKeys {
            xai: "xai-secret".into(),
            ..ProviderKeys::default()
        })
        .unwrap();
        let mut input = crate::codec::encode_frame(&ClientFrame::SubmitPrompt(TurnRequest {
            prompt: "hello from stdin".into(),
            ..request()
        }))
        .unwrap();
        input.extend(
            crate::codec::encode_frame(&ClientFrame::GetConversation { id: "c1".into() }).unwrap(),
        );
        let mut output = Vec::new();
        serve(
            &service,
            &keys,
            &mut input.as_slice(),
            &mut output,
            Some(&Answer),
        )
        .unwrap();
        let (first, used): (ServerFrame, usize) = crate::codec::decode_frame(&output).unwrap();
        assert!(matches!(first, ServerFrame::Done { .. }));
        let (second, _): (ServerFrame, _) = crate::codec::decode_frame(&output[used..]).unwrap();
        let ServerFrame::Conversation(conversation) = second else {
            panic!("expected a reload");
        };
        assert_eq!(conversation.messages[0]["content"], "hello from stdin");
    }

    #[test]
    fn host_stats_do_not_open_a_project() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let token = "0123456789abcdef0123456789abcdef";
        std::fs::write(data.join("auth-token"), format!("{token}\n")).unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        crate::host::save(
            &data,
            &crate::host::HostSample {
                at: now,
                cpu_pct: 12,
                mem_used: 4,
                mem_total: 16,
                disk_used: 8,
                disk_total: 32,
            },
        )
        .unwrap();
        let output = resident(&data, token, serde_json::json!({ "type": "host_stats" }));
        let (decoded, _): (ServerFrame, _) = crate::codec::decode_frame(&output).unwrap();
        let ServerFrame::HostStats {
            latest, history, ..
        } = decoded
        else {
            panic!("expected stored host stats, got {decoded:?}");
        };
        assert_eq!(latest.unwrap().cpu_pct, 12);
        assert_eq!(history.len(), 1);
    }

    #[test]
    fn a_resident_frame_without_the_token_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(
            data.join("auth-token"),
            "0123456789abcdef0123456789abcdef\n",
        )
        .unwrap();
        let keys = KeyFile::in_dir(&data);
        let body = serde_json::json!({
            "project": root.path().join("proj"),
            "token": "nope",
            "frame": { "type": "list_conversations" }
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        let mut frame = (bytes.len() as u32).to_be_bytes().to_vec();
        frame.extend_from_slice(&bytes);
        let mut output = Vec::new();
        serve_projects(&data, &keys, &mut frame.as_slice(), &mut output).unwrap();
        let (decoded, _): (ServerFrame, _) = crate::codec::decode_frame(&output).unwrap();
        let ServerFrame::Error { message } = decoded else {
            panic!("expected a token error");
        };
        assert!(message.contains("token"));
    }

    #[test]
    fn a_resident_frame_names_the_project_outside_the_client_frame() {
        let value = serde_json::json!({
            "project": "/home/dev/app",
            "token": "abc",
            "frame": { "type": "list_conversations" }
        });
        let (project, token, inner) = split_resident(&value);
        assert_eq!(project, "/home/dev/app");
        assert_eq!(token, "abc");
        let frame: ClientFrame = serde_json::from_value(inner).unwrap();
        assert!(matches!(frame, ClientFrame::ListConversations));
        let prompt = serde_json::json!({
            "project": "/home/dev/app",
            "frame": {
                "type": "submit_prompt",
                "conversation_id": "c1",
                "prompt": "hi",
                "model": "grok-4",
                "effort": "",
                "permission": "ask"
            }
        });
        let (_, _, inner) = split_resident(&prompt);
        let frame: ClientFrame = serde_json::from_value(inner).unwrap();
        let ClientFrame::SubmitPrompt(request) = frame else {
            panic!("expected a prompt");
        };
        assert_eq!(request.prompt, "hi");
    }

    fn resident(data: &std::path::Path, token: &str, frame: serde_json::Value) -> Vec<u8> {
        let body = serde_json::json!({
            "project": "",
            "token": token,
            "frame": frame,
        });
        let bytes = serde_json::to_vec(&body).unwrap();
        let mut framed = (bytes.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&bytes);
        let keys = KeyFile::in_dir(data);
        let mut output = Vec::new();
        serve_projects(data, &keys, &mut framed.as_slice(), &mut output).unwrap();
        output
    }

    #[test]
    fn two_concurrent_begins_claim_one_gate() {
        let id = format!("race-begin-{}", std::process::id());
        let start = std::sync::Arc::new(std::sync::Barrier::new(2));
        let left_start = start.clone();
        let left_id = id.clone();
        let left = std::thread::spawn(move || {
            left_start.wait();
            try_begin_turn(&left_id)
        });
        let right_id = id.clone();
        let right = std::thread::spawn(move || {
            start.wait();
            try_begin_turn(&right_id)
        });
        let first = left.join().unwrap();
        let second = right.join().unwrap();
        let wins = u8::from(first.is_some()) + u8::from(second.is_some());
        assert_eq!(wins, 1);
        if let Some(gate) = first.or(second) {
            forget_gate(&id, &gate);
        }
    }

    #[test]
    fn a_captain_question_reaches_the_app_with_its_call() {
        let root = tempfile::tempdir().unwrap();
        let service = crate::open_server(&root.path().join("proj"), &root.path().join("data")).unwrap();
        let keys = KeyFile::in_dir(&service.data_dir);
        let id = "asked-on-server";
        let saved = handle_frame(
            &service,
            &keys,
            ClientFrame::Captain { request: serde_json::json!({ "op": "save", "id": id, "name": "Ada" }) },
            None,
        );
        assert!(matches!(saved, ServerFrame::Captain { .. }));
        let ServerFrame::Conversations { rows } = handle_frame(&service, &keys, ClientFrame::ListConversations, None) else {
            panic!("expected a list");
        };
        assert_eq!(rows[0].kind, "captain");

        let ask = TurnRequest { conversation_id: id.into(), ..request() };
        let workspace = LocalWorkspace { root: service.project.clone() };
        let mut events = Vec::new();
        let ended = crate::turn::run_live_turn_with(
            &service,
            &ask,
            &workspace,
            &mut |_, _| {
                Ok(crate::model::Round {
                    text: String::new(),
                    tool_calls: vec![crate::model::ToolCall {
                        id: "q1".into(),
                        name: "ask_user".into(),
                        arguments: r#"{"question":"Which?","options":["A","B"]}"#.into(),
                    }],
                    error: None,
                    usage: None,
                    reasoning: String::new(),
                    reasoning_items: Vec::new(),
                    thinking: Vec::new(),
                    content_blocks: Vec::new(),
                })
            },
            None,
            None,
            None,
            |event| events.push(event),
            None,
        )
        .unwrap();
        assert!(events.iter().any(|event| matches!(event, TurnEvent::NeedsUser { .. })));
        for frame in [asked_frame(&service, id).unwrap(), done_frame(&service, ended)] {
            let ServerFrame::Done { conversation } = frame else {
                panic!("expected done");
            };
            assert_eq!(conversation.kind, "captain");
            assert_eq!(conversation.messages[0]["author_kind"], "user");
            assert_eq!(conversation.messages[1]["tool_calls"][0]["name"], "ask_user");
            assert_eq!(crate::captain::pending_ask_id(&conversation.messages).as_deref(), Some("q1"));
        }
    }

    #[test]
    fn a_context_stop_is_recorded_once() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        let keys = KeyFile::in_dir(root.path());
        keys.save(&ProviderKeys {
            xai: "xai-secret".into(),
            ..ProviderKeys::default()
        })
        .unwrap();
        service
            .save_conversation(&crate::store::Conversation {
                id: "c1".into(),
                title: "Hello".into(),
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                kind: "chat".into(),
                messages: vec![
                    serde_json::json!({ "role": "user", "content": "find the crash" }),
                    serde_json::json!({
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{ "id": "1", "name": "read_file", "arguments": "{}" }]
                    }),
                    serde_json::json!({ "role": "tool", "tool_call_id": "1", "content": "only-file" }),
                ],
                context_usage: Some(crate::store::ChatUsage {
                    prompt_tokens: 500_333,
                    completion_tokens: 1,
                    total_tokens: 500_334,
                    cache_read_tokens: 0,
                    cache_creation_tokens: 0,
                }),
                compaction: None,
                journey_id: None,
                sort_order: 0,
                effort: None,
                model: None,
                models_used: Vec::new(),
                context_window: Some(500_000),
                permission: Some("approve-all".into()),
                archived: false,
                instructions: String::new(),
                parent_id: None,
                provider_account: None,
            })
            .unwrap();
        let mut output = Vec::new();
        submit_streaming(
            &service,
            &keys,
            TurnRequest {
                conversation_id: "c1".into(),
                prompt: "continue".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            None,
            &mut output,
        )
        .unwrap();
        let mut errors = Vec::new();
        let mut rest = output.as_slice();
        while !rest.is_empty() {
            let (frame, used): (ServerFrame, usize) = crate::codec::decode_frame(rest).unwrap();
            if let ServerFrame::Error { message } = frame {
                errors.push(message);
            }
            rest = &rest[used..];
        }
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(errors[0].contains("context size you chose"), "{errors:?}");
    }
}
