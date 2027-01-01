//! One thread owns the loaded model and runs every transcription.
//!
//! A live stream borrows the model's session, so that thread stays inside one
//! dictation from its start to its end. Audio and cancellation reach it through
//! shared state and never wait for the model.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use transcribe_cpp::{
    Backend, CancelToken, Error as Native, Feature, Model, ModelOptions, RunOptions, Session,
    SessionOptions, StreamOptions, Task, TimestampKind,
};

use super::audio::{loud_level, pieces, prepare_clip, prepare_piece, too_long, PauseCutter, MAX_CLIP_SAMPLES, RATE};
use super::catalog::{language_for, model_path, usable_model, SpeechModel, GPU};
use super::text::{cap, clean_transcript, echoes_terms, join, tidy, SpeechOptions};
use crate::error::{Error, Result};

const IDLE_UNLOAD: Duration = Duration::from_secs(10 * 60);
/// A dictation whose page went away.
const ABANDONED: Duration = Duration::from_secs(60);
/// Longer audio is cut at quiet moments. Whisper works in 30 second windows.
pub(super) const MAX_PIECE: usize = RATE * 28;
pub(super) const STOPPED: &str = "Transcription cancelled.";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

fn stopped() -> Error {
    Error::Other(STOPPED.into())
}

fn gone() -> Error {
    Error::Other("The voice engine stopped. Try again.".into())
}

type Reply<T> = Sender<Result<T>>;

#[derive(Clone, Default, Serialize)]
pub struct Heard {
    pub text: String,
    /// Detected or chosen language, empty when unknown.
    pub language: String,
}

#[derive(Clone)]
pub(super) struct Job {
    pub data_dir: PathBuf,
    pub model: &'static SpeechModel,
    pub options: SpeechOptions,
}

impl Job {
    pub fn new(data_dir: &Path, options: SpeechOptions) -> Result<Self> {
        let model = usable_model(data_dir, &options.model)?;
        Ok(Self { data_dir: data_dir.to_path_buf(), model, options })
    }
}

/// Receives the settled and the provisional text of a dictation in progress.
pub(super) type Preview = Box<dyn Fn(&str, &str) + Send + Sync>;

enum Phase {
    Open,
    Finishing(Reply<Heard>),
    Closed,
}

struct LiveState {
    pcm: Vec<f32>,
    phase: Phase,
}

pub(super) struct Live {
    pub id: String,
    state: Mutex<LiveState>,
    cancel: CancelToken,
    preview: Preview,
}

impl Live {
    fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    fn stop(&self) {
        self.cancel.cancel();
        let mut state = lock(&self.state);
        if let Phase::Finishing(reply) = std::mem::replace(&mut state.phase, Phase::Closed) {
            let _ = reply.send(Err(stopped()));
        }
    }

    fn close(&self, result: Result<Heard>) {
        let mut state = lock(&self.state);
        if let Phase::Finishing(reply) = std::mem::replace(&mut state.phase, Phase::Closed) {
            let _ = reply.send(result);
        }
    }

    fn take(&self, into: &mut Vec<f32>) -> bool {
        let state = lock(&self.state);
        into.extend_from_slice(&state.pcm[into.len()..]);
        !matches!(state.phase, Phase::Open)
    }
}

enum Command {
    Prepare(Job, Reply<()>),
    Run { job: Job, pcm: Vec<f32>, heard: f32, cancel: CancelToken, reply: Reply<Heard> },
    Listen(Job, Arc<Live>),
    Wake,
    Unload(Option<String>, Reply<()>),
}

#[derive(Default)]
struct Shared {
    worker: Mutex<Option<Sender<Command>>>,
    live: Mutex<Option<Arc<Live>>>,
    /// The run in progress, so quitting can stop it.
    running: Mutex<Option<CancelToken>>,
    quitting: AtomicBool,
}

/// The engine the app uses, reachable from an exit path that has no app state.
static APP_ENGINE: OnceLock<Engine> = OnceLock::new();

#[derive(Clone, Default)]
pub(super) struct Engine(Arc<Shared>);

impl Engine {
    pub fn remember(&self) {
        let _ = APP_ENGINE.set(self.clone());
    }

    fn send(&self, command: Command) -> Result<()> {
        let mut worker = lock(&self.0.worker);
        if worker.is_none() {
            let (tx, rx) = mpsc::channel();
            let shared = self.0.clone();
            std::thread::Builder::new()
                .name("speech".into())
                .spawn(move || Worker { shared, rx, loaded: None, later: VecDeque::new() }.serve())?;
            *worker = Some(tx);
        }
        worker.as_ref().ok_or_else(gone)?.send(command).map_err(|_| gone())
    }

    fn ask<T>(&self, make: impl FnOnce(Reply<T>) -> Command) -> Result<T> {
        let (tx, rx) = mpsc::channel();
        self.send(make(tx))?;
        rx.recv().map_err(|_| gone())?
    }

    pub fn prepare(&self, job: Job) -> Result<()> {
        self.ask(|reply| Command::Prepare(job, reply))
    }

    pub fn run(&self, job: Job, pcm: Vec<f32>, heard: f32, cancel: CancelToken) -> Result<Heard> {
        self.ask(|reply| Command::Run { job, pcm, heard, cancel, reply })
    }

    pub fn unload(&self, id: &str) -> Result<()> {
        if lock(&self.0.worker).is_none() {
            return Ok(());
        }
        self.ask(|reply| Command::Unload(Some(id.into()), reply))
    }

    /// Starts a dictation. One that is still open is dropped.
    pub fn listen(&self, id: String, job: Job, preview: Preview) -> Result<()> {
        let live = Arc::new(Live {
            id,
            state: Mutex::new(LiveState { pcm: Vec::new(), phase: Phase::Open }),
            cancel: CancelToken::new(),
            preview,
        });
        if let Some(old) = lock(&self.0.live).replace(live.clone()) {
            old.stop();
        }
        self.send(Command::Listen(job, live))
    }

    fn live(&self, id: &str) -> Result<Arc<Live>> {
        lock(&self.0.live)
            .as_ref()
            .filter(|live| live.id == id)
            .cloned()
            .ok_or_else(|| Error::Other("That dictation has ended.".into()))
    }

    pub fn push(&self, id: &str, pcm: &[f32]) -> Result<()> {
        let live = self.live(id)?;
        {
            let mut state = lock(&live.state);
            if !matches!(state.phase, Phase::Open) {
                return Err(Error::Other("That dictation has ended.".into()));
            }
            if state.pcm.len() + pcm.len() > MAX_CLIP_SAMPLES {
                return Err(too_long());
            }
            state.pcm.extend_from_slice(pcm);
        }
        self.send(Command::Wake)
    }

    pub fn finish(&self, id: &str) -> Result<Heard> {
        let live = self.live(id)?;
        let (tx, rx) = mpsc::channel();
        {
            let mut state = lock(&live.state);
            if !matches!(state.phase, Phase::Open) {
                return Err(Error::Other("That dictation has ended.".into()));
            }
            state.phase = Phase::Finishing(tx);
        }
        self.send(Command::Wake)?;
        let heard = rx.recv().map_err(|_| gone())?;
        let mut slot = lock(&self.0.live);
        if slot.as_ref().is_some_and(|now| Arc::ptr_eq(now, &live)) {
            *slot = None;
        }
        heard
    }

    pub fn cancel(&self, id: &str) {
        let mut slot = lock(&self.0.live);
        if slot.as_ref().is_some_and(|live| live.id == id) {
            if let Some(live) = slot.take() {
                live.stop();
            }
            drop(slot);
            let _ = self.send(Command::Wake);
        }
    }

    pub fn shutdown(&self) {
        self.0.quitting.store(true, Ordering::Relaxed);
        if let Some(live) = lock(&self.0.live).take() {
            live.stop();
        }
        if let Some(run) = lock(&self.0.running).as_ref() {
            run.cancel();
        }
        if lock(&self.0.worker).is_none() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        if self.send(Command::Unload(None, tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(3));
        }
    }
}

/// Frees the model before the process ends. ggml's Metal backend aborts when buffers outlive it.
pub fn shutdown() {
    if let Some(engine) = APP_ENGINE.get() {
        engine.shutdown();
    }
}

struct Loaded {
    model: &'static SpeechModel,
    session: Session,
    languages: Vec<String>,
    streams: bool,
    translate: bool,
    vocabulary: bool,
    max_piece: usize,
}

fn worker_threads() -> i32 {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    (cores.saturating_sub(2)).clamp(2, 8) as i32
}

/// The Windows release is built for AVX2. Older processors would crash in the engine.
fn check_cpu() -> Result<()> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        let ok = std::arch::is_x86_feature_detected!("avx2")
            && std::arch::is_x86_feature_detected!("fma")
            && std::arch::is_x86_feature_detected!("f16c")
            && std::arch::is_x86_feature_detected!("bmi2");
        if !ok {
            return Err(Error::Other("Dictation needs a newer processor with AVX2 support.".into()));
        }
    }
    Ok(())
}

fn load_error(err: Native) -> Error {
    Error::Other(format!("Could not load the voice model: {err}"))
}

impl Loaded {
    fn open(data_dir: &Path, model: &'static SpeechModel) -> Result<Self> {
        check_cpu()?;
        transcribe_cpp::disable_logging();
        let path = model_path(data_dir, model.id)?;
        let with = |backend| Model::load_with(&path, &ModelOptions { backend, ..Default::default() });
        let native = if GPU {
            with(Backend::Auto).or_else(|_| with(Backend::Cpu))
        } else {
            with(Backend::Cpu)
        }
        .map_err(load_error)?;
        let caps = native.capabilities().map_err(load_error)?;
        let session = native
            .session_with(&SessionOptions { n_threads: worker_threads(), ..Default::default() })
            .map_err(load_error)?;
        let limit = session.limits().map(|l| l.effective_max_audio_ms).unwrap_or(caps.max_audio_ms);
        let max_piece = if limit > 0 { MAX_PIECE.min(limit as usize * 16) } else { MAX_PIECE };
        let gpu = native.backend().to_ascii_lowercase().contains("metal")
            || native.backend().to_ascii_lowercase().starts_with("mtl");
        Ok(Self {
            model,
            streams: caps.supports_streaming && gpu,
            translate: caps.supports_translate,
            vocabulary: native.supports(Feature::Vocabulary),
            languages: caps.languages,
            session,
            max_piece,
        })
    }

    fn knows(&self, code: &str) -> bool {
        self.languages.iter().any(|known| known == code)
    }

    fn run_options(&self, options: &SpeechOptions) -> RunOptions {
        let language = language_for(self.model, &options.language).filter(|code| self.knows(code));
        let translate = options.translate
            && self.model.translate
            && self.translate
            && language.as_deref() != Some("en");
        RunOptions {
            task: if translate { Task::Translate } else { Task::Transcribe },
            timestamps: TimestampKind::None,
            language,
            vocabulary: if self.vocabulary { options.terms() } else { Vec::new() },
            ..Default::default()
        }
    }

    fn decode(&mut self, clip: &[f32], run: &RunOptions) -> Result<Heard> {
        let transcript = match self.session.run(clip, run) {
            Ok(transcript) => transcript,
            Err(Native::OutputTruncated { partial: Some(partial), .. })
            | Err(Native::OutputRepetition { partial: Some(partial), .. }) => *partial,
            Err(Native::InputTooShort(_)) => return Ok(Heard::default()),
            Err(Native::Aborted { .. }) => return Err(stopped()),
            Err(_) if !run.vocabulary.is_empty() => {
                // A term the model refuses must not cost the dictation.
                let plain = RunOptions { vocabulary: Vec::new(), ..run.clone() };
                return self.decode(clip, &plain);
            }
            Err(err) => return Err(Error::Other(format!("Could not transcribe: {err}"))),
        };
        let text = tidy(&transcript.text);
        if echoes_terms(&text, &run.vocabulary) {
            let plain = RunOptions { vocabulary: Vec::new(), ..run.clone() };
            return self.decode(clip, &plain);
        }
        Ok(Heard { text, language: transcript.language.or_else(|| run.language.clone()).unwrap_or_default() })
    }

    /// Transcribes one piece and keeps the language it heard for the pieces after it.
    fn piece(&mut self, pcm: &[f32], heard: f32, run: &mut RunOptions, out: &mut Heard) -> Result<()> {
        let Some(clip) = prepare_piece(pcm, heard) else { return Ok(()) };
        let got = self.decode(&clip, run)?;
        if got.text.is_empty() {
            return Ok(());
        }
        if run.language.is_none() && self.model.picks_language && self.knows(&got.language) {
            run.language = Some(got.language.clone());
        }
        if out.language.is_empty() {
            out.language = got.language;
        }
        join(&mut out.text, &got.text);
        Ok(())
    }

    fn whole(&mut self, pcm: &[f32], heard: f32, options: &SpeechOptions, cancel: &CancelToken) -> Result<Heard> {
        let mut run = self.run_options(options);
        let mut out = Heard::default();
        let parts = pieces(pcm, self.max_piece);
        let level = if parts.len() > 1 { heard.max(loud_level(pcm)) } else { heard };
        self.session.set_cancel_token(cancel);
        let mut result = Ok(());
        for part in parts {
            if cancel.is_cancelled() {
                result = Err(stopped());
                break;
            }
            result = self.piece(&pcm[part], level, &mut run, &mut out);
            if result.is_err() {
                break;
            }
        }
        self.session.clear_cancel_token();
        result.map(|_| out)
    }
}

struct Worker {
    shared: Arc<Shared>,
    rx: Receiver<Command>,
    loaded: Option<Loaded>,
    later: VecDeque<Command>,
}

impl Worker {
    fn serve(mut self) {
        loop {
            let command = match self.later.pop_front() {
                Some(command) => command,
                None if self.loaded.is_some() => match self.rx.recv_timeout(IDLE_UNLOAD) {
                    Ok(command) => command,
                    Err(RecvTimeoutError::Timeout) => {
                        self.loaded = None;
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => return,
                },
                None => match self.rx.recv() {
                    Ok(command) => command,
                    Err(_) => return,
                },
            };
            match command {
                Command::Wake => {}
                Command::Unload(id, reply) => {
                    if id.is_none() || self.loaded.as_ref().map(|l| l.model.id) == id.as_deref() {
                        self.loaded = None;
                    }
                    let _ = reply.send(Ok(()));
                }
                Command::Prepare(job, reply) => {
                    let _ = reply.send(self.load(&job).map(|_| ()));
                }
                Command::Run { job, pcm, heard, cancel, reply } => {
                    *lock(&self.shared.running) = Some(cancel.clone());
                    let result = self
                        .load(&job)
                        .and_then(|loaded| loaded.whole(&pcm, heard, &job.options, &cancel));
                    *lock(&self.shared.running) = None;
                    let _ = reply.send(result);
                }
                Command::Listen(job, live) => {
                    let result = self.listen(&job, &live);
                    live.close(result.map(|mut heard| {
                        heard.text = cap(heard.text);
                        heard
                    }));
                }
            }
        }
    }

    fn load(&mut self, job: &Job) -> Result<&mut Loaded> {
        if self.shared.quitting.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        if self.loaded.as_ref().map(|loaded| loaded.model.id) != Some(job.model.id) {
            // Free the old model before the next one takes memory.
            self.loaded = None;
            self.loaded = Some(Loaded::open(&job.data_dir, job.model)?);
        }
        self.loaded.as_mut().ok_or_else(gone)
    }

    fn listen(&mut self, job: &Job, live: &Live) -> Result<Heard> {
        if live.cancelled() {
            return Err(stopped());
        }
        self.load(job)?;
        let loaded = self.loaded.as_mut().ok_or_else(gone)?;
        let mut wait = Wait { rx: &self.rx, later: &mut self.later, live, seen: Instant::now() };
        let mut pcm = Vec::new();

        // A stream ignores vocabulary. With terms of the user's own, chunks keep them working.
        if loaded.streams && job.options.vocabulary.is_empty() {
            let run = RunOptions { vocabulary: Vec::new(), ..loaded.run_options(&job.options) };
            match stream(&mut loaded.session, &run, &mut pcm, &mut wait) {
                Streamed::Done(text) => {
                    return Ok(Heard { text, language: run.language.unwrap_or_default() });
                }
                Streamed::Stopped => return Err(stopped()),
                Streamed::Fallback => {}
            }
        }

        let mut run = loaded.run_options(&job.options);
        let mut out = Heard::default();
        let mut cutter = PauseCutter::default();
        let mut level = 0f32;
        let mut failed = false;
        loaded.session.set_cancel_token(&live.cancel);
        loop {
            let done = live.take(&mut pcm);
            if live.cancelled() {
                loaded.session.clear_cancel_token();
                return Err(stopped());
            }
            if done {
                break;
            }
            if !failed {
                while let Some(range) = cutter.next(&pcm, loaded.max_piece) {
                    let part = &pcm[range];
                    if loaded.piece(part, level, &mut run, &mut out).is_err() {
                        failed = true;
                        break;
                    }
                    level = level.max(loud_level(part));
                    if !out.text.is_empty() {
                        (live.preview)(&out.text, "");
                    }
                }
            }
            if !wait.next() {
                loaded.session.clear_cancel_token();
                return Err(stopped());
            }
        }
        let tail = cutter.open_at();
        if tail > 0 && !failed {
            let rest = &pcm[tail..];
            for part in pieces(rest, loaded.max_piece) {
                if loaded.piece(&rest[part], level, &mut run, &mut out).is_err() {
                    failed = true;
                    break;
                }
            }
            if !failed && !out.text.is_empty() {
                loaded.session.clear_cancel_token();
                return Ok(out);
            }
        }
        loaded.session.clear_cancel_token();
        loaded.whole(&pcm, 0.0, &job.options, &live.cancel)
    }
}

struct Wait<'a> {
    rx: &'a Receiver<Command>,
    later: &'a mut VecDeque<Command>,
    live: &'a Live,
    seen: Instant,
}

impl Wait<'_> {
    /// Waits for news. False when the dictation should be dropped.
    fn next(&mut self) -> bool {
        let first = match self.rx.recv_timeout(ABANDONED.saturating_sub(self.seen.elapsed())) {
            Ok(command) => command,
            Err(_) => return false,
        };
        let mut keep = true;
        for command in std::iter::once(first).chain(self.rx.try_iter()) {
            match command {
                Command::Wake => self.seen = Instant::now(),
                // Warming the model this dictation already holds needs no answer later.
                Command::Prepare(_, reply) => {
                    let _ = reply.send(Ok(()));
                }
                other @ (Command::Unload(..) | Command::Listen(..)) => {
                    self.live.stop();
                    self.later.push_back(other);
                    keep = false;
                }
                other => self.later.push_back(other),
            }
        }
        keep && !self.live.cancelled()
    }
}

enum Streamed {
    Done(String),
    Stopped,
    Fallback,
}

/// Below this an offline pass costs little and hears the whole sentence.
const SHORT_CLIP: usize = RATE * 4;

fn stream(session: &mut Session, run: &RunOptions, pcm: &mut Vec<f32>, wait: &mut Wait) -> Streamed {
    let live = wait.live;
    let Ok(mut stream) = session.stream(run, &StreamOptions::default()) else {
        return Streamed::Fallback;
    };
    let mut fed = 0;
    let mut shown = String::new();
    loop {
        let done = live.take(pcm);
        if live.cancelled() {
            return Streamed::Stopped;
        }
        if done && pcm.len() < SHORT_CLIP {
            return Streamed::Fallback;
        }
        if pcm.len() > fed {
            let Ok(update) = stream.feed(&pcm[fed..]) else {
                return Streamed::Fallback;
            };
            fed = pcm.len();
            if update.result_changed && !done {
                let text = stream.text();
                let now = text.display();
                if now != shown {
                    (live.preview)(&text.committed, &text.tentative);
                    shown = now;
                }
            }
        }
        if done {
            break;
        }
        if !wait.next() {
            return Streamed::Stopped;
        }
    }
    if prepare_clip(pcm).is_none() {
        return Streamed::Done(String::new());
    }
    // A moment of quiet lets the model close the last sentence.
    let _ = stream.feed(&vec![0.0; RATE / 2]);
    if stream.finalize().is_err() {
        return Streamed::Fallback;
    }
    let text = clean_transcript(&stream.snapshot().text);
    if text.is_empty() {
        Streamed::Fallback
    } else {
        Streamed::Done(text)
    }
}
