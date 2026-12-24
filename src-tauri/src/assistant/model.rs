use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

pub const MODEL_FILE: &str = "gemma-4-E2B-skyfall_coreai_4k.litertlm";
pub const MODEL_BYTES: u64 = 3_193_123_456;
pub const MODEL_SHA256: &str = "205e18aeb786ebbc435af080a42545948f90e974969baae90482993c3fc57278";
const MODEL_URL: &str = "https://huggingface.co/KamilPyc/gemma-4-E2B-skyfall-coreai/resolve/3b011f7cc4efee7ea2b7d17cc629ec04f8060104/gemma-4-E2B-skyfall_coreai_4k.litertlm";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelFileStatus {
    Missing,
    Partial,
    Ready,
}

pub fn models_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("assistant").join("models")
}

pub fn model_path(data_dir: &Path) -> PathBuf {
    models_dir(data_dir).join(MODEL_FILE)
}

fn partial_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".partial");
    path.with_file_name(name)
}

pub fn model_progress(data_dir: &Path) -> (ModelFileStatus, u64) {
    let path = model_path(data_dir);
    if file_len(&path) == Some(MODEL_BYTES) {
        return (ModelFileStatus::Ready, MODEL_BYTES);
    }
    let partial = file_len(&partial_path(&path)).unwrap_or(0);
    if partial > 0 {
        return (ModelFileStatus::Partial, partial.min(MODEL_BYTES));
    }
    (ModelFileStatus::Missing, 0)
}

pub async fn download_model(data_dir: &Path, on_progress: impl Fn(u64, u64)) -> Result<PathBuf> {
    let path = model_path(data_dir);
    if model_progress(data_dir).0 == ModelFileStatus::Ready {
        on_progress(MODEL_BYTES, MODEL_BYTES);
        return Ok(path);
    }
    fs::create_dir_all(models_dir(data_dir))?;
    let partial = partial_path(&path);
    let mut start = file_len(&partial).unwrap_or(0);
    if start > MODEL_BYTES {
        let _ = fs::remove_file(&partial);
        start = 0;
    }
    let mut hasher = Sha256::new();
    if start > 0 {
        hash_file(&partial, &mut hasher)?;
    }
    let mut request = http_client().get(MODEL_URL);
    if start > 0 {
        request = request.header("range", format!("bytes={start}-"));
    }
    let mut response = request
        .send()
        .await
        .map_err(|err| Error::Other(format!("Could not download the assistant model: {err}")))?;
    if !response.status().is_success() {
        return Err(Error::Other(format!(
            "Could not download the assistant model ({}).",
            response.status()
        )));
    }
    if start > 0 && response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        hasher = Sha256::new();
        start = 0;
        let _ = fs::remove_file(&partial);
    }
    let mut file = if start > 0 {
        std::fs::OpenOptions::new().append(true).open(&partial)?
    } else {
        File::create(&partial)?
    };
    let mut received = start;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| Error::Other(format!("Could not download the assistant model: {err}")))?
    {
        file.write_all(&chunk)?;
        hasher.update(&chunk);
        received += chunk.len() as u64;
        if received > MODEL_BYTES {
            let _ = fs::remove_file(&partial);
            return Err(Error::Other(
                "The assistant model download was larger than expected.".into(),
            ));
        }
        on_progress(received, MODEL_BYTES);
    }
    file.flush()?;
    drop(file);
    if received != MODEL_BYTES {
        return Err(Error::Other(
            "The assistant model download did not finish.".into(),
        ));
    }
    let got = hex::encode(hasher.finalize());
    if got != MODEL_SHA256 {
        let _ = fs::remove_file(&partial);
        return Err(Error::Other(
            "The assistant model download did not match the pinned hash.".into(),
        ));
    }
    fs::rename(&partial, &path)?;
    Ok(path)
}

fn hash_file(path: &Path, hasher: &mut Sha256) -> Result<()> {
    let mut file = File::open(path)?;
    let mut buf = [0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(())
}

fn file_len(path: &Path) -> Option<u64> {
    fs::metadata(path).ok().map(|meta| meta.len())
}

fn host_allowed(host: &str) -> bool {
    host == "huggingface.co" || host.ends_with(".hf.co") || host == "hf.co"
}

fn http_client() -> &'static reqwest::Client {
    use std::sync::OnceLock;
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                let host = attempt.url().host_str().unwrap_or_default().to_string();
                if host_allowed(&host) {
                    attempt.follow()
                } else {
                    attempt.error(format!("refusing redirect to {host}"))
                }
            }))
            .timeout(Duration::from_secs(60 * 60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_size_file_is_ready() {
        let dir = tempfile::tempdir().unwrap();
        let path = model_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let file = File::create(&path).unwrap();
        file.set_len(MODEL_BYTES).unwrap();
        assert_eq!(model_progress(dir.path()).0, ModelFileStatus::Ready);
    }

    #[test]
    fn a_partial_file_is_not_ready() {
        let dir = tempfile::tempdir().unwrap();
        let path = partial_path(&model_path(dir.path()));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"abc").unwrap();
        let (status, received) = model_progress(dir.path());
        assert_eq!(status, ModelFileStatus::Partial);
        assert_eq!(received, 3);
    }
}
