//! Cleaning raw model output and reading the saved voice settings.

use std::path::Path;

use super::catalog::normalize_model_id;
use crate::appdb;

const SETTING_KEY: &str = "speech.model";
const LANGUAGE_KEY: &str = "speech.language";
const TRANSLATE_KEY: &str = "speech.translate";
const VOCABULARY_KEY: &str = "speech.vocabulary";
pub(super) const TRANSCRIPT_CAP: usize = 12_000;
const VOCABULARY_CAP: usize = 600;
/// Project names added after the user's own terms. Long lists blur the hint.
const CONTEXT_CAP: usize = 400;

pub fn clean_transcript(text: &str) -> String {
    cap(tidy(text))
}

pub(super) fn cap(text: String) -> String {
    text.chars().take(TRANSCRIPT_CAP).collect()
}

/// `clean_transcript` without the length limit.
pub(super) fn tidy(text: &str) -> String {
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
        rest = &after[1..];
    }
    stripped.push_str(rest);
    let trimmed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() || is_blank_phrase(&trimmed) || only_sound_marks(&trimmed) {
        return String::new();
    }
    trimmed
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

/// Chinese and Japanese put no spaces between sentences.
fn unspaced(text: &str) -> bool {
    text.chars()
        .last()
        .is_some_and(|c| matches!(c, '\u{3000}'..='\u{30ff}' | '\u{4e00}'..='\u{9fff}' | '\u{ff00}'..='\u{ffef}'))
}

pub(super) fn join(text: &mut String, piece: &str) {
    if piece.is_empty() {
        return;
    }
    if !text.is_empty() && !unspaced(text) {
        text.push(' ');
    }
    text.push_str(piece);
}

#[derive(Debug, Default, Clone, PartialEq)]
pub(super) struct SpeechOptions {
    pub model: String,
    /// A language code, or empty to detect it.
    pub language: String,
    pub translate: bool,
    pub vocabulary: Vec<String>,
    /// Names from the open project, after the user's own terms.
    pub context: Vec<String>,
}

pub(super) fn speech_options(data_dir: &Path) -> SpeechOptions {
    let Ok(conn) = appdb::open(data_dir) else {
        return SpeechOptions { model: normalize_model_id("").into(), ..Default::default() };
    };
    let read = |key: &str| appdb::get_setting(&conn, key).ok().flatten().unwrap_or_default();
    SpeechOptions {
        model: normalize_model_id(&read(SETTING_KEY)).into(),
        language: read(LANGUAGE_KEY).trim().to_lowercase(),
        translate: read(TRANSLATE_KEY).trim() == "on",
        vocabulary: vocabulary_terms(read(VOCABULARY_KEY).split([',', '\n', ';']), VOCABULARY_CAP, &[]),
        context: Vec::new(),
    }
}

impl SpeechOptions {
    pub fn with_context(mut self, terms: &[String]) -> Self {
        self.context = vocabulary_terms(terms.iter().map(String::as_str), CONTEXT_CAP, &self.vocabulary);
        self
    }

    pub fn terms(&self) -> Vec<String> {
        self.vocabulary.iter().chain(&self.context).cloned().collect()
    }
}

/// Distinct names and terms, in priority order, within `limit` characters.
pub(super) fn vocabulary_terms<'a>(
    raw: impl Iterator<Item = &'a str>,
    limit: usize,
    skip: &[String],
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut used = 0;
    for term in raw {
        // Models refuse bracketed control tokens.
        let plain: String = term
            .chars()
            .map(|c| if c.is_control() || matches!(c, '<' | '>' | '[' | ']' | '|') { ' ' } else { c })
            .collect();
        let term = plain.split_whitespace().collect::<Vec<_>>().join(" ");
        let lower = term.to_lowercase();
        if term.is_empty() || skip.iter().chain(&out).any(|seen| seen.to_lowercase() == lower) {
            continue;
        }
        used += term.chars().count() + 2;
        if used > limit + 2 {
            break;
        }
        out.push(term);
    }
    out
}

/// Whisper and Qwen sometimes answer noise by reciting the vocabulary they were given.
pub(super) fn echoes_terms(text: &str, terms: &[String]) -> bool {
    let words = |s: &str| -> Vec<String> {
        s.split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .map(str::to_lowercase)
            .collect()
    };
    let said = words(text);
    let given: Vec<String> = terms.iter().flat_map(|term| words(term)).collect();
    terms.len() >= 3 && said.len() >= 3 && given.starts_with(&said)
}
