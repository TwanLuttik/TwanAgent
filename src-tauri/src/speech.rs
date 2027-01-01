use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::appdb;
use crate::error::{Error, Result};
use crate::state::AppState;

const SETTING_KEY: &str = "speech.model";
const DEFAULT_ID: &str = "tiny.en";
const LANGUAGE_KEY: &str = "speech.language";
const TRANSLATE_KEY: &str = "speech.translate";
const VOCABULARY_KEY: &str = "speech.vocabulary";
/// The recorder stops itself at five minutes. The margin covers a late timer.
const MAX_CLIP_SECONDS: f32 = 310.0;
const SAMPLE_RATE: u32 = 16_000;
const TRANSCRIPT_CAP: usize = 12_000;
const VOCABULARY_CAP: usize = 600;
const CANCELLED: &str = "Download cancelled.";

const HF_HOSTS: &[&str] = &[
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "cdn-lfs-us-1.huggingface.co",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpeechModel {
    pub id: &'static str,
    pub label: &'static str,
    pub file: &'static str,
    pub bytes: u64,
    pub english: bool,
}

pub const SPEECH_MODELS: &[SpeechModel] = &[
    SpeechModel {
        id: "tiny.en",
        label: "Tiny English",
        file: "ggml-tiny.en.bin",
        bytes: 77_704_715,
        english: true,
    },
    SpeechModel {
        id: "base.en",
        label: "Base English",
        file: "ggml-base.en.bin",
        bytes: 147_964_211,
        english: true,
    },
    SpeechModel {
        id: "small.en",
        label: "Small English",
        file: "ggml-small.en.bin",
        bytes: 487_614_201,
        english: true,
    },
    SpeechModel {
        id: "tiny",
        label: "Tiny multilingual",
        file: "ggml-tiny.bin",
        bytes: 77_691_713,
        english: false,
    },
    SpeechModel {
        id: "base",
        label: "Base multilingual",
        file: "ggml-base.bin",
        bytes: 147_951_465,
        english: false,
    },
    SpeechModel {
        id: "small",
        label: "Small multilingual",
        file: "ggml-small.bin",
        bytes: 487_601_967,
        english: false,
    },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelStatus {
    Missing,
    Partial,
    Ready,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeechModelInfo {
    pub id: String,
    pub label: String,
    pub file: String,
    pub bytes: u64,
    pub english: bool,
    pub status: ModelStatus,
    /// Bytes on disk, including an unfinished download.
    pub stored: u64,
}

#[derive(Debug, Clone, Serialize)]
struct DownloadEvent {
    id: String,
    received: u64,
    total: u64,
    done: bool,
}

#[derive(Clone)]
pub struct SpeechEngine {
    loaded: Arc<Mutex<Option<LoadedModel>>>,
    /// Downloads in flight. Setting the flag stops one.
    downloads: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

struct LoadedModel {
    id: String,
    ctx: whisper_rs::WhisperContext,
}

impl SpeechEngine {
    pub fn new() -> Self {
        Self {
            loaded: Arc::new(Mutex::new(None)),
            downloads: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

pub fn catalog_model(id: &str) -> Option<&'static SpeechModel> {
    let id = id.trim();
    SPEECH_MODELS.iter().find(|model| model.id == id)
}

pub fn normalize_model_id(id: &str) -> &'static str {
    catalog_model(id)
        .map(|model| model.id)
        .unwrap_or(DEFAULT_ID)
}

pub fn speech_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("speech")
}

pub fn model_path(data_dir: &Path, id: &str) -> Result<PathBuf> {
    let model = catalog_model(id).ok_or_else(|| Error::Other("Unknown voice model.".into()))?;
    let name = model.file;
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err(Error::Other("Unknown voice model.".into()));
    }
    let dir = speech_dir(data_dir);
    let path = dir.join(name);
    if path.parent() != Some(dir.as_path()) {
        return Err(Error::Other("Unknown voice model.".into()));
    }
    Ok(path)
}

pub fn model_status(data_dir: &Path, id: &str) -> Result<ModelStatus> {
    let path = model_path(data_dir, id)?;
    let model = catalog_model(id).ok_or_else(|| Error::Other("Unknown voice model.".into()))?;
    status_for(&path, model.bytes)
}

fn status_for(path: &Path, expected: u64) -> Result<ModelStatus> {
    let partial = partial_path(path);
    if path.is_file() {
        let len = fs::metadata(path)?.len();
        if len == expected {
            return Ok(ModelStatus::Ready);
        }
        return Ok(ModelStatus::Partial);
    }
    if partial.is_file() {
        return Ok(ModelStatus::Partial);
    }
    Ok(ModelStatus::Missing)
}

fn partial_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| format!("{}.partial", name.to_string_lossy()))
        .unwrap_or_else(|| "model.partial".into());
    path.with_file_name(name)
}

pub fn list_models(data_dir: &Path) -> Result<Vec<SpeechModelInfo>> {
    SPEECH_MODELS
        .iter()
        .map(|model| {
            Ok(SpeechModelInfo {
                id: model.id.into(),
                label: model.label.into(),
                file: model.file.into(),
                bytes: model.bytes,
                english: model.english,
                status: model_status(data_dir, model.id)?,
                stored: stored_bytes(&model_path(data_dir, model.id)?),
            })
        })
        .collect()
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn stored_bytes(path: &Path) -> u64 {
    file_len(path) + file_len(&partial_path(path))
}

fn model_info(data_dir: &Path, id: &str) -> Result<SpeechModelInfo> {
    list_models(data_dir)?
        .into_iter()
        .find(|row| row.id == id)
        .ok_or_else(|| Error::Other("Unknown voice model.".into()))
}

/// Remove a model and any unfinished download of it.
pub fn remove_model(data_dir: &Path, id: &str) -> Result<()> {
    let path = model_path(data_dir, id)?;
    for file in [partial_path(&path), path] {
        match fs::remove_file(file) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
    }
    Ok(())
}

pub fn download_url(model: &SpeechModel) -> String {
    format!(
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{}?download=true",
        model.file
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
            .timeout(Duration::from_secs(60 * 30))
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
fn continues_from(status: u16, content_range: Option<&str>, from: u64) -> bool {
    from > 0
        && status == 206
        && content_range.is_some_and(|range| range.trim().starts_with(&format!("bytes {from}-")))
}

/// Downloads a model, continuing an unfinished file. Stopping keeps what arrived.
pub async fn download_model(
    data_dir: &Path,
    id: &str,
    stop: &AtomicBool,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf> {
    let model = catalog_model(id).ok_or_else(|| Error::Other("Unknown voice model.".into()))?;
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
    let mut resp = tokio::select! {
        resp = request.send() => resp.map_err(|err| Error::Other(format!("Could not download the voice model: {err}")))?,
        _ = stopped(stop) => return Err(Error::Other(CANCELLED.into())),
    };
    if !resp.status().is_success() {
        let status = resp.status();
        if status.as_u16() == 416 {
            let _ = fs::remove_file(&partial);
        }
        return Err(Error::Other(format!(
            "Could not download the voice model ({status})."
        )));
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
            next = resp.chunk() => next.map_err(|err| Error::Other(format!("Could not download the voice model: {err}")))?,
            _ = stopped(stop) => return Err(Error::Other(CANCELLED.into())),
        };
        let Some(chunk) = next else { break };
        file.write_all(&chunk)?;
        received += chunk.len() as u64;
        if received > model.bytes {
            drop(file);
            let _ = fs::remove_file(&partial);
            return Err(Error::Other(
                "The voice model download was larger than expected.".into(),
            ));
        }
        on_progress(received, model.bytes);
    }
    file.flush()?;
    drop(file);
    let len = fs::metadata(&partial)?.len();
    if len != model.bytes {
        let _ = fs::remove_file(&partial);
        return Err(Error::Other(
            "The voice model download did not match the expected size.".into(),
        ));
    }
    fs::rename(&partial, &path)?;
    Ok(path)
}

pub fn clean_transcript(text: &str) -> String {
    let mut stripped = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        stripped.push_str(&rest[..start]);
        let after = &rest[start..];
        if let Some(end) = after.find(']') {
            let token = &after[..=end];
            if is_timestamp_token(token) || is_blank_token(token) {
                stripped.push(' ');
                rest = &after[end + 1..];
                continue;
            }
        }
        stripped.push('[');
        rest = &rest[start + 1..];
    }
    stripped.push_str(rest);
    let trimmed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() || is_blank_phrase(&trimmed) || only_sound_marks(&trimmed) {
        return String::new();
    }
    trimmed.chars().take(TRANSCRIPT_CAP).collect()
}

fn is_timestamp_token(token: &str) -> bool {
    token.starts_with('[') && token.ends_with(']') && token.contains("-->")
}

/// Whisper writes sounds it hears as `[MUSIC]` or `[ Silence ]`.
fn is_blank_token(token: &str) -> bool {
    let inner = token.trim_matches(['[', ']']).trim();
    if inner.is_empty() || inner.len() > 40 {
        return false;
    }
    let shouted = inner.chars().any(char::is_alphabetic)
        && inner.chars().all(|c| c.is_uppercase() || matches!(c, ' ' | '_' | '-'));
    shouted || is_sound_word(inner)
}

fn is_sound_word(text: &str) -> bool {
    const SOUNDS: &[&str] = &[
        "blank audio", "blank_audio", "silence", "music", "noise", "static", "inaudible",
        "cough", "coughs", "coughing", "sigh", "sighs", "laughs", "laughter", "laughing",
        "breathing", "clicking", "typing", "keyboard clicking", "background noise",
        "clears throat", "throat clearing", "applause", "wind", "beep", "beeping",
    ];
    let lower = text.trim().to_lowercase();
    SOUNDS.contains(&lower.as_str()) || lower.ends_with(" music") || lower.ends_with(" noise")
}

/// Nothing but marks such as `(music)`, `*coughs*` or `♪`, or bare punctuation.
fn only_sound_marks(text: &str) -> bool {
    let mut close: Option<char> = None;
    for c in text.chars() {
        match close {
            Some(end) if c == end => close = None,
            Some(_) => {}
            None => match c {
                '(' => close = Some(')'),
                '[' => close = Some(']'),
                '*' => close = Some('*'),
                c if c.is_alphanumeric() => return false,
                _ => {}
            },
        }
    }
    close.is_none()
}

fn is_blank_phrase(text: &str) -> bool {
    text.eq_ignore_ascii_case("[BLANK_AUDIO]") || text.eq_ignore_ascii_case("(blank audio)")
}

pub fn decode_to_pcm(bytes: &[u8], filename: &str) -> Result<Vec<f32>> {
    if bytes.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    if !audio_extension_ok(filename) {
        return Err(Error::Other("This recording format cannot be read.".into()));
    }
    let samples = decode_samples(bytes)?;
    if samples.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    let seconds = samples.len() as f32 / SAMPLE_RATE as f32;
    if seconds > MAX_CLIP_SECONDS {
        return Err(Error::Other("Keep a dictation under 5 minutes.".into()));
    }
    Ok(samples)
}

fn audio_extension_ok(filename: &str) -> bool {
    let lower = filename.trim().to_ascii_lowercase();
    lower.ends_with(".wav")
        || lower.ends_with(".mp3")
        || lower.ends_with(".ogg")
        || lower.ends_with(".m4a")
        || lower.ends_with(".aac")
        || lower.ends_with(".mp4")
}

fn decode_samples(bytes: &[u8]) -> Result<Vec<f32>> {
    use symphonia::core::codecs::audio::AudioDecoderOptions;
    use symphonia::core::formats::{probe::Hint, FormatOptions, TrackType};
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;

    let cursor = Cursor::new(bytes.to_vec());
    let source = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut format = symphonia::default::get_probe()
        .probe(
            &Hint::new(),
            source,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|_| Error::Other("Could not read the recording.".into()))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| Error::Other("Could not read the recording.".into()))?;
    let track_id = track.id;
    let audio = match &track.codec_params {
        Some(symphonia::core::codecs::CodecParameters::Audio(params)) => params.clone(),
        _ => return Err(Error::Other("Could not read the recording.".into())),
    };
    let rate = audio
        .sample_rate
        .ok_or_else(|| Error::Other("Could not read the recording.".into()))?;
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&audio, &AudioDecoderOptions::default())
        .map_err(|_| Error::Other("Could not read the recording.".into()))?;
    let mut pcm = Vec::<f32>::new();
    loop {
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            Err(symphonia::core::errors::Error::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(_) => break,
        };
        if packet.track_id != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(_) => continue,
        };
        append_mono(&mut pcm, &decoded);
    }
    Ok(resample_linear(&pcm, rate, SAMPLE_RATE))
}

fn append_mono(pcm: &mut Vec<f32>, decoded: &symphonia::core::audio::GenericAudioBufferRef<'_>) {
    use symphonia::core::audio::GenericAudioBufferRef;
    match decoded {
        GenericAudioBufferRef::U8(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::S8(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::U16(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::S16(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::U24(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::S24(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::U32(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::S32(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::F32(buf) => mix_planes(pcm, buf),
        GenericAudioBufferRef::F64(buf) => mix_planes(pcm, buf),
    }
}

fn mix_planes<S>(pcm: &mut Vec<f32>, buf: &symphonia::core::audio::AudioBuffer<S>)
where
    S: symphonia::core::audio::sample::Sample,
    f32: symphonia::core::audio::conv::FromSample<S>,
{
    use symphonia::core::audio::conv::FromSample;
    use symphonia::core::audio::Audio;
    let frames = Audio::frames(buf);
    let planes = Audio::num_planes(buf);
    if frames == 0 || planes == 0 {
        return;
    }
    for frame in 0..frames {
        let mut sum = 0f32;
        for plane in 0..planes {
            let Some(samples) = Audio::plane(buf, plane) else {
                continue;
            };
            sum += f32::from_sample(samples[frame]);
        }
        pcm.push(sum / planes as f32);
    }
}

fn resample_linear(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if input.is_empty() || from == 0 || to == 0 {
        return Vec::new();
    }
    if from == to {
        return input.to_vec();
    }
    let out_len = ((input.len() as u64) * to as u64 / from as u64) as usize;
    if out_len == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(out_len);
    let scale = from as f64 / to as f64;
    let last = input.len() - 1;
    if scale > 1.0 {
        // Averaging each span keeps high tones from folding into the speech band.
        for i in 0..out_len {
            let start = ((i as f64 * scale) as usize).min(last);
            let end = (((i + 1) as f64 * scale) as usize).clamp(start + 1, input.len());
            let span = &input[start..end];
            out.push(span.iter().sum::<f32>() / span.len() as f32);
        }
        return out;
    }
    for i in 0..out_len {
        let pos = i as f64 * scale;
        let idx = pos.floor() as usize;
        let frac = (pos - idx as f64) as f32;
        let a = input[idx.min(last)];
        let b = input[(idx + 1).min(last)];
        out.push(a + (b - a) * frac);
    }
    out
}

/// Loudness of each 20 ms of audio.
const FRAME: usize = (SAMPLE_RATE / 50) as usize;

fn frame_levels(pcm: &[f32]) -> Vec<f32> {
    pcm.chunks(FRAME)
        .map(|frame| (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt())
        .collect()
}

/// Cut the silence around speech and lift a quiet voice. `None` when nothing was said,
/// because Whisper invents words for silence.
fn prepare_clip(pcm: &[f32]) -> Option<Vec<f32>> {
    let levels = frame_levels(pcm);
    let mut sorted = levels.clone();
    sorted.sort_by(f32::total_cmp);
    let loud = *sorted.get(sorted.len().saturating_sub(1) * 95 / 100)?;
    let peak = sorted.last().copied().unwrap_or(0.0);
    if peak < 0.0015 {
        return None;
    }
    let floor = sorted[sorted.len() / 10];
    let gate = (floor * 2.5).min(loud * 0.5).max(loud * 0.06).max(0.001);
    let first = levels.iter().position(|level| *level >= gate)?;
    let last = levels.iter().rposition(|level| *level >= gate)?;
    let pad = 15; // 300 ms
    let start = first.saturating_sub(pad) * FRAME;
    let end = ((last + 1 + pad) * FRAME).min(pcm.len());
    let mut clip = pcm[start..end].to_vec();
    let top = clip.iter().fold(0f32, |top, s| top.max(s.abs()));
    if top > 0.0 && top < 0.5 {
        let gain = (0.7 / top).min(12.0);
        clip.iter_mut().for_each(|s| *s *= gain);
    }
    // Whisper skips clips shorter than a second.
    let least = (SAMPLE_RATE as usize) * 5 / 4;
    if clip.len() < least {
        clip.resize(least, 0.0);
    }
    Some(clip)
}

#[derive(Debug, Default, Clone, PartialEq)]
struct SpeechOptions {
    model: String,
    /// A language code, or empty to detect it.
    language: String,
    translate: bool,
    vocabulary: String,
}

fn speech_options(data_dir: &Path) -> SpeechOptions {
    let Ok(conn) = appdb::open(data_dir) else {
        return SpeechOptions {
            model: DEFAULT_ID.into(),
            ..Default::default()
        };
    };
    let read = |key: &str| {
        appdb::get_setting(&conn, key)
            .ok()
            .flatten()
            .unwrap_or_default()
    };
    SpeechOptions {
        model: normalize_model_id(&read(SETTING_KEY)).into(),
        language: read(LANGUAGE_KEY).trim().to_lowercase(),
        translate: read(TRANSLATE_KEY).trim() == "on",
        vocabulary: read(VOCABULARY_KEY),
    }
}

/// The chosen model, or another downloaded one when that is missing.
fn usable_model(data_dir: &Path, chosen: &str) -> Result<&'static SpeechModel> {
    let ready = |model: &&SpeechModel| matches!(model_status(data_dir, model.id), Ok(ModelStatus::Ready));
    catalog_model(chosen)
        .filter(ready)
        .or_else(|| SPEECH_MODELS.iter().rev().find(ready))
        .ok_or_else(|| Error::Other("Download a voice model in Settings.".into()))
}

/// `None` lets Whisper detect the language and then transcribe it.
fn language_for(model: &SpeechModel, chosen: &str) -> Option<&'static str> {
    if model.english {
        return Some("en");
    }
    if chosen.is_empty() || chosen == "auto" || chosen.contains('\0') {
        return None;
    }
    whisper_rs::get_lang_id(chosen).and_then(whisper_rs::get_lang_str)
}

/// Names and terms as a hint Whisper leans toward.
fn vocabulary_prompt(raw: &str) -> String {
    let terms: Vec<String> = raw
        .split([',', '\n', ';'])
        .map(|term| term.replace('\0', "").split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|term| !term.is_empty())
        .collect();
    let joined: String = terms.join(", ").chars().take(VOCABULARY_CAP).collect();
    if joined.is_empty() {
        joined
    } else {
        format!("{joined}.")
    }
}

fn worker_threads() -> i32 {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    (cores.saturating_sub(2)).clamp(2, 8) as i32
}

fn load_model<'a>(
    slot: &'a mut Option<LoadedModel>,
    data_dir: &Path,
    model: &SpeechModel,
) -> Result<&'a LoadedModel> {
    if slot.as_ref().map(|loaded| loaded.id != model.id).unwrap_or(true) {
        let path = model_path(data_dir, model.id)?;
        // Free the old model before the next one takes memory.
        *slot = None;
        let ctx = whisper_rs::WhisperContext::new_with_params(
            path.to_string_lossy().as_ref(),
            whisper_rs::WhisperContextParameters::new(),
        )
        .map_err(|err| Error::Other(format!("Could not load the voice model: {err}")))?;
        *slot = Some(LoadedModel {
            id: model.id.into(),
            ctx,
        });
    }
    slot.as_ref()
        .ok_or_else(|| Error::Other("Could not load the voice model.".into()))
}

fn transcribe_pcm(engine: &SpeechEngine, data_dir: &Path, pcm: &[f32]) -> Result<String> {
    if pcm.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    let options = speech_options(data_dir);
    let model = usable_model(data_dir, &options.model)?;
    let Some(clip) = prepare_clip(pcm) else {
        return Ok(String::new());
    };
    let mut slot = engine.loaded.lock().unwrap_or_else(|err| err.into_inner());
    let loaded = load_model(&mut slot, data_dir, model)?;
    run_whisper(&loaded.ctx, model, &options, &clip)
}

fn run_whisper(
    ctx: &whisper_rs::WhisperContext,
    model: &SpeechModel,
    options: &SpeechOptions,
    clip: &[f32],
) -> Result<String> {
    let mut state = ctx
        .create_state()
        .map_err(|err| Error::Other(format!("Could not transcribe: {err}")))?;
    let mut params =
        whisper_rs::FullParams::new(whisper_rs::SamplingStrategy::Greedy { best_of: 2 });
    params.set_n_threads(worker_threads());
    params.set_translate(options.translate && !model.english);
    params.set_no_context(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    // `set_detect_language` would stop after detecting, without any text.
    params.set_language(language_for(model, &options.language));
    let prompt = vocabulary_prompt(&options.vocabulary);
    if !prompt.is_empty() {
        params.set_initial_prompt(&prompt);
    }
    state
        .full(params, clip)
        .map_err(|err| Error::Other(format!("Could not transcribe: {err}")))?;
    let count = state.full_n_segments();
    let mut text = String::new();
    for index in 0..count {
        let Some(segment) = state.get_segment(index) else {
            continue;
        };
        let piece = segment
            .to_str_lossy()
            .map_err(|err| Error::Other(format!("Could not transcribe: {err}")))?;
        let piece = clean_transcript(&piece);
        if piece.is_empty() {
            continue;
        }
        if !text.is_empty() && !unspaced(&text) {
            text.push(' ');
        }
        text.push_str(&piece);
    }
    Ok(clean_transcript(&text))
}

/// Chinese and Japanese put no spaces between sentences.
fn unspaced(text: &str) -> bool {
    text.chars()
        .last()
        .is_some_and(|c| matches!(c, '\u{3000}'..='\u{30ff}' | '\u{4e00}'..='\u{9fff}' | '\u{ff00}'..='\u{ffef}'))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct MicrophoneInfo {
    pub ready: bool,
    pub exe: String,
    pub reason: String,
}

#[tauri::command(rename_all = "snake_case")]
pub fn microphone_info() -> MicrophoneInfo {
    let exe = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    let ready = microphone_usage_declared();
    let reason = if ready {
        "NSMicrophoneUsageDescription is present.".into()
    } else {
        "NSMicrophoneUsageDescription is missing. macOS aborts microphone access.".into()
    };
    let info = MicrophoneInfo { ready, exe, reason };
    if !info.ready {
        log_microphone(&info);
    }
    info
}

fn log_microphone(info: &MicrophoneInfo) {
    let Ok(dir) = std::env::current_exe() else {
        return;
    };
    let _ = dir;
    if let Some(dir) = app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let line = format!(
            "{} ready={} exe={} {}\n",
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            info.ready,
            info.exe,
            info.reason
        );
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("crash.log"))
            .and_then(|mut file| {
                use std::io::Write;
                file.write_all(line.as_bytes())
            });
    }
}

fn app_log_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME")?;
    let base = std::path::PathBuf::from(home).join("Library/Logs/TwanAgent");
    Some(base)
}

#[tauri::command(rename_all = "snake_case")]
pub fn microphone_ready() -> bool {
    microphone_info().ready
}

fn microphone_usage_declared() -> bool {
    // Only macOS needs the declaration.
    if !cfg!(target_os = "macos") {
        return true;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    if let Some(info) = bundle_info_plist(&exe) {
        if let Ok(text) = std::fs::read_to_string(info) {
            return text.contains("NSMicrophoneUsageDescription");
        }
    }
    embedded_plist_has_microphone(&exe)
}

fn bundle_info_plist(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let mut info = exe.to_path_buf();
    if !info.components().any(|part| part.as_os_str() == "Contents") {
        return None;
    }
    while info.file_name().is_some_and(|name| name != "Contents") {
        if !info.pop() {
            return None;
        }
    }
    info.push("Info.plist");
    Some(info)
}

fn embedded_plist_has_microphone(path: &std::path::Path) -> bool {
    let Ok(data) = std::fs::read(path) else {
        return false;
    };
    if data.len() < 32 || u32::from_le_bytes(data[0..4].try_into().unwrap_or([0; 4])) != 0xFEEDFACF
    {
        return false;
    }
    let ncmds = u32::from_le_bytes(data[16..20].try_into().unwrap_or([0; 4])) as usize;
    let mut offset = 32usize;
    for _ in 0..ncmds {
        if offset + 8 > data.len() {
            return false;
        }
        let cmd = u32::from_le_bytes(data[offset..offset + 4].try_into().unwrap());
        let cmdsize = u32::from_le_bytes(data[offset + 4..offset + 8].try_into().unwrap()) as usize;
        if cmd == 0x19 && data.get(offset + 8..offset + 14) == Some(b"__TEXT") {
            let nsects =
                u32::from_le_bytes(data[offset + 64..offset + 68].try_into().unwrap_or([0; 4]))
                    as usize;
            let mut sect = offset + 72;
            for _ in 0..nsects {
                let name = data.get(sect..sect + 16).unwrap_or_default();
                if name.starts_with(b"__info_plist") {
                    let size =
                        u64::from_le_bytes(data[sect + 40..sect + 48].try_into().unwrap_or([0; 8]))
                            as usize;
                    let fileoff =
                        u32::from_le_bytes(data[sect + 48..sect + 52].try_into().unwrap_or([0; 4]))
                            as usize;
                    let blob = data.get(fileoff..fileoff + size).unwrap_or_default();
                    return blob
                        .windows(b"NSMicrophoneUsageDescription".len())
                        .any(|w| w == b"NSMicrophoneUsageDescription");
                }
                sect += 80;
            }
        }
        offset += cmdsize;
    }
    false
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_models(state: State<'_, AppState>) -> Result<Vec<SpeechModelInfo>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || list_models(&data_dir)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_download(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<SpeechModelInfo> {
    let model = catalog_model(&id).ok_or_else(|| Error::Other("Unknown voice model.".into()))?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut active = state
            .speech
            .downloads
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if active.contains_key(model.id) {
            return Err(Error::Other(
                "That voice model is already downloading.".into(),
            ));
        }
        active.insert(model.id.into(), stop.clone());
    }
    let data_dir = state.data_dir.clone();
    let app_for_progress = app.clone();
    let model_id = model.id.to_string();
    let mut shown = None::<Instant>;
    let result = download_model(&data_dir, model.id, &stop, |received, total| {
        // Chunks arrive far faster than a progress bar needs.
        if shown.is_some_and(|at| at.elapsed() < Duration::from_millis(120)) {
            return;
        }
        shown = Some(Instant::now());
        let _ = app_for_progress.emit(
            "speech-download",
            DownloadEvent {
                id: model_id.clone(),
                received,
                total,
                done: false,
            },
        );
    })
    .await;
    state
        .speech
        .downloads
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .remove(model.id);
    result?;
    let _ = app.emit(
        "speech-download",
        DownloadEvent {
            id: model.id.into(),
            received: model.bytes,
            total: model.bytes,
            done: true,
        },
    );
    model_info(&data_dir, model.id)
}

/// Stops a download. What arrived stays for the next try.
#[tauri::command(rename_all = "snake_case")]
pub fn speech_cancel_download(state: State<'_, AppState>, id: String) {
    let active = state.speech.downloads.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(stop) = active.get(id.trim()) {
        stop.store(true, Ordering::Relaxed);
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn speech_remove(state: State<'_, AppState>, id: String) -> Result<SpeechModelInfo> {
    let model = catalog_model(&id).ok_or_else(|| Error::Other("Unknown voice model.".into()))?;
    let data_dir = state.data_dir.clone();
    let engine = state.speech.clone();
    crate::state::run_blocking(move || {
        let busy = engine
            .downloads
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .contains_key(model.id);
        if busy {
            return Err(Error::Other("Stop the download first.".into()));
        }
        let mut slot = engine.loaded.lock().unwrap_or_else(|err| err.into_inner());
        if slot.as_ref().is_some_and(|loaded| loaded.id == model.id) {
            *slot = None;
        }
        remove_model(&data_dir, model.id)?;
        model_info(&data_dir, model.id)
    })
    .await
}

/// Loads the model while the user is still speaking.
#[tauri::command(rename_all = "snake_case")]
pub async fn speech_prepare(state: State<'_, AppState>) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let engine = state.speech.clone();
    crate::state::run_blocking(move || {
        let model = usable_model(&data_dir, &speech_options(&data_dir).model)?;
        let mut slot = engine.loaded.lock().unwrap_or_else(|err| err.into_inner());
        load_model(&mut slot, &data_dir, model).map(|_| ())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn transcribe(
    state: State<'_, AppState>,
    bytes_base64: String,
    filename: String,
) -> Result<String> {
    let data_dir = state.data_dir.clone();
    let engine = state.speech.clone();
    crate::state::run_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(bytes_base64.trim())
            .map_err(|_| Error::Other("Could not read the recording.".into()))?;
        let pcm = decode_to_pcm(&bytes, &filename)?;
        transcribe_pcm(&engine, &data_dir, &pcm)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::embedded_plist_has_microphone;
    use super::*;
    use std::io::Write;

    #[test]
    fn embedded_plist_detects_the_microphone_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("twanagent");
        let mut macho = vec![0u8; 32 + 72 + 80 + 64];
        macho[0..4].copy_from_slice(&0xFEEDFACFu32.to_le_bytes());
        macho[16..20].copy_from_slice(&1u32.to_le_bytes());
        let cmd_at = 32;
        macho[cmd_at..cmd_at + 4].copy_from_slice(&0x19u32.to_le_bytes());
        macho[cmd_at + 4..cmd_at + 8].copy_from_slice(&(72 + 80u32).to_le_bytes());
        macho[cmd_at + 8..cmd_at + 14].copy_from_slice(b"__TEXT");
        macho[cmd_at + 64..cmd_at + 68].copy_from_slice(&1u32.to_le_bytes());
        let sect = cmd_at + 72;
        macho[sect..sect + 12].copy_from_slice(b"__info_plist");
        let blob = b"<?xml NSMicrophoneUsageDescription </plist>";
        let fileoff = (sect + 80) as u32;
        macho[sect + 40..sect + 48].copy_from_slice(&(blob.len() as u64).to_le_bytes());
        macho[sect + 48..sect + 52].copy_from_slice(&fileoff.to_le_bytes());
        let start = fileoff as usize;
        macho.resize(start + blob.len(), 0);
        macho[start..start + blob.len()].copy_from_slice(blob);
        std::fs::write(&path, &macho).unwrap();
        assert!(embedded_plist_has_microphone(&path));
        macho[start..start + blob.len()].fill(b' ');
        std::fs::write(&path, &macho).unwrap();
        assert!(!embedded_plist_has_microphone(&path));
    }

    #[test]
    fn default_model_is_tiny_english() {
        assert_eq!(normalize_model_id(""), "tiny.en");
        assert_eq!(normalize_model_id("nope"), "tiny.en");
        assert_eq!(normalize_model_id("base.en"), "base.en");
        for model in SPEECH_MODELS {
            assert!(model.file.starts_with("ggml-"));
            assert!(model.file.ends_with(".bin"));
        }
    }

    #[test]
    fn model_path_stays_inside_the_speech_dir() {
        let data = tempfile::tempdir().unwrap();
        let path = model_path(data.path(), "tiny.en").unwrap();
        assert_eq!(path, data.path().join("speech").join("ggml-tiny.en.bin"));
        assert!(model_path(data.path(), "../escape").is_err());
        assert!(model_path(data.path(), "tiny.en/../../x").is_err());
    }

    #[test]
    fn status_is_missing_partial_or_ready() {
        let data = tempfile::tempdir().unwrap();
        assert_eq!(
            model_status(data.path(), "tiny.en").unwrap(),
            ModelStatus::Missing
        );
        let path = model_path(data.path(), "tiny.en").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(partial_path(&path), b"part").unwrap();
        assert_eq!(
            model_status(data.path(), "tiny.en").unwrap(),
            ModelStatus::Partial
        );
        let mut file = File::create(&path).unwrap();
        file.write_all(&vec![0u8; 32]).unwrap();
        assert_eq!(
            model_status(data.path(), "tiny.en").unwrap(),
            ModelStatus::Partial
        );
        fs::remove_file(&path).unwrap();
        fs::remove_file(partial_path(&path)).unwrap();
        let expected = catalog_model("tiny.en").unwrap().bytes;
        // Don't write 74 MB in the unit test. Check the size compare directly.
        assert_eq!(status_for(&path, 0).unwrap(), ModelStatus::Missing);
        fs::write(&path, b"").unwrap();
        assert_eq!(status_for(&path, 0).unwrap(), ModelStatus::Ready);
        assert_ne!(expected, 0);
    }

    #[test]
    fn huggingface_hosts_are_the_only_redirects() {
        assert!(host_allowed("huggingface.co"));
        assert!(host_allowed("cdn-lfs.huggingface.co"));
        assert!(host_allowed("us.aws.cdn.hf.co"));
        assert!(host_allowed("cas-server.xethub.hf.co"));
        assert!(!host_allowed("evil.example"));
        assert!(!host_allowed("huggingface.co.evil.com"));
        assert!(!host_allowed("hf.co.evil.com"));
    }

    #[test]
    fn transcript_cleanup_drops_marks_and_blank_audio() {
        assert_eq!(
            clean_transcript("[00:00:00.000 --> 00:00:01.000] hello   there"),
            "hello there"
        );
        assert_eq!(clean_transcript("[BLANK_AUDIO]"), "");
        assert_eq!(clean_transcript("(blank audio)"), "");
        assert_eq!(clean_transcript("  "), "");
    }

    #[test]
    fn decode_reads_a_generated_wav() {
        let wav = wav_bytes(16_000, &[0.0, 0.25, -0.25, 0.5]);
        let pcm = decode_to_pcm(&wav, "dictation.wav").unwrap();
        assert_eq!(pcm.len(), 4);
        assert!((pcm[1] - 0.25).abs() < 0.02);
        assert!(decode_to_pcm(&[], "dictation.wav").is_err());
        assert!(decode_to_pcm(&wav, "dictation.webm").is_err());
    }

    #[test]
    fn decode_rejects_a_clip_over_five_minutes() {
        let samples = vec![0f32; 16_000 * 311];
        let wav = wav_bytes(16_000, &samples);
        let err = decode_to_pcm(&wav, "long.wav").unwrap_err();
        assert!(err.to_string().contains("5 minutes"));
    }

    #[test]
    fn sound_marks_are_not_speech() {
        assert_eq!(clean_transcript("[MUSIC] hello [ Silence ]"), "hello");
        assert_eq!(clean_transcript("(upbeat music)"), "");
        assert_eq!(clean_transcript("*coughs*"), "");
        assert_eq!(clean_transcript(" . "), "");
        assert_eq!(clean_transcript("Call it (twice)."), "Call it (twice).");
        assert_eq!(clean_transcript("items[0]"), "items[0]");
    }

    #[test]
    fn downloads_resume_only_from_the_right_byte() {
        assert!(continues_from(206, Some("bytes 100-999/1000"), 100));
        assert!(!continues_from(206, Some("bytes 0-999/1000"), 100));
        assert!(!continues_from(200, None, 100));
    }

    #[test]
    fn removing_a_model_clears_its_files() {
        let data = tempfile::tempdir().unwrap();
        let path = model_path(data.path(), "base").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(partial_path(&path), b"part").unwrap();
        assert_eq!(model_info(data.path(), "base").unwrap().stored, 4);
        remove_model(data.path(), "base").unwrap();
        remove_model(data.path(), "base").unwrap();
        assert_eq!(model_status(data.path(), "base").unwrap(), ModelStatus::Missing);
    }

    #[test]
    fn a_missing_choice_falls_back_to_a_downloaded_model() {
        let data = tempfile::tempdir().unwrap();
        let model = catalog_model("tiny").unwrap();
        let path = model_path(data.path(), model.id).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        File::create(&path).unwrap().set_len(model.bytes).unwrap();
        assert_eq!(usable_model(data.path(), "tiny.en").unwrap().id, "tiny");
    }

    #[test]
    fn clips_lose_silence_and_gain_volume() {
        assert!(prepare_clip(&vec![0.0; 32_000]).is_none());
        let mut pcm = vec![0.0f32; 16_000 * 6];
        for (i, s) in pcm[32_000..64_000].iter_mut().enumerate() {
            *s = (i as f32 * 0.1).sin() * 0.1;
        }
        let clip = prepare_clip(&pcm).unwrap();
        assert!(clip.len() > 32_000 && clip.len() < 48_000);
        assert!(clip.iter().any(|s| *s > 0.6));
        let short = prepare_clip(&pcm[32_000..36_000]).unwrap();
        assert!(short.len() >= 16_000);
    }

    #[test]
    fn language_and_vocabulary_settings() {
        let multi = catalog_model("base").unwrap();
        assert_eq!(language_for(multi, "nl"), Some("nl"));
        assert_eq!(language_for(multi, "auto"), None);
        assert_eq!(language_for(multi, "nonsense"), None);
        assert_eq!(language_for(catalog_model("base.en").unwrap(), "nl"), Some("en"));
        assert_eq!(vocabulary_prompt("Tauri,\n TwanAgent ,,"), "Tauri, TwanAgent.");
        assert_eq!(vocabulary_prompt(" "), "");
    }

    /// TWANAGENT_WHISPER_MODEL=... TWANAGENT_WHISPER_WAV=... cargo test -- --ignored --nocapture speak
    #[test]
    #[ignore]
    fn speak_a_sample() {
        let path = std::env::var("TWANAGENT_WHISPER_MODEL").unwrap();
        let wav = fs::read(std::env::var("TWANAGENT_WHISPER_WAV").unwrap()).unwrap();
        let model = SPEECH_MODELS.iter().find(|m| path.ends_with(m.file)).unwrap();
        let ctx = whisper_rs::WhisperContext::new_with_params(&path, Default::default()).unwrap();
        let clip = prepare_clip(&decode_to_pcm(&wav, "a.wav").unwrap()).unwrap();
        let options = SpeechOptions {
            vocabulary: std::env::var("TWANAGENT_WHISPER_WORDS").unwrap_or_default(),
            ..Default::default()
        };
        let began = Instant::now();
        let text = run_whisper(&ctx, model, &options, &clip).unwrap();
        println!("SPOKE {:?}: {text}", began.elapsed());
        assert!(!text.is_empty());
    }

    #[test]
    fn transcribe_without_a_model_asks_for_a_download() {
        let data = tempfile::tempdir().unwrap();
        let engine = SpeechEngine::new();
        let err = transcribe_pcm(&engine, data.path(), &[0.1, 0.2]).unwrap_err();
        assert_eq!(err.to_string(), "Download a voice model in Settings.");
    }

    #[test]
    #[ignore]
    fn transcribe_with_a_local_model() {
        let path = std::env::var("TWANAGENT_WHISPER_MODEL").unwrap();
        let data = tempfile::tempdir().unwrap();
        let dest = model_path(data.path(), "tiny.en").unwrap();
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::copy(path, &dest).unwrap();
        let engine = SpeechEngine::new();
        let text = transcribe_pcm(&engine, data.path(), &vec![0.0; 16_000]).unwrap();
        assert!(text.len() < 200);
    }

    fn wav_bytes(rate: u32, samples: &[f32]) -> Vec<u8> {
        let mut body = Vec::new();
        for sample in samples {
            let clamped = sample.clamp(-1.0, 1.0);
            let value = (clamped * i16::MAX as f32) as i16;
            body.extend_from_slice(&value.to_le_bytes());
        }
        let data_len = body.len() as u32;
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&rate.to_le_bytes());
        out.extend_from_slice(&(rate * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        out.extend(body);
        out
    }
}
