//! Transcripts of long audio and video files, one piece at a time.

use std::path::Path;

use serde::Serialize;
use transcribe_cpp::CancelToken;

use super::audio::{cut_point, loud_level, AudioReader, RATE};
use super::engine::{Engine, Job, MAX_PIECE, STOPPED};
use super::text::join;
use crate::error::{Error, Result};

/// A paragraph in the transcript covers about this much audio.
const PARAGRAPH_MS: u64 = 60_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileTranscript {
    pub text: String,
    pub duration_ms: u64,
}

fn ms(samples: u64) -> u64 {
    samples * 1000 / RATE as u64
}

pub(super) fn stamp(ms: u64) -> String {
    let s = ms / 1000;
    if s >= 3600 {
        format!("[{}:{:02}:{:02}]", s / 3600, s / 60 % 60, s % 60)
    } else {
        format!("[{}:{:02}]", s / 60, s % 60)
    }
}

#[derive(Default)]
pub(super) struct Paragraphs {
    done: Vec<(u64, String)>,
}

impl Paragraphs {
    pub fn push(&mut self, at: u64, text: &str) {
        if text.is_empty() {
            return;
        }
        match self.done.last_mut() {
            Some((start, body)) if at - *start < PARAGRAPH_MS => join(body, text),
            _ => self.done.push((at, text.to_string())),
        }
    }

    /// A short recording needs no timestamps.
    pub fn finish(self) -> String {
        if let [(_, only)] = self.done.as_slice() {
            return only.clone();
        }
        self.done
            .iter()
            .map(|(at, body)| format!("{} {body}", stamp(*at)))
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// Each piece is its own job, so dictation can run in between.
pub(super) fn transcribe_file(
    engine: &Engine,
    mut job: Job,
    path: &Path,
    cancel: &CancelToken,
    mut progress: impl FnMut(u64, u64),
) -> Result<FileTranscript> {
    let mut reader = AudioReader::file(path)?;
    let total = reader.total_ms;
    progress(0, total);
    let mut buffer = Vec::new();
    let mut read = 0u64;
    let mut level = 0f32;
    let mut out = Paragraphs::default();
    loop {
        if cancel.is_cancelled() {
            return Err(Error::Other(STOPPED.into()));
        }
        let more = reader.fill(&mut buffer, MAX_PIECE + 1)?;
        if buffer.is_empty() {
            break;
        }
        let cut = if buffer.len() > MAX_PIECE { cut_point(&buffer, MAX_PIECE) } else { buffer.len() };
        let rest = buffer.split_off(cut);
        let piece = std::mem::replace(&mut buffer, rest);
        let here = loud_level(&piece);
        // Files often hold a second, quieter speaker.
        let heard = engine.run(job.clone(), piece, level * 0.4, cancel.clone())?;
        if !heard.text.is_empty() {
            if job.model.picks_language && super::catalog::language_for(job.model, &job.options.language).is_none() {
                job.options.language = heard.language;
            }
            out.push(ms(read), &heard.text);
        }
        // One loud bang should not hide a quiet speaker for the rest of the file.
        level = here.max(level * 0.8);
        read += cut as u64;
        progress(ms(read), if total > 0 { total.max(ms(read)) } else { 0 });
        if !more && buffer.is_empty() {
            break;
        }
    }
    if read == 0 {
        return Err(Error::Other("The recording was empty.".into()));
    }
    Ok(FileTranscript { text: out.finish(), duration_ms: ms(read) })
}
