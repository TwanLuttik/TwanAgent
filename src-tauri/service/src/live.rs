//! The live tail of a turn.
//!
//! A turn writes each display frame here before it reaches the window that started it.
//! Another window follows the same file, so it sees the text as it is written.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::codec::{decode_frame, encode_frame, ServerFrame};
use crate::error::{Error, Result};
use crate::store::Conversation;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LiveFrame {
    Status {
        text: String,
    },
    Delta {
        text: String,
    },
    Done {
        conversation: Conversation,
    },
    Error {
        message: String,
    },
    /// Ask mode is waiting on the desktop. The command has not run.
    ShellApproval {
        command: String,
        description: String,
    },
    /// The bot is waiting for this app to start a task on another machine.
    StartTask {
        title: String,
        prompt: String,
        project: String,
        #[serde(default)]
        nonce: u64,
    },
    /// A task conversation was created on the bot's machine.
    TaskStarted {
        conversation_id: String,
        title: String,
        project: String,
    },
}

impl From<&ServerFrame> for Option<LiveFrame> {
    fn from(frame: &ServerFrame) -> Self {
        match frame {
            ServerFrame::Status { text } => Some(LiveFrame::Status { text: text.clone() }),
            ServerFrame::Delta { text } => Some(LiveFrame::Delta { text: text.clone() }),
            ServerFrame::Done { conversation } => Some(LiveFrame::Done {
                conversation: conversation.clone(),
            }),
            ServerFrame::Error { message } => Some(LiveFrame::Error {
                message: message.clone(),
            }),
            ServerFrame::ShellApproval {
                command,
                description,
                ..
            } => Some(LiveFrame::ShellApproval {
                command: command.clone(),
                description: description.clone(),
            }),
            ServerFrame::StartTask {
                title,
                prompt,
                project,
                nonce,
                ..
            } => Some(LiveFrame::StartTask {
                title: title.clone(),
                prompt: prompt.clone(),
                project: project.clone(),
                nonce: *nonce,
            }),
            ServerFrame::TaskStarted {
                conversation_id,
                title,
                project,
                ..
            } => Some(LiveFrame::TaskStarted {
                conversation_id: conversation_id.clone(),
                title: title.clone(),
                project: project.clone(),
            }),
            _ => None,
        }
    }
}

pub fn live_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("live")
}

fn safe_id(id: &str) -> Result<&str> {
    let id = id.trim();
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(Error::Other("conversation id is invalid".into()));
    }
    Ok(id)
}

pub fn live_path(data_dir: &Path, id: &str) -> Result<PathBuf> {
    Ok(live_dir(data_dir).join(format!("{}.frames", safe_id(id)?)))
}

struct TailBuf {
    pending: Vec<u8>,
    frames: Vec<LiveFrame>,
    finished: bool,
    /// Stop asked the worker to finish. Deltas wait for its `done`, which is the last frame.
    stopping: bool,
    /// Stop sealed this tail. A later delta must not make it look live again.
    sealed: bool,
    flushed_at: Instant,
    /// Epoch ms when this turn started. A client that reconnects keeps this clock.
    started_at: u64,
    /// Which turn this buffer belongs to. A late write from the previous one is dropped.
    epoch: u64,
}

fn tails() -> &'static Mutex<HashMap<String, TailBuf>> {
    static TAILS: OnceLock<Mutex<HashMap<String, TailBuf>>> = OnceLock::new();
    TAILS.get_or_init(|| Mutex::new(HashMap::new()))
}

const FLUSH_AFTER: Duration = Duration::from_millis(50);

fn lock_tails() -> std::sync::MutexGuard<'static, HashMap<String, TailBuf>> {
    tails().lock().unwrap_or_else(|err| err.into_inner())
}

fn flush_pending(path: &Path, buf: &mut TailBuf) -> Result<()> {
    if buf.pending.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(&buf.pending)?;
    file.flush()?;
    buf.pending.clear();
    buf.flushed_at = Instant::now();
    Ok(())
}

fn flush_id(data_dir: &Path, id: &str) -> Result<()> {
    let key = safe_id(id)?.to_string();
    let path = live_path(data_dir, id)?;
    let mut map = lock_tails();
    if let Some(buf) = map.get_mut(&key) {
        flush_pending(&path, buf)?;
    }
    Ok(())
}

/// The turn gate is gone. A tail with no done frame must not look live on the next join.
pub fn release(id: &str) {
    let Ok(key) = safe_id(id) else {
        return;
    };
    if let Some(buf) = lock_tails().get_mut(key) {
        buf.finished = true;
    }
}

/// True when this process still holds the tail. A frames file alone is not enough.
pub fn open_in_memory(id: &str) -> bool {
    let Ok(key) = safe_id(id) else {
        return false;
    };
    lock_tails()
        .get(key)
        .is_some_and(|buf| !buf.finished && !buf.sealed && !buf.stopping)
}

/// Stop. The worker may still write `done`. Anything else is dropped, so a join
/// does not keep painting the command that was just cancelled.
pub fn stop_tail(id: &str) {
    let Ok(key) = safe_id(id) else {
        return;
    };
    if let Some(buf) = lock_tails().get_mut(key) {
        buf.stopping = true;
    }
}

/// Stop. The tail stays finished even if the worker writes another frame before it exits.
pub fn seal(id: &str) {
    let Ok(key) = safe_id(id) else {
        return;
    };
    if let Some(buf) = lock_tails().get_mut(key) {
        buf.finished = true;
        buf.sealed = true;
    }
}

/// Start a turn. The previous tail is removed so a follower does not replay it.
/// The returned epoch is stamped on every frame of this turn.
pub fn begin(data_dir: &Path, id: &str) -> Result<u64> {
    let key = safe_id(id)?.to_string();
    let path = live_path(data_dir, id)?;
    // Hold the map lock through the truncate. An append in the gap would
    // create a new buffer and flush it into the file this is about to delete.
    let mut map = lock_tails();
    let epoch = next_epoch(&key);
    map.remove(&key);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let _ = fs::remove_file(&path);
    File::create(&path)?;
    map.insert(
        key,
        TailBuf {
            pending: Vec::new(),
            frames: Vec::new(),
            finished: false,
            stopping: false,
            sealed: false,
            flushed_at: Instant::now(),
            started_at: epoch_ms(),
            epoch,
        },
    );
    drop(map);
    Ok(epoch)
}

/// The turn a follower is looking at. Zero when this process has no tail.
pub fn current_epoch(id: &str) -> u64 {
    let Ok(key) = safe_id(id) else {
        return 0;
    };
    lock_tails().get(key).map(|buf| buf.epoch).unwrap_or(0)
}

fn epoch_counters() -> &'static Mutex<HashMap<String, u64>> {
    static EPOCHS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    EPOCHS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_epoch(key: &str) -> u64 {
    let mut map = epoch_counters()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let next = map.get(key).copied().unwrap_or(0).saturating_add(1);
    map.insert(key.to_string(), next);
    next
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(0))
        .unwrap_or(0)
}

pub fn append(data_dir: &Path, id: &str, frame: &LiveFrame) -> Result<()> {
    let key = safe_id(id)?.to_string();
    let path = live_path(data_dir, id)?;
    let bytes = encode_frame(frame)?;
    let mut map = lock_tails();
    let buf = map.entry(key).or_insert_with(|| TailBuf {
        pending: Vec::new(),
        frames: Vec::new(),
        finished: false,
        sealed: false,
        stopping: false,
        flushed_at: Instant::now(),
        started_at: epoch_ms(),
        epoch: 0,
    });
    if !tail_accepts(buf, frame) {
        return Ok(());
    }
    push_frame(buf, &path, frame, bytes)
}

/// Write one frame only if it still belongs to `epoch`. False when a newer turn
/// replaced this tail, or Stop already sealed it. Nothing is published then.
pub fn append_epoch(data_dir: &Path, id: &str, frame: &LiveFrame, epoch: u64) -> Result<bool> {
    if epoch == 0 {
        return Ok(false);
    }
    let key = safe_id(id)?.to_string();
    let path = live_path(data_dir, id)?;
    let bytes = encode_frame(frame)?;
    let mut map = lock_tails();
    let Some(buf) = map.get_mut(&key) else {
        return Ok(false);
    };
    if buf.epoch != epoch || !tail_accepts(buf, frame) {
        return Ok(false);
    }
    push_frame(buf, &path, frame, bytes)?;
    Ok(true)
}

/// A sealed tail drops everything. A tail that is stopping still takes the
/// worker's `done` or `error`, and nothing else.
fn tail_accepts(buf: &TailBuf, frame: &LiveFrame) -> bool {
    if buf.sealed || buf.finished {
        return false;
    }
    !buf.stopping || finished(frame)
}

fn push_frame(buf: &mut TailBuf, path: &Path, frame: &LiveFrame, bytes: Vec<u8>) -> Result<()> {
    buf.frames.push(frame.clone());
    buf.finished = finished(frame);
    let due = buf.flushed_at.elapsed() >= FLUSH_AFTER || buf.pending.len() + bytes.len() > 8 * 1024;
    let force = !matches!(frame, LiveFrame::Delta { .. }) || due;
    buf.pending.extend(bytes);
    if force {
        flush_pending(path, buf)?;
    }
    Ok(())
}

pub fn append_server_epoch(
    data_dir: &Path,
    id: &str,
    frame: &ServerFrame,
    epoch: u64,
) -> Result<bool> {
    let Some(live) = Option::<LiveFrame>::from(frame) else {
        return Ok(false);
    };
    append_epoch(data_dir, id, &live, epoch)
}

/// Read every complete frame at or after `from`. A partial frame stays for the next read.
pub fn read_since(data_dir: &Path, id: &str, from: u64) -> Result<(Vec<LiveFrame>, u64)> {
    let path = live_path(data_dir, id)?;
    flush_id(data_dir, id)?;
    read_file_since(&path, from)
}

/// True when the tail was written recently and has not finished.
pub fn active(data_dir: &Path, id: &str, fresh_for: Duration) -> Result<bool> {
    let key = safe_id(id)?.to_string();
    if let Some(buf) = lock_tails().get(&key) {
        if buf.finished || buf.stopping || buf.sealed {
            return Ok(false);
        }
        if !buf.frames.is_empty() || !buf.pending.is_empty() || buf.started_at > 0 {
            return Ok(true);
        }
    }
    let path = live_path(data_dir, id)?;
    let meta = match fs::metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    if meta.len() == 0 {
        return Ok(false);
    }
    let fresh = meta
        .modified()
        .ok()
        .and_then(|at| at.elapsed().ok())
        .is_some_and(|age| age <= fresh_for);
    if !fresh {
        return Ok(false);
    }
    // Cold process: one scan, then the in-memory flag answers the next poll.
    // A buffer created while that scan ran is left alone.
    let read_len = meta.len();
    let (frames, _) = read_file_since(&path, 0)?;
    Ok(store_cold_tail(&path, &key, frames, read_len))
}

fn store_cold_tail(path: &Path, key: &str, frames: Vec<LiveFrame>, read_len: u64) -> bool {
    let done = frames.iter().any(finished);
    let mut map = lock_tails();
    if let Some(buf) = map.get(key) {
        if buf.finished {
            return false;
        }
        return !buf.frames.is_empty() || !buf.pending.is_empty() || buf.started_at > 0;
    }
    // `begin` may have replaced the file after this scan started.
    let same = fs::metadata(path).is_ok_and(|meta| meta.len() == read_len);
    if !same {
        return false;
    }
    let running = !done;
    map.insert(
        key.to_string(),
        TailBuf {
            pending: Vec::new(),
            frames,
            finished: done,
            stopping: false,
            sealed: false,
            flushed_at: Instant::now(),
            started_at: 0,
            epoch: 0,
        },
    );
    running
}

/// Frames already written for a turn. A follower that already has a cursor should
/// call `read_since` instead of this.
pub fn replay(data_dir: &Path, id: &str) -> Result<Vec<LiveFrame>> {
    let key = safe_id(id)?.to_string();
    flush_id(data_dir, id)?;
    if let Some(buf) = lock_tails().get(&key) {
        if !buf.frames.is_empty() || buf.finished {
            return Ok(buf.frames.clone());
        }
    }
    read_since(data_dir, id, 0).map(|(frames, _)| frames)
}

/// What a client that joins mid-turn should paint.
/// Earlier tokens are already in the saved transcript. The open tail is only
/// the text after the latest tool status, plus when this turn began.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveResume {
    pub started_at: u64,
    pub status: String,
    pub text: String,
    pub command: String,
    pub description: String,
}

pub fn resume(data_dir: &Path, id: &str) -> Result<Option<LiveResume>> {
    if !active(data_dir, id, Duration::from_secs(20))? {
        return Ok(None);
    }
    let frames = replay(data_dir, id)?;
    if frames.iter().any(finished) {
        return Ok(None);
    }
    let mut status = String::new();
    let mut text = String::new();
    let mut command = String::new();
    let mut description = String::new();
    for frame in frames {
        match frame {
            LiveFrame::Delta { text: chunk } => {
                command.clear();
                description.clear();
                text.push_str(&chunk);
            }
            LiveFrame::Status { text: label } => {
                command.clear();
                description.clear();
                status = label;
                text.clear();
            }
            LiveFrame::ShellApproval {
                command: next,
                description: why,
            } => {
                command = next;
                description = why;
            }
            LiveFrame::Done { .. } | LiveFrame::Error { .. } => return Ok(None),
            LiveFrame::StartTask { .. } | LiveFrame::TaskStarted { .. } => {
                command.clear();
                description.clear();
            }
        }
    }
    Ok(Some(LiveResume {
        started_at: turn_started_at(data_dir, id)?,
        status,
        text,
        command,
        description,
    }))
}

fn turn_started_at(data_dir: &Path, id: &str) -> Result<u64> {
    let key = safe_id(id)?.to_string();
    if let Some(buf) = lock_tails().get(&key) {
        if buf.started_at > 0 {
            return Ok(buf.started_at);
        }
    }
    let path = live_path(data_dir, id)?;
    Ok(file_birth_ms(&path).unwrap_or(0))
}

fn file_birth_ms(path: &Path) -> Option<u64> {
    let meta = fs::metadata(path).ok()?;
    let at = meta.created().ok().or_else(|| meta.modified().ok())?;
    at.duration_since(UNIX_EPOCH)
        .ok()
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(0))
}

fn read_file_since(path: &Path, from: u64) -> Result<(Vec<LiveFrame>, u64)> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), from)),
        Err(err) => return Err(err.into()),
    };
    let len = file.metadata()?.len();
    // A cursor past the end means the file was replaced. Skipping to `len`
    // would drop frames written after the truncate and before this poll.
    let from = if from > len { 0 } else { from };
    file.seek(SeekFrom::Start(from))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    let mut frames = Vec::new();
    let mut used = 0usize;
    while used < buf.len() {
        match decode_frame::<LiveFrame>(&buf[used..]) {
            Ok((frame, size)) => {
                frames.push(frame);
                used += size;
            }
            Err(_) => break,
        }
    }
    Ok((frames, from + used as u64))
}

fn finished(frame: &LiveFrame) -> bool {
    matches!(frame, LiveFrame::Done { .. } | LiveFrame::Error { .. })
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn chat(text: &str) -> Conversation {
        Conversation {
            id: "c1".into(),
            title: "Hi".into(),
            created_at: "t".into(),
            updated_at: "t".into(),
            kind: "chat".into(),
            messages: vec![serde_json::json!({ "role": "assistant", "content": text })],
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
        }
    }

    #[test]
    fn a_second_reader_sees_frames_written_after_it_started() {
        let root = tempfile::tempdir().unwrap();
        begin(root.path(), "c1").unwrap();
        append(root.path(), "c1", &LiveFrame::Delta { text: "Hel".into() }).unwrap();
        let (first, cursor) = read_since(root.path(), "c1", 0).unwrap();
        assert_eq!(first, vec![LiveFrame::Delta { text: "Hel".into() }]);
        append(root.path(), "c1", &LiveFrame::Delta { text: "lo".into() }).unwrap();
        append(
            root.path(),
            "c1",
            &LiveFrame::Done {
                conversation: chat("Hello"),
            },
        )
        .unwrap();
        let (rest, _) = read_since(root.path(), "c1", cursor).unwrap();
        assert_eq!(rest[0], LiveFrame::Delta { text: "lo".into() });
        assert!(matches!(rest[1], LiveFrame::Done { .. }));
        assert!(!active(root.path(), "c1", Duration::from_secs(30)).unwrap());
    }

    #[test]
    fn a_partial_frame_is_not_returned() {
        let root = tempfile::tempdir().unwrap();
        begin(root.path(), "c1").unwrap();
        let path = live_path(root.path(), "c1").unwrap();
        fs::write(&path, [0, 0, 0, 20]).unwrap();
        let (frames, cursor) = read_since(root.path(), "c1", 0).unwrap();
        assert!(frames.is_empty());
        assert_eq!(cursor, 0);
    }

    #[test]
    fn begin_drops_the_previous_tail() {
        let root = tempfile::tempdir().unwrap();
        append(root.path(), "c1", &LiveFrame::Delta { text: "old".into() }).unwrap();
        begin(root.path(), "c1").unwrap();
        let (frames, _) = read_since(root.path(), "c1", 0).unwrap();
        assert!(frames.is_empty());
    }

    #[test]
    fn a_late_frame_from_the_old_turn_does_not_join_the_new_one() {
        let root = tempfile::tempdir().unwrap();
        let id = "epoch-replaces-the-tail";
        let first = begin(root.path(), id).unwrap();
        append(root.path(), id, &LiveFrame::Delta { text: "map".into() }).unwrap();
        let second = begin(root.path(), id).unwrap();
        assert!(second > first);
        assert_eq!(current_epoch(id), second);
        assert!(!append_epoch(
            root.path(),
            id,
            &LiveFrame::Delta { text: "map".into() },
            first,
        )
        .unwrap());
        let (frames, _) = read_since(root.path(), id, 0).unwrap();
        assert!(frames.is_empty());
        assert!(append_epoch(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "pong".into(),
            },
            second,
        )
        .unwrap());
        let (frames, _) = read_since(root.path(), id, 0).unwrap();
        assert_eq!(
            frames,
            vec![LiveFrame::Delta {
                text: "pong".into()
            }]
        );
    }

    #[test]
    fn a_cursor_past_the_end_rereads_the_replaced_file() {
        let root = tempfile::tempdir().unwrap();
        let id = "replaced-tail";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "old-turn-frame".into(),
            },
        )
        .unwrap();
        let (_, cursor) = read_since(root.path(), id, 0).unwrap();
        assert!(cursor > 0);
        begin(root.path(), id).unwrap();
        append(root.path(), id, &LiveFrame::Delta { text: "new".into() }).unwrap();
        let (frames, next) = read_since(root.path(), id, cursor).unwrap();
        assert_eq!(frames, vec![LiveFrame::Delta { text: "new".into() }]);
        assert!(next > 0 && next < cursor);
    }

    #[test]
    fn a_cold_load_does_not_replace_a_live_buffer() {
        let root = tempfile::tempdir().unwrap();
        let id = "cold-keep";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "stale".into(),
            },
        )
        .unwrap();
        let path = live_path(root.path(), id).unwrap();
        let read_len = fs::metadata(&path).unwrap().len();
        lock_tails().remove(id);
        lock_tails().insert(
            id.to_string(),
            TailBuf {
                pending: Vec::new(),
                frames: vec![LiveFrame::Delta {
                    text: "live".into(),
                }],
                finished: false,
                stopping: false,
                sealed: false,
                flushed_at: Instant::now(),
                started_at: 0,
                epoch: 0,
            },
        );
        assert!(store_cold_tail(
            &path,
            id,
            vec![LiveFrame::Delta {
                text: "stale".into()
            }],
            read_len,
        ));
        let kept = lock_tails().get(id).unwrap().frames.clone();
        assert_eq!(
            kept,
            vec![LiveFrame::Delta {
                text: "live".into()
            }]
        );
        lock_tails().remove(id);
    }

    #[test]
    fn a_quiet_command_rejoins_without_the_tokens_already_saved() {
        let root = tempfile::tempdir().unwrap();
        let id = "quiet-command";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "already saved".into(),
            },
        )
        .unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Status {
                text: "Running Regenerate map".into(),
            },
        )
        .unwrap();
        let snap = resume(root.path(), id).unwrap().expect("still running");
        assert_eq!(snap.status, "Running Regenerate map");
        assert_eq!(snap.text, "");
        assert!(snap.started_at > 0);
        assert!(active(root.path(), id, Duration::from_millis(1)).unwrap());
        append(
            root.path(),
            id,
            &LiveFrame::Done {
                conversation: chat("done"),
            },
        )
        .unwrap();
        assert!(resume(root.path(), id).unwrap().is_none());
    }

    #[test]
    fn a_released_tail_is_not_still_running() {
        let root = tempfile::tempdir().unwrap();
        begin(root.path(), "released").unwrap();
        append(
            root.path(),
            "released",
            &LiveFrame::Delta { text: "Hel".into() },
        )
        .unwrap();
        assert!(resume(root.path(), "released").unwrap().is_some());
        release("released");
        assert!(resume(root.path(), "released").unwrap().is_none());
    }

    #[test]
    fn a_sealed_tail_stays_finished_when_a_late_frame_arrives() {
        let root = tempfile::tempdir().unwrap();
        let id = "sealed-tail";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Status {
                text: "Running Run the rewritten map generator".into(),
            },
        )
        .unwrap();
        assert!(resume(root.path(), id).unwrap().is_some());
        seal(id);
        append(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "late".into(),
            },
        )
        .unwrap();
        assert!(resume(root.path(), id).unwrap().is_none());
    }

    #[test]
    fn stop_keeps_the_final_transcript_and_drops_a_late_token() {
        let root = tempfile::tempdir().unwrap();
        let id = "stop-then-done";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Status {
                text: "Running Resolve libxrender and libffi deb URLs".into(),
            },
        )
        .unwrap();
        stop_tail(id);
        assert!(resume(root.path(), id).unwrap().is_none());
        append(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "late".into(),
            },
        )
        .unwrap();
        let epoch = current_epoch(id);
        assert!(!append_epoch(
            root.path(),
            id,
            &LiveFrame::Delta {
                text: "late".into(),
            },
            epoch,
        )
        .unwrap());
        assert!(append_epoch(
            root.path(),
            id,
            &LiveFrame::Done {
                conversation: chat("done"),
            },
            epoch,
        )
        .unwrap());
        assert!(resume(root.path(), id).unwrap().is_none());
    }

    #[test]
    fn a_finished_tail_does_not_take_a_second_error() {
        let root = tempfile::tempdir().unwrap();
        let id = "one-error-frame";
        begin(root.path(), id).unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Error {
                message: "overloaded".into(),
            },
        )
        .unwrap();
        append(
            root.path(),
            id,
            &LiveFrame::Error {
                message: "overloaded".into(),
            },
        )
        .unwrap();
        let (frames, _) = read_since(root.path(), id, 0).unwrap();
        let errors = frames
            .iter()
            .filter(|frame| matches!(frame, LiveFrame::Error { .. }))
            .count();
        assert_eq!(errors, 1, "{frames:?}");
    }
}
