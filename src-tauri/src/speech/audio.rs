//! Decoding, resampling, and finding speech and pauses in 16 kHz mono audio.

use std::fs::File;
use std::io::Cursor;
use std::ops::Range;
use std::path::Path;

use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::formats::{probe::Hint, FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;

use crate::error::{Error, Result};

pub(super) const SAMPLE_RATE: u32 = 16_000;
pub(super) const RATE: usize = SAMPLE_RATE as usize;
/// The recorder stops itself at five minutes. The margin covers a late timer.
pub(super) const MAX_CLIP_SAMPLES: usize = RATE * 310;
/// 20 ms of audio.
const FRAME: usize = RATE / 50;

const EXTENSIONS: &[&str] = &["wav", "mp3", "ogg", "oga", "flac", "m4a", "aac", "mp4", "m4v", "mov"];

pub(super) fn too_long() -> Error {
    Error::Other("Keep a dictation under 5 minutes.".into())
}

fn unreadable() -> Error {
    Error::Other("Could not read the recording.".into())
}

fn extension(filename: &str) -> Option<String> {
    let ext = Path::new(filename.trim()).extension()?.to_str()?.to_ascii_lowercase();
    EXTENSIONS.contains(&ext.as_str()).then_some(ext)
}

/// 16-bit little-endian samples.
pub(super) fn pcm_from_bytes(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0)
        .collect()
}

pub fn decode_to_pcm(bytes: &[u8], filename: &str) -> Result<Vec<f32>> {
    if bytes.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    let ext = extension(filename)
        .ok_or_else(|| Error::Other("This recording format cannot be read.".into()))?;
    let mut reader = AudioReader::open(Box::new(Cursor::new(bytes.to_vec())), &ext)?;
    let mut samples = Vec::new();
    while reader.fill(&mut samples, MAX_CLIP_SAMPLES + 1)? {
        if samples.len() > MAX_CLIP_SAMPLES {
            return Err(too_long());
        }
    }
    if samples.is_empty() {
        return Err(Error::Other("The recording was empty.".into()));
    }
    if samples.len() > MAX_CLIP_SAMPLES {
        return Err(too_long());
    }
    Ok(samples)
}

/// Reads a recording a piece at a time, so an hour of audio never sits in memory.
pub(super) struct AudioReader {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track: u32,
    resampler: Resampler,
    raw: Vec<f32>,
    /// Length in milliseconds, or 0 when the file does not say.
    pub total_ms: u64,
}

impl AudioReader {
    pub fn file(path: &Path) -> Result<Self> {
        let ext = extension(&path.to_string_lossy())
            .ok_or_else(|| Error::Other("This recording format cannot be read.".into()))?;
        let file = File::open(path).map_err(|_| Error::Other("Could not open that file.".into()))?;
        Self::open(Box::new(file), &ext)
    }

    fn open(source: Box<dyn MediaSource>, ext: &str) -> Result<Self> {
        let source = MediaSourceStream::new(source, Default::default());
        let mut hint = Hint::new();
        hint.with_extension(ext);
        let format = symphonia::default::get_probe()
            .probe(&hint, source, FormatOptions::default(), MetadataOptions::default())
            .map_err(|_| unreadable())?;
        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| Error::Other("This file has no audio.".into()))?;
        let id = track.id;
        let audio = match &track.codec_params {
            Some(symphonia::core::codecs::CodecParameters::Audio(params)) => params.clone(),
            _ => return Err(unreadable()),
        };
        let rate = audio.sample_rate.filter(|rate| *rate > 0).ok_or_else(unreadable)?;
        let total_ms = match (track.num_frames, track.time_base, track.duration) {
            (Some(frames), _, _) if frames > 0 => frames * 1000 / rate as u64,
            (_, Some(base), Some(span)) => {
                (span.get() as u128 * base.numer.get() as u128 * 1000 / base.denom.get() as u128) as u64
            }
            _ => 0,
        };
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&audio, &AudioDecoderOptions::default())
            .map_err(|_| unreadable())?;
        Ok(Self {
            format,
            decoder,
            track: id,
            resampler: Resampler::new(rate, SAMPLE_RATE),
            raw: Vec::new(),
            total_ms,
        })
    }

    /// Appends until `out` holds `want` samples. False at the end of the file.
    pub fn fill(&mut self, out: &mut Vec<f32>, want: usize) -> Result<bool> {
        while out.len() < want {
            // A damaged tail ends the recording like a clean end does.
            let Ok(Some(packet)) = self.format.next_packet() else {
                self.resampler.finish(out);
                return Ok(false);
            };
            if packet.track_id != self.track {
                continue;
            }
            let Ok(decoded) = self.decoder.decode(&packet) else { continue };
            self.raw.clear();
            append_mono(&mut self.raw, &decoded);
            self.resampler.push(&self.raw, out);
        }
        Ok(true)
    }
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
        let mixed = sum / planes as f32;
        pcm.push(if mixed.is_finite() { mixed.clamp(-1.0, 1.0) } else { 0.0 });
    }
}

/// Changes the sample rate across pieces without seams.
pub(super) struct Resampler {
    from: u64,
    to: u64,
    held: Vec<f32>,
    /// Input index of `held[0]`.
    base: u64,
    /// Output samples produced.
    made: u64,
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        Self { from: from as u64, to: to as u64, held: Vec::new(), base: 0, made: 0 }
    }

    fn start_of(&self, out: u64) -> u64 {
        out * self.from / self.to
    }

    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if self.from == self.to {
            out.extend_from_slice(input);
            return;
        }
        self.held.extend_from_slice(input);
        self.drain(out, false);
    }

    pub fn finish(&mut self, out: &mut Vec<f32>) {
        if self.from != self.to {
            self.drain(out, true);
        }
    }

    fn drain(&mut self, out: &mut Vec<f32>, last: bool) {
        let end = self.base + self.held.len() as u64;
        loop {
            let start = self.start_of(self.made);
            let next = self.start_of(self.made + 1).max(start + 1);
            if self.from > self.to {
                if next > end {
                    break;
                }
                // Averaging each span keeps high tones from folding into the speech band.
                let span = &self.held[(start - self.base) as usize..(next - self.base) as usize];
                out.push(span.iter().sum::<f32>() / span.len() as f32);
            } else {
                if start >= end || (start + 1 >= end && !last) {
                    break;
                }
                let at = (start - self.base) as usize;
                let frac = ((self.made * self.from) % self.to) as f32 / self.to as f32;
                let a = self.held[at];
                let b = *self.held.get(at + 1).unwrap_or(&a);
                out.push(a + (b - a) * frac);
            }
            self.made += 1;
        }
        let used = (self.start_of(self.made).min(end) - self.base) as usize;
        self.held.drain(..used);
        self.base += used as u64;
    }
}

fn frame_levels(pcm: &[f32]) -> Vec<f32> {
    pcm.chunks(FRAME)
        .map(|frame| (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt())
        .collect()
}

/// The level of the louder moments.
pub(super) fn loud_level(pcm: &[f32]) -> f32 {
    let mut levels = frame_levels(pcm);
    levels.sort_by(f32::total_cmp);
    levels.get(levels.len().saturating_sub(1) * 95 / 100).copied().unwrap_or(0.0)
}

/// Cut the silence around speech and lift a quiet voice. `None` when nothing was said,
/// because models invent words for silence.
pub(super) fn prepare_clip(pcm: &[f32]) -> Option<Vec<f32>> {
    prepare_piece(pcm, 0.0)
}

/// `prepare_clip` for one piece of a longer recording whose speech reached `heard`.
/// A piece holding only room noise is dropped.
pub(super) fn prepare_piece(pcm: &[f32], heard: f32) -> Option<Vec<f32>> {
    let levels = frame_levels(pcm);
    let mut sorted = levels.clone();
    sorted.sort_by(f32::total_cmp);
    let loud = *sorted.get(sorted.len().saturating_sub(1) * 95 / 100)?;
    let peak = sorted.last().copied().unwrap_or(0.0);
    if peak < 0.0015 {
        return None;
    }
    if heard > 0.0 {
        let gate = (heard * 0.15).max(0.002);
        // Less than 100 ms near the speaker's level is noise.
        if levels.iter().filter(|level| **level >= gate).count() < 5 {
            return None;
        }
    }
    let floor = sorted[sorted.len() / 10];
    let gate = (floor * 2.5).min(loud * 0.5).max(loud * 0.06).max(0.001).max(heard * 0.06);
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
    // Models skip clips shorter than a second.
    let least = RATE * 5 / 4;
    if clip.len() < least {
        clip.resize(least, 0.0);
    }
    Some(clip)
}

/// The middle of the quietest 200 ms in `range`.
fn quietest(levels: &[f32], range: Range<usize>) -> usize {
    const SPAN: usize = 10;
    let end = range.end.min(levels.len());
    let mut best = (f32::INFINITY, end);
    for at in range.start..end.saturating_sub(SPAN) {
        let sum: f32 = levels[at..at + SPAN].iter().sum();
        if sum < best.0 {
            best = (sum, at + SPAN / 2);
        }
    }
    best.1 * FRAME
}

/// Where to cut a piece that may hold at most `max` samples: the quietest moment of its last third.
pub(super) fn cut_point(pcm: &[f32], max: usize) -> usize {
    let max = max.min(pcm.len()).max(FRAME * 20);
    let levels = frame_levels(&pcm[..max.min(pcm.len())]);
    let frames = levels.len();
    quietest(&levels, frames * 2 / 3..frames).clamp(1, pcm.len().max(1))
}

/// Splits a long clip at quiet moments.
pub(super) fn pieces(pcm: &[f32], max: usize) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut at = 0;
    while pcm.len() - at > max {
        let cut = cut_point(&pcm[at..], max);
        out.push(at..at + cut);
        at += cut;
    }
    out.push(at..pcm.len());
    out
}

/// Finds where a recording in progress can be cut, so earlier speech is transcribed meanwhile.
#[derive(Default)]
pub(super) struct PauseCutter {
    levels: Vec<f32>,
    /// Frame where the open piece starts.
    open: usize,
}

/// Shorter pieces lose context and punctuation.
const MIN_PIECE: usize = 6 * 50;
/// 600 ms without speech.
const PAUSE: usize = 30;

impl PauseCutter {
    /// `pcm` is the whole recording so far. Returns the sample range of a finished piece.
    pub fn next(&mut self, pcm: &[f32], max: usize) -> Option<Range<usize>> {
        let seen = self.levels.len() * FRAME;
        let whole = pcm.len() / FRAME * FRAME;
        if whole > seen {
            self.levels.extend(frame_levels(&pcm[seen..whole]));
        }
        let piece = &self.levels[self.open..];
        if piece.len() < MIN_PIECE + PAUSE {
            return None;
        }
        let limit = max / FRAME;
        let mut cut = None;
        let mut sorted = self.levels.clone();
        sorted.sort_by(f32::total_cmp);
        let loud = sorted[sorted.len() * 95 / 100];
        let floor = sorted[sorted.len() / 10];
        let quiet = (floor * 2.0).max(loud * 0.1).min(loud * 0.4).max(0.002);
        let mut spoken = 0;
        let mut run = 0;
        for (i, level) in piece.iter().take(limit).enumerate() {
            if *level > quiet {
                spoken += 1;
                run = 0;
                continue;
            }
            run += 1;
            if run >= PAUSE && i + 1 >= MIN_PIECE && spoken >= 50 {
                cut = Some(self.open + i + 1 - PAUSE / 2);
                break;
            }
        }
        let end = match cut {
            Some(frame) => frame,
            None if piece.len() >= limit => {
                quietest(&self.levels, self.open + limit * 2 / 3..self.open + limit) / FRAME
            }
            None => return None,
        };
        let range = self.open * FRAME..end * FRAME;
        self.open = end;
        Some(range)
    }

    /// Sample where the unfinished piece starts.
    pub fn open_at(&self) -> usize {
        self.open * FRAME
    }
}
