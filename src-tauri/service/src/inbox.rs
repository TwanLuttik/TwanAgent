//! Frames for the resident server where there is no fifo.
//!
//! A sender drops one file per frame into `<data>/serve.inbox`. The folder sits inside the
//! private data folder, so only this user can write there. Each frame still carries the token.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::error::{Error, Result};
use crate::keys::KeyFile;

const MAX_FRAME: u64 = 8_000_004;

fn dir(data: &Path) -> PathBuf {
    data.join("serve.inbox")
}

fn stop_file(data: &Path) -> PathBuf {
    data.join("serve.stop")
}

/// Clear what an earlier process left behind.
pub(crate) fn prepare(data: &Path) -> Result<()> {
    let dir = dir(data);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir)?;
    crate::private_dir(&dir);
    let _ = fs::remove_file(stop_file(data));
    Ok(())
}

/// Ask the resident process to exit.
#[cfg(any(windows, test))]
pub(crate) fn request_stop(data: &Path) -> Result<()> {
    fs::write(stop_file(data), b"stop")?;
    Ok(())
}

pub(crate) fn clear_stop(data: &Path) {
    let _ = fs::remove_file(stop_file(data));
}

/// Answer waiting frames until a stop is asked for.
pub(crate) fn serve(data: &Path, keys: &KeyFile) -> Result<()> {
    let dir = dir(data);
    loop {
        if stop_file(data).exists() {
            clear_stop(data);
            return Ok(());
        }
        answer_waiting(&dir, data, keys);
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn answer_waiting(dir: &Path, data: &Path, keys: &KeyFile) {
    let Ok(entries) = fs::read_dir(dir) else {
        let _ = fs::create_dir_all(dir);
        return;
    };
    let mut waiting: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "frame"))
        .collect();
    waiting.sort();
    for path in waiting {
        let fits = fs::metadata(&path).is_ok_and(|meta| meta.len() <= MAX_FRAME);
        let bytes = if fits { fs::read(&path).unwrap_or_default() } else { Vec::new() };
        let _ = fs::remove_file(&path);
        let mut reply = Vec::new();
        if fits {
            let _ = crate::session::serve_projects(data, keys, &mut bytes.as_slice(), &mut reply);
        }
        let partial = path.with_extension("part");
        if fs::write(&partial, &reply).is_ok() {
            let _ = fs::rename(&partial, path.with_extension("reply"));
        }
    }
}

/// Hand one frame to the resident process and wait for its answer.
pub(crate) fn send(data: &Path, frame: &[u8], timeout: Duration) -> Result<Vec<u8>> {
    let dir = dir(data);
    if !dir.is_dir() {
        return Err(Error::Other("the server is not taking frames".into()));
    }
    let name = format!("{:016}-{}", chrono::Utc::now().timestamp_millis(), uuid::Uuid::new_v4().simple());
    let path = dir.join(name);
    let (partial, waiting, reply) = (
        path.with_extension("tmp"),
        path.with_extension("frame"),
        path.with_extension("reply"),
    );
    fs::write(&partial, frame)?;
    crate::private_file(&partial);
    fs::rename(&partial, &waiting)?;
    let started = Instant::now();
    loop {
        if let Ok(bytes) = fs::read(&reply) {
            let _ = fs::remove_file(&reply);
            return Ok(bytes);
        }
        if started.elapsed() > timeout {
            let _ = fs::remove_file(&waiting);
            return Err(Error::Other("the server did not answer".into()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_reaches_the_resident_and_stop_ends_it() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().to_path_buf();
        fs::write(data.join("auth-token"), "abc\n").unwrap();
        prepare(&data).unwrap();
        let served = data.clone();
        let server = std::thread::spawn(move || serve(&served, &KeyFile::in_dir(&served)).unwrap());
        let ask = |token: &str| {
            let frame = crate::encode_frame(&serde_json::json!({
                "project": "", "token": token, "frame": {"type": "cancel_turn", "id": "none"}
            }))
            .unwrap();
            let reply = send(&data, &frame, Duration::from_secs(10)).unwrap();
            crate::decode_frame::<crate::ServerFrame>(&reply).unwrap().0
        };
        assert!(matches!(ask("wrong"), crate::ServerFrame::Error { .. }));
        assert!(!matches!(ask("abc"), crate::ServerFrame::Error { .. }));
        request_stop(&data).unwrap();
        server.join().unwrap();
    }
}
