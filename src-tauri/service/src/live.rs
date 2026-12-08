//! The live tail of a turn.
//!
//! A turn writes each display frame here before it reaches the window that started it.
//! Another window follows the same file, so it sees the text as it is written.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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
    flushed_at: Instant,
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

/// Start a turn. The previous tail is removed so a follower does not replay it.
pub fn begin(data_dir: &Path, id: &str) -> Result<()> {
    let key = safe_id(id)?.to_string();
    let path = live_path(data_dir, id)?;
    // Hold the map lock through the truncate. An append in the gap would
    // create a new buffer and flush it into the file this is about to delete.
    let mut map = lock_tails();
    map.remove(&key);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let _ = fs::remove_file(&path);
    File::create(&path)?;
    drop(map);
    Ok(())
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
        flushed_at: Instant::now(),
    });
    buf.frames.push(frame.clone());
    buf.finished = finished(frame);
    let due = buf.flushed_at.elapsed() >= FLUSH_AFTER || buf.pending.len() + bytes.len() > 8 * 1024;
    let force = !matches!(frame, LiveFrame::Delta { .. }) || due;
    buf.pending.extend(bytes);
    if force {
        flush_pending(&path, buf)?;
    }
    Ok(())
}

pub fn append_server(data_dir: &Path, id: &str, frame: &ServerFrame) -> Result<()> {
    let Some(live) = Option::<LiveFrame>::from(frame) else {
        return Ok(());
    };
    append(data_dir, id, &live)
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
        if buf.finished {
            return Ok(false);
        }
        if !buf.frames.is_empty() || !buf.pending.is_empty() {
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
        return !buf.frames.is_empty() || !buf.pending.is_empty();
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
            flushed_at: Instant::now(),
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
                flushed_at: Instant::now(),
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
}
