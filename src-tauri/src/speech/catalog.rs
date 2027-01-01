//! The voice models TwanAgent offers and where their files live.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{Error, Result};

pub(super) const DEFAULT_ID: &str = "parakeet-en";

const ENGLISH: &[&str] = &["en"];
/// Whisper knows nearly a hundred languages.
const ANY: &[&str] = &["*"];
const PARAKEET_V3: &[&str] = &[
    "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt",
    "pl", "pt", "ro", "ru", "sk", "sl", "es", "sv", "uk",
];
const QWEN: &[&str] = &[
    "zh", "en", "yue", "ar", "de", "fr", "es", "pt", "id", "it", "ko", "ru", "th", "vi", "ja",
    "tr", "hi", "ms", "nl", "sv", "da", "fi", "pl", "cs", "fil", "fa", "el", "ro", "hu", "mk",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpeechModel {
    pub id: &'static str,
    pub label: &'static str,
    pub note: &'static str,
    pub file: &'static str,
    pub repo: &'static str,
    pub revision: &'static str,
    pub sha256: &'static str,
    pub bytes: u64,
    /// Language codes, or `*` for nearly any.
    pub languages: &'static [&'static str],
    /// False when the model always hears the language itself.
    pub picks_language: bool,
    pub translate: bool,
    pub streams: bool,
    /// 1 to 3.
    pub speed: u8,
    pub accuracy: u8,
    pub recommended: bool,
}

impl SpeechModel {
    pub fn english(&self) -> bool {
        self.languages == ENGLISH
    }
}

const fn legacy(
    id: &'static str,
    label: &'static str,
    note: &'static str,
    file: &'static str,
    sha256: &'static str,
    bytes: u64,
    multi: bool,
    (speed, accuracy): (u8, u8),
) -> SpeechModel {
    SpeechModel {
        id,
        label,
        note,
        file,
        repo: "ggerganov/whisper.cpp",
        revision: "5359861c739e955e79d9a303bcbc70fb988958b1",
        sha256,
        bytes,
        languages: if multi { ANY } else { ENGLISH },
        picks_language: multi,
        translate: multi,
        streams: false,
        speed,
        accuracy,
        recommended: false,
    }
}

/// In the order a missing choice falls back through.
pub const SPEECH_MODELS: &[SpeechModel] = &[
    SpeechModel {
        id: "parakeet-en",
        label: "Parakeet English",
        note: "Fast and accurate. The best choice for English.",
        file: "parakeet-unified-en-0.6b-Q8_0.gguf",
        repo: "handy-computer/parakeet-unified-en-0.6b-gguf",
        revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
        sha256: "4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795",
        bytes: 731_357_568,
        languages: ENGLISH,
        picks_language: false,
        translate: false,
        streams: true,
        speed: 3,
        accuracy: 3,
        recommended: true,
    },
    SpeechModel {
        id: "parakeet-v3",
        label: "Parakeet v3",
        note: "25 European languages. Hears which one you speak.",
        file: "parakeet-tdt-0.6b-v3-Q8_0.gguf",
        repo: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
        revision: "85ac09ea12fc4b1112fa76810059364bc6adc9de",
        sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
        bytes: 739_508_576,
        languages: PARAKEET_V3,
        picks_language: false,
        translate: false,
        streams: false,
        speed: 3,
        accuracy: 3,
        recommended: true,
    },
    SpeechModel {
        id: "whisper-turbo",
        label: "Whisper Large Turbo",
        note: "Nearly any language. Slower without a GPU.",
        file: "whisper-large-v3-turbo-Q8_0.gguf",
        repo: "handy-computer/whisper-large-v3-turbo-gguf",
        revision: "d222c9f621c1128299248f2ded4d8a1820519780",
        sha256: "d5e65f2b0828802ae2c231673d31982cebe3a778c95d9494a9f3efee6bd17448",
        bytes: 886_381_824,
        languages: ANY,
        picks_language: true,
        translate: false,
        streams: false,
        speed: 2,
        accuracy: 3,
        recommended: false,
    },
    SpeechModel {
        id: "qwen3-asr",
        label: "Qwen3-ASR",
        note: "30 languages, including Chinese. Follows your vocabulary closely.",
        file: "Qwen3-ASR-0.6B-Q8_0.gguf",
        repo: "handy-computer/Qwen3-ASR-0.6B-gguf",
        revision: "e4e16599b900eb0cb36e524514756bb92eb092b7",
        sha256: "f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8",
        bytes: 850_423_456,
        languages: QWEN,
        picks_language: true,
        translate: false,
        streams: false,
        speed: 2,
        accuracy: 2,
        recommended: false,
    },
    legacy(
        "small.en",
        "Whisper Small English",
        "Smaller download. Can be slow on older computers.",
        "ggml-small.en.bin",
        "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
        487_614_201,
        false,
        (1, 2),
    ),
    legacy(
        "small",
        "Whisper Small",
        "Nearly any language, and can translate to English.",
        "ggml-small.bin",
        "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        487_601_967,
        true,
        (1, 2),
    ),
    legacy(
        "base.en",
        "Whisper Base English",
        "Light. Fine for short, everyday notes.",
        "ggml-base.en.bin",
        "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
        147_964_211,
        false,
        (2, 1),
    ),
    legacy(
        "base",
        "Whisper Base",
        "Light, with fair accuracy. Can translate to English.",
        "ggml-base.bin",
        "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        147_951_465,
        true,
        (2, 1),
    ),
    legacy(
        "tiny.en",
        "Whisper Tiny English",
        "Smallest download, but often misses words.",
        "ggml-tiny.en.bin",
        "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f",
        77_704_715,
        false,
        (3, 1),
    ),
    legacy(
        "tiny",
        "Whisper Tiny",
        "Smallest download, but often misses words.",
        "ggml-tiny.bin",
        "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
        77_691_713,
        true,
        (3, 1),
    ),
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
    pub id: &'static str,
    pub label: &'static str,
    pub note: &'static str,
    pub file: &'static str,
    pub bytes: u64,
    pub english: bool,
    pub languages: &'static [&'static str],
    pub picks_language: bool,
    pub translate: bool,
    pub streams: bool,
    pub speed: u8,
    pub accuracy: u8,
    pub recommended: bool,
    pub status: ModelStatus,
    /// Bytes on disk, including an unfinished download.
    pub stored: u64,
}

pub(super) fn unknown() -> Error {
    Error::Other("Unknown voice model.".into())
}

pub fn catalog_model(id: &str) -> Option<&'static SpeechModel> {
    let id = id.trim();
    SPEECH_MODELS.iter().find(|model| model.id == id)
}

pub fn normalize_model_id(id: &str) -> &'static str {
    catalog_model(id).map(|model| model.id).unwrap_or(DEFAULT_ID)
}

pub fn speech_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("speech")
}

pub fn model_path(data_dir: &Path, id: &str) -> Result<PathBuf> {
    let model = catalog_model(id).ok_or_else(unknown)?;
    Ok(speech_dir(data_dir).join(model.file))
}

pub fn model_status(data_dir: &Path, id: &str) -> Result<ModelStatus> {
    let model = catalog_model(id).ok_or_else(unknown)?;
    status_for(&model_path(data_dir, id)?, model.bytes)
}

pub(super) fn status_for(path: &Path, expected: u64) -> Result<ModelStatus> {
    if path.is_file() {
        let len = fs::metadata(path)?.len();
        return Ok(if len == expected { ModelStatus::Ready } else { ModelStatus::Partial });
    }
    if partial_path(path).is_file() {
        return Ok(ModelStatus::Partial);
    }
    Ok(ModelStatus::Missing)
}

pub(super) fn partial_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| format!("{}.partial", name.to_string_lossy()))
        .unwrap_or_else(|| "model.partial".into());
    path.with_file_name(name)
}

/// Only Apple silicon runs the model on the GPU, where live streaming keeps up.
pub(super) const GPU: bool = cfg!(all(target_os = "macos", target_arch = "aarch64"));

pub fn model_info(data_dir: &Path, id: &str) -> Result<SpeechModelInfo> {
    let model = catalog_model(id).ok_or_else(unknown)?;
    let path = model_path(data_dir, id)?;
    Ok(SpeechModelInfo {
        id: model.id,
        label: model.label,
        note: model.note,
        file: model.file,
        bytes: model.bytes,
        english: model.english(),
        languages: model.languages,
        picks_language: model.picks_language,
        translate: model.translate,
        streams: model.streams && GPU,
        speed: model.speed,
        accuracy: model.accuracy,
        recommended: model.recommended,
        status: status_for(&path, model.bytes)?,
        stored: file_len(&path) + file_len(&partial_path(&path)),
    })
}

pub fn list_models(data_dir: &Path) -> Result<Vec<SpeechModelInfo>> {
    SPEECH_MODELS.iter().map(|model| model_info(data_dir, model.id)).collect()
}

pub(super) fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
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

/// The chosen model, or another downloaded one when that is missing.
pub(super) fn usable_model(data_dir: &Path, chosen: &str) -> Result<&'static SpeechModel> {
    let ready = |model: &&SpeechModel| matches!(model_status(data_dir, model.id), Ok(ModelStatus::Ready));
    catalog_model(chosen)
        .filter(ready)
        .or_else(|| SPEECH_MODELS.iter().find(ready))
        .ok_or_else(|| Error::Other("Download a voice model in Settings.".into()))
}

/// The hint the model gets. `None` lets it detect the language.
pub(super) fn language_for(model: &SpeechModel, chosen: &str) -> Option<String> {
    if model.english() {
        return Some("en".into());
    }
    let chosen = chosen.trim();
    let code = (2..=3).contains(&chosen.len()) && chosen.bytes().all(|b| b.is_ascii_lowercase());
    if !model.picks_language || !code {
        return None;
    }
    (model.languages == ANY || model.languages.contains(&chosen)).then(|| chosen.to_string())
}
