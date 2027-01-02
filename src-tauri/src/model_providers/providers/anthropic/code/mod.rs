//! Chats on a Claude subscription, run by the user's own signed-in Claude Code.
//!
//! TwanAgent never reads that login. It starts the unmodified `claude` binary with
//! its built-in tools off and offers TwanAgent's tools over a local MCP server.
//! Each batch of tool calls ends one round, so the turn loop runs and approves them
//! as it does for any provider. The next round hands the results to the same process.

mod bridge;
mod login;
mod process;
mod search;
mod stream;
mod transcript;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::AppHandle;

use bridge::{Call, Tools};
use process::{Launch, Process};
use stream::{Reader, Step};
use transcript::{Next, Reply, Seen, Transcript};

use crate::error::{Error, Result};
use crate::model_providers::event::StreamPiece;
use crate::model_providers::runner::{until_stopped, StreamSession, COALESCE_INTERVAL};

pub use super::usage::live::watch as watch_limits;
pub use login::{current_login, recent_login, signed_in_bin};
pub use search::{web_search, Found};

/// Idle chats kept warm. Each is a whole Claude Code process.
const IDLE_MAX: usize = 3;
const IDLE_FOR: Duration = Duration::from_secs(15 * 60);
const REAP_EVERY: Duration = Duration::from_secs(1);
const ALIVE_EVERY: Duration = Duration::from_secs(5);
/// Time for the other calls of a reply that came without stream events.
const GATHER: Duration = Duration::from_millis(300);

/// How long the process behind a round lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Keep {
    /// Across turns of one chat.
    Chat,
    /// Until this turn ends.
    Turn,
    /// One answer with no tools, such as a summary.
    Once,
}

/// The conversation a round belongs to.
#[derive(Debug, Clone)]
pub struct Scope {
    pub key: String,
    pub workspace: PathBuf,
    /// The turn's cancel flag. It also names the turn.
    pub turn: Arc<AtomicBool>,
    pub keep: Keep,
}

impl Scope {
    /// A round nobody will continue.
    pub fn once(turn: Arc<AtomicBool>) -> Self {
        Self { key: String::new(), workspace: PathBuf::new(), turn, keep: Keep::Once }
    }
}

/// `signed_in_bin` off the async threads.
pub async fn signed_in() -> Option<PathBuf> {
    tokio::task::spawn_blocking(|| signed_in_bin(false)).await.ok().flatten()
}

trait Sink: Send {
    fn piece(&mut self, piece: StreamPiece);
    fn status(&mut self, label: &str);
    fn alive(&mut self);
    fn flush(&mut self);
}

struct Live<'a> {
    session: StreamSession<'a>,
    stream_id: &'a str,
}

impl Sink for Live<'_> {
    fn piece(&mut self, piece: StreamPiece) {
        self.session.push(piece);
    }
    fn status(&mut self, label: &str) {
        self.session.flush();
        crate::workspace::chat::note_round_piece(self.stream_id, "status", label);
    }
    fn alive(&mut self) {
        crate::workspace::chat::note_round_piece(self.stream_id, "alive", "1");
    }
    fn flush(&mut self) {
        self.session.flush();
    }
}

struct Session {
    launch: Launch,
    process: Process,
    seen: Seen,
    /// Calls the process is waiting on.
    calls: Vec<Call>,
}

struct Parked {
    scope: Scope,
    session: Session,
    since: Instant,
}

impl Parked {
    fn waiting(&self) -> bool {
        !self.session.calls.is_empty()
    }
}

#[derive(Default)]
struct Pool {
    parked: Vec<Parked>,
    reaping: bool,
}

static POOL: Mutex<Pool> = Mutex::new(Pool { parked: Vec::new(), reaping: false });

fn pool() -> MutexGuard<'static, Pool> {
    POOL.lock().unwrap_or_else(|err| err.into_inner())
}

/// Drop processes outside the lock.
fn evict(gone: impl Fn(&Parked) -> bool) {
    let dropped: Vec<Parked> = {
        let mut pool = pool();
        let (dropped, kept) = std::mem::take(&mut pool.parked).into_iter().partition(|row| gone(row));
        pool.parked = kept;
        dropped
    };
    drop(dropped);
}

fn take(key: &str) -> Option<Session> {
    let mut pool = pool();
    let at = pool.parked.iter().position(|row| row.scope.key == key)?;
    Some(pool.parked.remove(at).session)
}

fn park(scope: Scope, session: Session) {
    let row = Parked { scope, session, since: Instant::now() };
    let mut dropped = Vec::new();
    let reap = {
        let mut pool = pool();
        if let Some(at) = pool.parked.iter().position(|old| old.scope.key == row.scope.key) {
            dropped.push(pool.parked.remove(at));
        }
        pool.parked.push(row);
        while pool.parked.iter().filter(|row| !row.waiting()).count() > IDLE_MAX {
            let Some(at) = pool.parked.iter().position(|row| !row.waiting()) else { break };
            dropped.push(pool.parked.remove(at));
        }
        !std::mem::replace(&mut pool.reaping, true)
    };
    drop(dropped);
    if reap {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(REAP_EVERY).await;
                evict(|row| {
                    if row.waiting() {
                        row.scope.turn.load(Ordering::Relaxed)
                    } else {
                        row.since.elapsed() > IDLE_FOR
                    }
                });
                let mut pool = pool();
                if pool.parked.is_empty() {
                    pool.reaping = false;
                    return;
                }
            }
        });
    }
}

/// The turn is over. A process still waiting for tool results will never get them.
pub fn end_turn(turn: &Arc<AtomicBool>) {
    evict(|row| {
        Arc::ptr_eq(&row.scope.turn, turn) && (row.waiting() || row.scope.keep != Keep::Chat)
    });
}

#[derive(Debug, Default, PartialEq)]
struct Outcome {
    calls: Vec<Call>,
    tail: Option<String>,
}

enum Ended {
    Outcome(Outcome, String),
    /// The process quit. `quiet` when it had shown nothing.
    Gone { why: String, quiet: bool },
}

fn effort_for(body: &Value, model: &str, asked: Option<&str>) -> Option<String> {
    let effort = if super::supports_adaptive_thinking(model) {
        body.pointer("/output_config/effort").and_then(Value::as_str)
    } else {
        asked
    }?;
    matches!(effort, "low" | "medium" | "high" | "xhigh" | "max").then(|| effort.to_string())
}

fn workdir(path: &std::path::Path) -> PathBuf {
    if path.is_absolute() && path.is_dir() {
        return path.to_path_buf();
    }
    super::cli::home_dir().filter(|home| home.is_dir()).unwrap_or_else(std::env::temp_dir)
}

fn launch_for(bin: PathBuf, scope: &Scope, system: String, model: &str, effort: Option<&str>, tools: &Value) -> Launch {
    let body = super::to_messages_body(&json!([]), model, effort, tools);
    let tools = match scope.keep {
        Keep::Once => Tools::default(),
        _ => Tools::new(body["tools"].as_array().map(Vec::as_slice).unwrap_or(&[])),
    };
    Launch {
        bin,
        cwd: workdir(&scope.workspace),
        model: model.trim().to_string(),
        effort: effort_for(&body, model, effort.map(str::trim)),
        system,
        tools,
    }
}

/// Run one round and report it like any other provider stream.
pub async fn stream(
    app: &AppHandle,
    stream_id: &str,
    bin: PathBuf,
    scope: Scope,
    messages: &Value,
    model: &str,
    effort: Option<&str>,
    tools: &Value,
    cancel: &AtomicBool,
) -> Result<()> {
    watch_limits(app);
    let read = Transcript::read(messages);
    let launch = launch_for(bin, &scope, read.system.clone(), model, effort, tools);
    let mut live = Live { session: StreamSession::new(app, stream_id), stream_id };
    let outcome = match until_stopped(cancel, round(launch, scope, read, &mut live)).await {
        Ok(outcome) => outcome,
        Err(()) => Err(Error::Other("Stopped.".into())),
    };
    live.session.flush();
    let outcome = outcome?;
    for (index, call) in outcome.calls.into_iter().enumerate() {
        let index = index as u32;
        live.session.push(StreamPiece::ToolStart { index, id: call.id, name: call.name });
        live.session.push(StreamPiece::ToolDelta { index, partial: call.input.to_string() });
    }
    live.session.finish(outcome.tail);
    Ok(())
}

/// Carry on in a parked process. `None` when it cannot take this request.
async fn resume(mut session: Session, launch: &Launch, read: &Transcript) -> Option<Session> {
    if &session.launch != launch || !session.process.alive() {
        return None;
    }
    match session.seen.next(&read.rows)? {
        Next::Prompt(blocks) => {
            if !session.process.send(blocks).await {
                return None;
            }
        }
        Next::Results(results) => {
            let bridge = session.process.bridge.as_ref()?;
            let calls = std::mem::take(&mut session.calls);
            bridge.deliver(
                calls
                    .into_iter()
                    .zip(results)
                    .map(|(call, (_, blocks))| (call, transcript::mcp_content(&blocks)))
                    .collect(),
            );
        }
    }
    Some(session)
}

async fn round(launch: Launch, scope: Scope, read: Transcript, sink: &mut dyn Sink) -> Result<Outcome> {
    let parked = if scope.keep == Keep::Once { None } else { take(&scope.key) };
    let resumed = match parked {
        Some(session) => resume(session, &launch, &read).await,
        None => None,
    };
    let mut ended = None;
    if let Some(mut session) = resumed {
        match listen_and_count(&mut session, sink).await? {
            Ended::Gone { quiet: true, .. } => {}
            other => ended = Some((session, other)),
        }
    }
    let (mut session, ended) = match ended {
        Some(done) => done,
        None => {
            let mut process = Process::start(&launch).await?;
            // A failed write shows up as the end of the output, with the reason.
            process.send(transcript::opening(&read.rows)).await;
            let mut session = Session { launch, process, seen: Seen::default(), calls: Vec::new() };
            let ended = listen_and_count(&mut session, sink).await?;
            (session, ended)
        }
    };
    let (outcome, text) = match ended {
        Ended::Outcome(outcome, text) => (outcome, text),
        Ended::Gone { why, .. } => return Err(Error::Other(why)),
    };
    let keep = match scope.keep {
        Keep::Chat => true,
        Keep::Turn => !outcome.calls.is_empty(),
        Keep::Once => false,
    };
    if keep && !scope.turn.load(Ordering::Relaxed) {
        let calls = outcome.calls.iter().map(|call| call.id.clone()).collect();
        session.seen = Seen::new(&read.rows, Reply { text, calls });
        session.calls = outcome.calls.clone();
        // Parked before the round is reported, so the next round finds it.
        park(scope, session);
    }
    Ok(outcome)
}

async fn listen_and_count(session: &mut Session, sink: &mut dyn Sink) -> Result<Ended> {
    let ended = listen(session, sink).await;
    if !matches!(ended, Ok(Ended::Gone { quiet: true, .. })) {
        session.process.spent();
    }
    ended
}

async fn listen(session: &mut Session, sink: &mut dyn Sink) -> Result<Ended> {
    let mut reader = Reader::default();
    let mut pieces = Vec::new();
    let mut shown = false;
    let mut gathering = false;
    let mut alive = Instant::now();
    loop {
        let wait = if gathering { GATHER } else { COALESCE_INTERVAL };
        let line = match tokio::time::timeout(wait, session.process.next()).await {
            Ok(Some(line)) => line,
            Ok(None) => {
                let why = session.process.exit_reason().await;
                return Ok(Ended::Gone { why, quiet: !shown });
            }
            Err(_) => {
                sink.flush();
                if gathering {
                    let calls = reader.take_calls();
                    if calls.is_empty() {
                        gathering = false;
                        continue;
                    }
                    return Ok(Ended::Outcome(Outcome { calls, tail: None }, reader.said));
                }
                continue;
            }
        };
        if alive.elapsed() >= ALIVE_EVERY {
            alive = Instant::now();
            sink.alive();
        }
        let step = reader.read(&line, &session.launch.tools, &mut pieces);
        for piece in pieces.drain(..) {
            shown = true;
            sink.piece(piece);
        }
        match step {
            Step::More => {}
            Step::Tooling => {
                shown = true;
                gathering |= reader.unstreamed(&line);
                sink.status(crate::model_providers::runner::TOOLING_STATUS);
            }
            Step::Calls(calls) => {
                return Ok(Ended::Outcome(Outcome { calls, tail: None }, reader.said));
            }
            Step::Done(tail) => {
                return Ok(Ended::Outcome(Outcome { calls: Vec::new(), tail }, reader.said));
            }
            Step::Failed(why) => {
                if why == stream::SIGNED_OUT {
                    login::forget();
                }
                return Err(Error::Other(why));
            }
        }
    }
}

#[cfg(test)]
mod tests;
