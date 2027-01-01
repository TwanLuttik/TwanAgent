//! Local speech to text for dictation and recordings.

mod audio;
mod capture;
mod catalog;
mod download;
mod engine;
mod file;
mod hex;
mod history;
mod mic;
mod rewrite;
#[cfg(test)]
mod tests;
mod text;

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, State};
use transcribe_cpp::CancelToken;

pub use engine::shutdown;
pub use mic::*;

use catalog::{catalog_model, list_models, model_info, remove_model, unknown, SpeechModelInfo};
use engine::{Engine, Heard, Job};
use file::FileTranscript;
use history::Dictation;
use rewrite::RewriteTarget;
use text::{cap, speech_options, SpeechOptions};

use crate::error::{Error, Result};
use crate::state::{run_blocking, AppState};

#[derive(Debug, Clone, Serialize)]
struct DownloadEvent {
    id: String,
    received: u64,
    total: u64,
    done: bool,
}

#[derive(Debug, Clone, Serialize)]
struct PreviewEvent<'a> {
    id: &'a str,
    settled: &'a str,
    pending: &'a str,
}

#[derive(Debug, Clone, Serialize)]
struct FileEvent<'a> {
    id: &'a str,
    done_ms: u64,
    total_ms: u64,
}

type Slots<T> = Arc<Mutex<HashMap<String, T>>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

#[derive(Clone, Default)]
pub struct SpeechEngine {
    engine: Engine,
    /// Downloads in flight. Setting the flag stops one.
    downloads: Slots<Arc<AtomicBool>>,
    /// File transcriptions and rewrites in flight.
    files: Slots<CancelToken>,
    rewrites: Slots<Arc<AtomicBool>>,
}

impl SpeechEngine {
    pub fn new() -> Self {
        let this = Self::default();
        this.engine.remember();
        this
    }
}

/// Runs before any other thread starts.
pub fn prepare_process() {
    // ggml's Metal tensor kernels garble transcripts on the newest Apple chips.
    #[cfg(target_os = "macos")]
    if std::env::var_os("GGML_METAL_TENSOR_DISABLE").is_none() {
        std::env::set_var("GGML_METAL_TENSOR_DISABLE", "1");
    }
}

fn job_for(data_dir: &Path, context: &[String]) -> Result<Job> {
    Job::new(data_dir, speech_options(data_dir).with_context(context))
}

fn transcribe_pcm(engine: &Engine, data_dir: &Path, pcm: Vec<f32>, context: &[String]) -> Result<String> {
    if pcm.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    let job = job_for(data_dir, context)?;
    if audio::prepare_clip(&pcm).is_none() {
        return Ok(String::new());
    }
    Ok(cap(engine.run(job, pcm, 0.0, CancelToken::new())?.text))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_models(state: State<'_, AppState>) -> Result<Vec<SpeechModelInfo>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || list_models(&data_dir)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_download(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<SpeechModelInfo> {
    let model = catalog_model(&id).ok_or_else(unknown)?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut active = lock(&state.speech.downloads);
        if active.contains_key(model.id) {
            return Err(Error::Other("That voice model is already downloading.".into()));
        }
        active.insert(model.id.into(), stop.clone());
    }
    let data_dir = state.data_dir.clone();
    let mut shown = None::<Instant>;
    let result = download::download_model(&data_dir, model.id, &stop, |received, total| {
        // Chunks arrive far faster than a progress bar needs.
        if shown.is_some_and(|at| at.elapsed() < Duration::from_millis(120)) {
            return;
        }
        shown = Some(Instant::now());
        let _ = app.emit(
            "speech-download",
            DownloadEvent { id: model.id.into(), received, total, done: false },
        );
    })
    .await;
    lock(&state.speech.downloads).remove(model.id);
    result?;
    let _ = app.emit(
        "speech-download",
        DownloadEvent { id: model.id.into(), received: model.bytes, total: model.bytes, done: true },
    );
    model_info(&data_dir, model.id)
}

/// Stops a download. What arrived stays for the next try.
#[tauri::command(rename_all = "snake_case")]
pub fn speech_cancel_download(state: State<'_, AppState>, id: String) {
    if let Some(stop) = lock(&state.speech.downloads).get(id.trim()) {
        stop.store(true, Ordering::Relaxed);
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_remove(state: State<'_, AppState>, id: String) -> Result<SpeechModelInfo> {
    let model = catalog_model(&id).ok_or_else(unknown)?;
    let data_dir = state.data_dir.clone();
    let speech = state.speech.clone();
    run_blocking(move || {
        if lock(&speech.downloads).contains_key(model.id) {
            return Err(Error::Other("Stop the download first.".into()));
        }
        speech.engine.unload(model.id)?;
        remove_model(&data_dir, model.id)?;
        model_info(&data_dir, model.id)
    })
    .await
}

/// Loads the model while the user is still speaking.
#[tauri::command(rename_all = "snake_case")]
pub async fn speech_prepare(state: State<'_, AppState>) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let engine = state.speech.engine.clone();
    run_blocking(move || engine.prepare(job_for(&data_dir, &[])?)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn transcribe(
    state: State<'_, AppState>,
    bytes_base64: String,
    filename: String,
    context: Option<Vec<String>>,
) -> Result<String> {
    let data_dir = state.data_dir.clone();
    let engine = state.speech.engine.clone();
    run_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(bytes_base64.trim())
            .map_err(|_| Error::Other("Could not read the recording.".into()))?;
        let pcm = audio::decode_to_pcm(&bytes, &filename)?;
        transcribe_pcm(&engine, &data_dir, pcm, &context.unwrap_or_default())
    })
    .await
}

/// Opens a dictation that is transcribed while the user talks.
#[tauri::command(rename_all = "snake_case")]
pub async fn speech_stream_start(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    context: Option<Vec<String>>,
) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let engine = state.speech.engine.clone();
    run_blocking(move || {
        let job = job_for(&data_dir, &context.unwrap_or_default())?;
        let name = id.clone();
        engine.listen(
            id,
            job,
            Box::new(move |settled, pending| {
                let _ = app.emit("speech-preview", PreviewEvent { id: &name, settled, pending });
            }),
        )
    })
    .await
}

fn raw_body<'a>(body: &'a InvokeBody) -> Option<Cow<'a, [u8]>> {
    match body {
        InvokeBody::Raw(bytes) => Some(Cow::Borrowed(bytes)),
        // The fallback transport sends bytes as a list of numbers.
        InvokeBody::Json(value) => value
            .as_array()?
            .iter()
            .map(|n| n.as_u64().and_then(|n| u8::try_from(n).ok()))
            .collect::<Option<Vec<u8>>>()
            .map(Cow::Owned),
    }
}

/// One length byte, the stream id, then 16 kHz samples.
fn split_push(body: &[u8]) -> Option<(&str, &[u8])> {
    let (&len, rest) = body.split_first()?;
    let len = len as usize;
    if rest.len() < len {
        return None;
    }
    let (id, pcm) = rest.split_at(len);
    Some((std::str::from_utf8(id).ok()?, pcm))
}

#[tauri::command]
pub fn speech_stream_push(state: State<'_, AppState>, request: Request<'_>) -> Result<()> {
    let unreadable = || Error::Other("Could not read the recording.".into());
    let body = raw_body(request.body()).ok_or_else(unreadable)?;
    let (id, pcm) = split_push(&body).ok_or_else(unreadable)?;
    state.speech.engine.push(id, &audio::pcm_from_bytes(pcm))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_stream_finish(state: State<'_, AppState>, id: String) -> Result<Heard> {
    let engine = state.speech.engine.clone();
    run_blocking(move || engine.finish(&id)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn speech_stream_cancel(state: State<'_, AppState>, id: String) {
    state.speech.engine.cancel(&id);
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_transcribe_file(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> Result<FileTranscript> {
    let data_dir = state.data_dir.clone();
    let speech = state.speech.clone();
    run_blocking(move || {
        let job = job_for(&data_dir, &[])?;
        let cancel = CancelToken::new();
        lock(&speech.files).insert(id.clone(), cancel.clone());
        let result = file::transcribe_file(
            &speech.engine,
            job,
            &PathBuf::from(path.trim()),
            &cancel,
            |done_ms, total_ms| {
                let _ = app.emit("speech-file", FileEvent { id: &id, done_ms, total_ms });
            },
        );
        lock(&speech.files).remove(&id);
        result
    })
    .await
}

/// Stops a file transcription or a rewrite.
#[tauri::command(rename_all = "snake_case")]
pub fn speech_cancel(state: State<'_, AppState>, id: String) {
    if let Some(cancel) = lock(&state.speech.files).get(&id) {
        cancel.cancel();
    }
    if let Some(cancel) = lock(&state.speech.rewrites).get(&id) {
        cancel.store(true, Ordering::Relaxed);
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_rewrite(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    text: String,
    context: Option<Vec<String>>,
    target: RewriteTarget,
) -> Result<String> {
    let data_dir = state.data_dir.clone();
    let options: SpeechOptions =
        run_blocking(move || Ok(speech_options(&data_dir).with_context(&context.unwrap_or_default())))
            .await?;
    let cancel = Arc::new(AtomicBool::new(false));
    let slots = state.speech.rewrites.clone();
    lock(&slots).insert(id.clone(), cancel.clone());
    let result = rewrite::rewrite(app, text, options.terms(), target, cancel).await;
    lock(&slots).remove(&id);
    result
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_history(state: State<'_, AppState>) -> Result<Vec<Dictation>> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || history::list(&data_dir, chrono::Utc::now().timestamp_millis())).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_history_add(state: State<'_, AppState>, text: String, raw: String) -> Result<()> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || {
        history::add(&data_dir, &cap(text), &cap(raw), chrono::Utc::now().timestamp_millis())
    })
    .await
}

/// Without an id, clears the whole history.
#[tauri::command(rename_all = "snake_case")]
pub async fn speech_history_remove(state: State<'_, AppState>, id: Option<i64>) -> Result<()> {
    let data_dir = state.data_dir.clone();
    run_blocking(move || history::remove(&data_dir, id)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_screenshot(window: tauri::Window) -> Result<Option<String>> {
    let shot = run_blocking(capture::screenshot).await?;
    if shot.is_some() {
        let _ = window.set_focus();
    }
    Ok(shot)
}

/// Path of an installed Hex command.
#[tauri::command(rename_all = "snake_case")]
pub async fn speech_find_hex() -> Result<Option<String>> {
    run_blocking(|| Ok(hex::find())).await
}
