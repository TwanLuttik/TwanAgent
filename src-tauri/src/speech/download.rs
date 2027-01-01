//! Resumable, checksummed model downloads from Hugging Face.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::catalog::{
    catalog_model, file_len, model_path, model_status, partial_path, speech_dir, unknown,
    ModelStatus, SpeechModel,
};
use crate::error::{Error, Result};

const CANCELLED: &str = "Download cancelled.";

const HF_HOSTS: &[&str] = &[
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "cdn-lfs-us-1.huggingface.co",
];

pub fn download_url(model: &SpeechModel) -> String {
    format!(
        "https://huggingface.co/{}/resolve/{}/{}?download=true",
        model.repo, model.revision, model.file
    )
}

pub fn host_allowed(host: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if HF_HOSTS.iter().any(|allowed| host == *allowed) {
        return true;
    }
    // Current Hub resolve URLs redirect to the Xet CDN, for example us.aws.cdn.hf.co.
    host.ends_with(".hf.co") || host == "hf.co"
}

fn http_client() -> &'static reqwest::Client {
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
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Resolves once `stop` is set.
async fn stopped(stop: &AtomicBool) {
    while !stop.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The server answered a range request with the rest of the file from `from`.
pub(super) fn continues_from(status: u16, content_range: Option<&str>, from: u64) -> bool {
    from > 0
        && status == 206
        && content_range.is_some_and(|range| range.trim().starts_with(&format!("bytes {from}-")))
}

pub(super) fn sha256_of(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(hex::encode(hash.finalize()));
        }
        hash.update(&buf[..n]);
    }
}

/// Downloads a model, continuing an unfinished file. Stopping keeps what arrived.
pub async fn download_model(
    data_dir: &Path,
    id: &str,
    stop: &AtomicBool,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf> {
    let model = catalog_model(id).ok_or_else(unknown)?;
    let path = model_path(data_dir, model.id)?;
    if model_status(data_dir, model.id)? == ModelStatus::Ready {
        on_progress(model.bytes, model.bytes);
        return Ok(path);
    }
    fs::create_dir_all(speech_dir(data_dir))?;
    // Only a file of the wrong size is still here.
    let _ = fs::remove_file(&path);
    let partial = partial_path(&path);
    let mut have = file_len(&partial);
    if have >= model.bytes {
        let _ = fs::remove_file(&partial);
        have = 0;
    }
    let mut request = http_client().get(download_url(model));
    if have > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
    }
    let failed = |err: reqwest::Error| Error::Other(format!("Could not download the voice model: {err}"));
    let mut resp = tokio::select! {
        resp = request.send() => resp.map_err(failed)?,
        _ = stopped(stop) => return Err(Error::Other(CANCELLED.into())),
    };
    if !resp.status().is_success() {
        let status = resp.status();
        if status.as_u16() == 416 {
            let _ = fs::remove_file(&partial);
        }
        return Err(Error::Other(format!("Could not download the voice model ({status}).")));
    }
    let range = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok());
    let resume = continues_from(resp.status().as_u16(), range, have);
    let mut file = if resume {
        OpenOptions::new().append(true).open(&partial)?
    } else {
        File::create(&partial)?
    };
    let mut received = if resume { have } else { 0 };
    on_progress(received, model.bytes);
    loop {
        let next = tokio::select! {
            next = resp.chunk() => next.map_err(failed)?,
            _ = stopped(stop) => return Err(Error::Other(CANCELLED.into())),
        };
        let Some(chunk) = next else { break };
        file.write_all(&chunk)?;
        received += chunk.len() as u64;
        if received > model.bytes {
            drop(file);
            let _ = fs::remove_file(&partial);
            return Err(Error::Other("The voice model download was larger than expected.".into()));
        }
        on_progress(received, model.bytes);
    }
    file.flush()?;
    drop(file);
    if fs::metadata(&partial)?.len() != model.bytes {
        let _ = fs::remove_file(&partial);
        return Err(Error::Other("The voice model download did not match the expected size.".into()));
    }
    let checked = partial.clone();
    if crate::state::run_blocking(move || sha256_of(&checked)).await? != model.sha256 {
        let _ = fs::remove_file(&partial);
        return Err(Error::Other("The voice model download was damaged. Try again.".into()));
    }
    fs::rename(&partial, &path)?;
    Ok(path)
}
